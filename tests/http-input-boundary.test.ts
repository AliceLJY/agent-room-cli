// The room server is the one network-facing entry point. Anything on the
// machine (and anything on the network under --unsafe-no-auth) can send it
// arbitrary JSON. These tests cover what malformed but well-formed-JSON input
// does to the room, its log, and its archive.
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderArchiveMarkdown } from "../src/archive.js";
import { RoomHub, startRoomServer } from "../src/room-server.js";
import { JsonlRoomStore } from "../src/store.js";

let dir: string;
let hub: RoomHub;
let server: Awaited<ReturnType<typeof startRoomServer>> | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "agent-room-http-boundary-"));
  hub = new RoomHub(new JsonlRoomStore(dir));
  server = await startRoomServer({ hub, port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${server!.url}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// Every JSONL line on disk for `room`, whatever file name the store picked.
function jsonlLines(room: string): Array<Record<string, unknown>> {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n").filter(Boolean))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.room === room);
}

describe("routing", () => {
  it("answers unknown paths and wrong methods with a JSON 404 and writes nothing", async () => {
    for (const [method, path] of [
      ["GET", "/"],
      ["GET", "/rooms"],
      ["GET", "/rooms/dev/unknown"],
      ["PUT", "/rooms/dev/messages"],
      ["GET", "/rooms/dev/participants/p_x/mode"],
      ["POST", "/rooms/dev/participants/p_x"],
    ] as const) {
      const res = await call(method, path, method === "GET" ? undefined : {});
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.body).toHaveProperty("error");
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("returns ok:false when leaving with an unknown participant id and records no event", async () => {
    const res = await call("DELETE", "/rooms/dev/participants/p_nobody");
    expect(res).toEqual({ status: 200, body: { ok: false } });
    expect(jsonlLines("dev")).toEqual([]);
  });

  it("returns 404 for a mode change on an unknown participant", async () => {
    const res = await call("PATCH", "/rooms/dev/participants/p_nobody/mode", { mode: "silent" });
    expect(res.status).toBe(404);
  });

  it("decodes percent-encoded room names so one room is reachable under one name", async () => {
    await call("POST", "/rooms/my%20room/messages", { senderId: "p_x", senderType: "human", content: "hi" });
    const snapshot = await hub.snapshot("my room");
    expect(snapshot.messages.map((m) => m.content)).toEqual(["hi"]);
  });

  it("only returns events at or after ?since", async () => {
    await call("POST", "/rooms/dev/messages", { senderId: "p_x", senderType: "human", content: "first" });
    const all = (await call("GET", "/rooms/dev/events")).body as Array<{ createdAt: string }>;
    expect(all).toHaveLength(1);
    const future = await call("GET", `/rooms/dev/events?since=${encodeURIComponent("9999-01-01T00:00:00.000Z")}`);
    expect(future.body).toEqual([]);
    const same = await call("GET", `/rooms/dev/events?since=${encodeURIComponent(all[0].createdAt)}`);
    expect(same.body).toHaveLength(1);
  });

  // 曾经的 bug：房间名里有不完整的百分号编码时 decodeURIComponent 抛 URIError，
  // 服务器回 500 并把内部报错原文带回去，应当是 400。
  it("rejects a malformed percent-encoded room name with 400, not 500", async () => {
    const res = await call("GET", "/rooms/%E0%A4%A/messages");
    expect(res.status).toBe(400);
    expect(res.body.error).not.toContain("URI malformed");
    const post = await call("POST", "/rooms/%ZZ/messages", { senderId: "p_x", senderType: "human", content: "hi" });
    expect(post.status).toBe(400);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("POST /rooms/:room/messages body validation", () => {
  it("stores a well-formed message and echoes the server-assigned fields", async () => {
    const res = await call("POST", "/rooms/dev/messages", {
      senderId: "p_x",
      senderName: "x",
      senderType: "human",
      content: "hello",
      // client-supplied ids and timestamps must be ignored
      id: "msg_forged",
      createdAt: "1999-01-01T00:00:00.000Z",
      mentions: ["@all"],
    });
    expect(res.status).toBe(200);
    expect(res.body.id).not.toBe("msg_forged");
    expect(res.body.id).toMatch(/^msg_/);
    expect(res.body.createdAt).not.toBe("1999-01-01T00:00:00.000Z");
    expect(res.body.mentions).toEqual([]);
  });

  it("does not let an unregistered sender pick another participant's display name", async () => {
    await call("POST", "/rooms/dev/participants", { id: "p_alice", name: "alice", type: "human" });
    const res = await call("POST", "/rooms/dev/messages", { senderId: "p_alice", senderType: "human", content: "hi" });
    expect(res.body.senderName).toBe("alice");
  });

  it("answers a non-string content with 400 and stores nothing", async () => {
    for (const content of [12345, null, ["a"], { text: "a" }, true]) {
      const res = await call("POST", "/rooms/dev/messages", { senderId: "p_x", senderType: "human", content });
      expect(res.status, JSON.stringify(content)).toBe(400);
    }
    expect(jsonlLines("dev")).toEqual([]);
  });

  // 曾经的 bug：content 缺失时服务器回 200 并把 content 为空的消息写进 JSONL。
  // 之后宿主退出归档时 renderMessage 对 undefined 调 trimEnd() 抛错，整个房间的归档失败；
  // agent 端 buildInjectionPrompt 对 trigger.content.trim() 也会抛错。
  it("rejects a message without content with 4xx and stores nothing", async () => {
    const res = await call("POST", "/rooms/dev/messages", { senderId: "p_x", senderType: "human" });
    expect(res.status).toBe(400);
    expect(jsonlLines("dev")).toEqual([]);
  });

  // 同一个疑似 bug 的另一种入口：JSON 数组或字符串也会被当成「没有 content 的消息」存下来。
  it("rejects a JSON array or string body with 4xx and stores nothing", async () => {
    for (const body of [[], "text", 42, true]) {
      const res = await call("POST", "/rooms/dev/messages", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(jsonlLines("dev")).toEqual([]);
  });

  it("still archives the room after someone posted a message without content", async () => {
    await call("POST", "/rooms/dev/messages", { senderId: "p_x", senderType: "human", content: "real message" });
    await call("POST", "/rooms/dev/messages", { senderId: "p_x", senderType: "human" });
    const snapshot = await hub.snapshot("dev");
    expect(() => renderArchiveMarkdown(snapshot)).not.toThrow();
  });

  it("rejects a JSON null body with an error and stores nothing", async () => {
    for (const body of [null]) {
      const res = await call("POST", "/rooms/dev/messages", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(jsonlLines("dev")).toEqual([]);
  });

  it("skips a content-less line already in the log on replay and in the archive, with a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await call("POST", "/rooms/dev/messages", { senderId: "p_x", senderType: "human", content: "before" });
    // A line written by an older server that accepted a message without content.
    const [file] = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    const bad = { id: "evt_bad", room: "dev", type: "message", createdAt: "2026-12-03T00:00:00.000Z",
      message: { id: "msg_bad", room: "dev", senderId: "p_x", senderName: "x", senderType: "human", mentions: [], createdAt: "2026-12-03T00:00:00.000Z" } };
    appendFileSync(join(dir, file), JSON.stringify(bad) + "\n", "utf8");

    const restarted = new RoomHub(new JsonlRoomStore(dir));
    const snapshot = await restarted.snapshot("dev");
    expect(snapshot.messages.map((m) => m.content)).toEqual(["before"]);
    expect(warn.mock.calls.some(([line]) => String(line).includes("without string content"))).toBe(true);

    warn.mockClear();
    const markdown = renderArchiveMarkdown({ ...snapshot, messages: [...snapshot.messages, bad.message as never] });
    expect(markdown).toContain("before");
    expect(markdown).toContain("message_count: 1");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("PATCH /rooms/:room/participants/:id/mode", () => {
  it("changes the mode to one of the five documented values", async () => {
    await call("POST", "/rooms/dev/participants", { id: "p_bot", name: "bot", type: "agent", client: "claude" });
    const res = await call("PATCH", "/rooms/dev/participants/p_bot/mode", { mode: "silent" });
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe("silent");
  });

  // 曾经的 bug：mode 不做校验，任意字符串（或缺省）都会被写进参与者记录，/who 显示 mode=undefined。
  it("rejects a mode outside mentioned/people/agents/everyone/silent", async () => {
    await call("POST", "/rooms/dev/participants", { id: "p_bot", name: "bot", type: "agent", client: "claude" });
    for (const body of [{ mode: "root" }, {}, { mode: null }, { mode: "Silent" }]) {
      const res = await call("PATCH", "/rooms/dev/participants/p_bot/mode", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const register = await call("POST", "/rooms/dev/participants", { id: "p_bot2", name: "bot2", type: "agent", mode: "root" });
    expect(register.status).toBe(400);
    const snapshot = await hub.snapshot("dev");
    expect(snapshot.participants.find((p) => p.id === "p_bot")?.mode).toBe("mentioned");
  });
});
