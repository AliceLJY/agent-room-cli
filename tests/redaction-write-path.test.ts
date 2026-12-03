// README "Secret Redaction on Write": every message passes the redactor
// before it reaches the JSONL transcript, the SSE stream, or any catch_up
// buffer. These tests send real secrets through the HTTP entry point and look
// for the raw value everywhere it could land.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderArchiveMarkdown } from "../src/archive.js";
import { redactSecrets } from "../src/redaction.js";
import { RoomHub, startRoomServer } from "../src/room-server.js";
import { JsonlRoomStore } from "../src/store.js";

// Fake but correctly shaped credentials (never real).
// Written as concatenations so no complete token-shaped string sits in the repo.
const OPENAI = "sk-proj-" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const GITHUB = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const AWS = "AKIA" + "ABCDEFGHIJKLMNOP";
const BEARER = "Bearer " + "abcdefghijklmnopqrstuvwxyz012345";

let dir: string;
let hub: RoomHub;
let server: Awaited<ReturnType<typeof startRoomServer>> | undefined;
let warnings: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "agent-room-redaction-"));
  hub = new RoomHub(new JsonlRoomStore(dir));
  server = await startRoomServer({ hub, port: 0, host: "127.0.0.1" });
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function post(content: string) {
  const res = await fetch(`${server!.url}/rooms/dev/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ senderId: "p_h", senderName: "h", senderType: "human", content }),
  });
  expect(res.status).toBe(200);
  return res.json() as Promise<{ content: string }>;
}

async function readSse(reader: ReadableStreamDefaultReader<Uint8Array>, marker: string): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && !text.includes(marker)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

describe("redaction on the HTTP write path", () => {
  it("never lets the raw secret reach the response, JSONL, SSE, catch_up, snapshot, archive, or log line", async () => {
    const controller = new AbortController();
    const stream = await fetch(`${server!.url}/rooms/dev/stream`, { signal: controller.signal });
    const reader = stream.body!.getReader();
    await readSse(reader, ": connected");

    const content = [
      "deploying with these:",
      `OPENAI_API_KEY=${OPENAI}`,
      `export GITHUB_TOKEN=${GITHUB}`,
      `aws key ${AWS}`,
      `curl -H "${BEARER}" https://api.example`,
      "Authorization: Token zzzzzzzzzzzzzzzzzzzz",
    ].join("\n");
    const echoed = await post(content);
    const sse = await readSse(reader, "event: message");
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const places: Record<string, string> = {
      response: JSON.stringify(echoed),
      jsonl: readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n"),
      sse,
      catchUp: JSON.stringify(await (await fetch(`${server!.url}/rooms/dev/messages?limit=10`)).json()),
      events: JSON.stringify(await (await fetch(`${server!.url}/rooms/dev/events`)).json()),
      snapshot: JSON.stringify(await hub.snapshot("dev")),
      archive: renderArchiveMarkdown(await hub.snapshot("dev")),
      warnings: warnings.join("\n"),
    };
    for (const [where, text] of Object.entries(places)) {
      for (const secret of [OPENAI, GITHUB, AWS, "abcdefghijklmnopqrstuvwxyz012345", "zzzzzzzzzzzzzzzzzzzz"]) {
        expect(text.includes(secret), `${where} leaked ${secret.slice(0, 8)}…`).toBe(false);
      }
    }
    expect(echoed.content).toContain("deploying with these:");
    expect(echoed.content).toContain("[REDACTED:openai-key]");
    expect(echoed.content).toContain("[REDACTED:github-token]");
    expect(echoed.content).toContain("[REDACTED:aws-access-key]");
    expect(echoed.content).toContain("[REDACTED:bearer-token]");
    expect(echoed.content).toContain("[REDACTED:auth-header]");
    expect(warnings.join("\n")).toContain("redacted 5 secret-like token(s)");
  });

  it("leaves ordinary text, commit hashes and UUIDs untouched", async () => {
    const benign = "merged 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f into main, run id 123e4567-e89b-12d3-a456-426614174000, see https://example.com/a?b=c";
    expect((await post(benign)).content).toBe(benign);
    expect(warnings).toEqual([]);
  });
});

describe("redactSecrets edge cases", () => {
  it("redacts a key that sits inside JSON quotes", () => {
    const { content } = redactSecrets(`{"api_key":"${OPENAI}","n":1}`);
    expect(content).toBe(`{"api_key":"[REDACTED:openai-key]","n":1}`);
  });

  it("redacts every occurrence of the same secret", () => {
    const { content, hits } = redactSecrets(`${GITHUB} and again ${GITHUB}`);
    expect(content).toBe("[REDACTED:github-token] and again [REDACTED:github-token]");
    expect(hits).toHaveLength(2);
  });

  it("redacts an Authorization header line indented with spaces or tabs", () => {
    expect(redactSecrets("   Authorization: Basic dXNlcjpwYXNzd29yZDEyMw==").content).toBe("[REDACTED:auth-header]");
    expect(redactSecrets("\tauthorization :  Digest abcdefghijklmnop").content).toBe("[REDACTED:auth-header]");
  });

  it("redacts the Claude Code OAuth token shape via the generic sk- pattern", () => {
    const { content } = redactSecrets("token sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123 ok");
    expect(content).not.toContain("AbCdEfGh");
  });

  // 曾经的 bug：README 说会脱敏 GitHub 令牌，但 GitHub 细粒度令牌 github_pat_… 没有对应规则，原样落盘。
  it("redacts a GitHub fine-grained personal access token (github_pat_)", () => {
    const pat = "github_" + "pat_11ABCDEFG0123456789_" + "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWX";
    expect(redactSecrets(`token ${pat} done`).content).not.toContain(pat);
  });

  // 曾经的 bug：auth-header 规则要求 Authorization 在行首，贴 curl 命令时
  // `-H "Authorization: Basic <base64 用户名:密码>"` 不在行首，Basic 又没有单独规则，密码原样落盘。
  it("redacts Basic credentials inside a curl -H Authorization header", () => {
    const basic = "dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk"; // user:supersecretpassword
    expect(redactSecrets(`curl -H "Authorization: Basic ${basic}" https://x`).content).not.toContain(basic);
  });

  it("redacts an Authorization header quoted in a markdown reply (> Authorization: …)", () => {
    const basic = "dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk";
    expect(redactSecrets(`> Authorization: Basic ${basic}`).content).not.toContain(basic);
  });
});

describe("names pass the redactor before they are stored or sent", () => {
  const TOKEN = "ghp_" + "N".repeat(36);

  function everythingOnDisk(): string {
    const names = readdirSync(dir);
    return names.join("\n") + "\n" + names.map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  }

  it("redacts a participant name and a sender name", async () => {
    const participant = await hub.registerParticipant("dev", { name: `bot ${TOKEN}`, type: "agent", client: "claude" });
    expect(participant.name).toBe("bot [REDACTED:github-token]");
    expect(participant.identifier).not.toContain(TOKEN.toLowerCase());

    const message = await hub.sendMessage("dev", { senderId: "p_h", senderName: `me ${TOKEN}`, senderType: "human", content: "hello" });
    expect(message.senderName).toBe("me [REDACTED:github-token]");

    const snapshot = await hub.snapshot("dev");
    const archive = renderArchiveMarkdown(snapshot);
    for (const text of [everythingOnDisk(), JSON.stringify(snapshot), archive]) {
      expect(text).not.toContain(TOKEN);
      expect(text.toLowerCase()).not.toContain(TOKEN.toLowerCase());
    }
  });

  it("redacts a room name in file names, log lines and output, and still reloads the room", async () => {
    const room = `team ${TOKEN}`;
    await hub.sendMessage(room, { senderId: "p_h", senderType: "human", content: "in the secret-named room" });
    const snapshot = await hub.snapshot(room);
    expect(snapshot.room).toBe("team [REDACTED:github-token]");
    expect(snapshot.messages[0].room).toBe("team [REDACTED:github-token]");
    expect(everythingOnDisk().toLowerCase()).not.toContain(TOKEN.toLowerCase());
    expect(renderArchiveMarkdown(snapshot)).not.toContain(TOKEN);
    expect(warnings.join("\n")).not.toContain(TOKEN);

    const restarted = new RoomHub(new JsonlRoomStore(dir));
    expect((await restarted.snapshot(room)).messages.map((m) => m.content)).toEqual(["in the secret-named room"]);
  });

  it("leaves ordinary names unchanged", async () => {
    const participant = await hub.registerParticipant("开发 room", { name: "Claude Code", type: "agent", client: "claude" });
    expect(participant.name).toBe("Claude Code");
    expect(participant.room).toBe("开发 room");
  });
});
