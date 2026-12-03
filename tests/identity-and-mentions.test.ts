// Participant identity is derived from display names typed by humans
// (`--name`) and sent by agents over HTTP. The derived identifier decides
// which participant record a registration overwrites, which tmux session a
// launch kills and re-creates, and which agent an @mention wakes up.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyEvent } from "../src/engagement.js";
import { slugifyName, stableId } from "../src/ids.js";
import { detectMentions, RoomHub } from "../src/room-server.js";
import { JsonlRoomStore } from "../src/store.js";
import { safeSession } from "../src/tmux.js";
import type { Participant, RoomEvent } from "../src/types.js";

function participant(id: string, identifier: string, name = identifier): Participant {
  return {
    id,
    room: "dev",
    name,
    identifier,
    type: "agent",
    client: "claude",
    mode: "mentioned",
    joinedAt: "2026-12-03T00:00:00.000Z",
    lastSeenAt: "2026-12-03T00:00:00.000Z",
    status: "online",
  };
}

describe("slugifyName", () => {
  it.each([
    ["cc", "cc"],
    ["@cc", "cc"],
    ["@@CC", "cc"],
    ["  Claude Code  ", "claude-code"],
    ["code_x-1", "code_x-1"],
    ["a!!!b", "a-b"],
    ["--edge--", "edge"],
    ["", "agent"],
    ["!!!", "agent"],
  ])("maps %j to %j", (input, expected) => {
    expect(slugifyName(input)).toBe(expected);
  });

  // Was /^[a-z0-9_-]+$/ (ASCII only), which is what made every Chinese name
  // collapse to "agent". The property that matters is the second assertion:
  // the mention parser can match the slug back.
  it("only produces characters the mention parser can match back", () => {
    for (const name of ["Claude Code", "@Codex!", "dev.bot", "x y z", "Ünïcødé", "小明", "克劳德 Code"]) {
      const slug = slugifyName(name);
      expect(slug).toMatch(/^[\p{L}\p{N}_-]+$/u);
      expect(detectMentions(`@${slug} ping`, [participant("p_1", slug, name)])).toEqual(["p_1"]);
    }
  });
});

describe("tmux session names", () => {
  it("gives agents with different non-ASCII names different tmux sessions", () => {
    const a = safeSession(`agent_room_${slugifyName("克劳德")}`);
    const b = safeSession(`agent_room_${slugifyName("扣得")}`);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[a-zA-Z0-9_.:%-]+$/);
    expect(safeSession(`agent_room_${slugifyName("克劳德")}`)).toBe(a);
  });

  it("leaves ASCII session names and pane ids unchanged", () => {
    for (const name of ["agent_room_cc", "agent_room_dev_trio", "%12", "dev:0.1"]) {
      expect(safeSession(name)).toBe(name);
    }
  });
});

describe("stableId", () => {
  it("is deterministic, prefixed, and room-scoped", () => {
    expect(stableId("dev:cc", "p")).toBe(stableId("dev:cc", "p"));
    expect(stableId("dev:cc", "p")).toMatch(/^p_[0-9a-f]{12}$/);
    expect(stableId("dev:cc", "p")).not.toBe(stableId("ops:cc", "p"));
    expect(stableId("dev:cc", "p")).not.toBe(stableId("dev:codex", "p"));
  });
});

describe("registration through the CLI's id scheme", () => {
  let dir: string;
  let hub: RoomHub;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-room-identity-"));
    hub = new RoomHub(new JsonlRoomStore(dir));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // Mirrors `agent-room send --name <name>` / `run --name <name>`:
  // identifier = slugifyName(name), id = stableId(`${room}:${identifier}`).
  async function registerLikeCli(room: string, name: string): Promise<Participant> {
    const identifier = slugifyName(name);
    return hub.registerParticipant(room, {
      id: stableId(`${room}:${identifier}`, "p"),
      name,
      identifier,
      type: "human",
      client: "human",
    });
  }

  it("keeps two ASCII-named people as two participants", async () => {
    await registerLikeCli("dev", "alice");
    await registerLikeCli("dev", "bob");
    const snapshot = await hub.snapshot("dev");
    expect(snapshot.participants.map((p) => p.name).sort()).toEqual(["alice", "bob"]);
  });

  it("treats re-registration under the same name as the same participant", async () => {
    const first = await registerLikeCli("dev", "alice");
    const second = await registerLikeCli("dev", "Alice");
    expect(second.id).toBe(first.id);
    expect((await hub.snapshot("dev")).participants).toHaveLength(1);
  });

  // 曾经的 bug：slugifyName 丢掉所有非 ASCII 字符，「小明」「小红」都变成 "agent"，
  // 于是 stableId 一样、后注册的覆盖前一个；`run --name 克劳德` 和 `run --name 扣得`
  // 还会共用 tmux 会话名 agent_room_agent，第二个启动时把第一个 kill 掉。
  it("keeps two people with different Chinese names as two participants", async () => {
    await registerLikeCli("dev", "小明");
    await registerLikeCli("dev", "小红");
    const snapshot = await hub.snapshot("dev");
    expect(snapshot.participants.map((p) => p.name).sort()).toEqual(["小明", "小红"]);
  });

  it("lets a participant with a Chinese name be @mentioned by that name", () => {
    const xiaoming = participant("p_xm", slugifyName("小明"), "小明");
    expect(detectMentions("@小明 帮我看一下", [xiaoming])).toEqual(["p_xm"]);
    expect(detectMentions("谢谢@小明，收到", [xiaoming])).toEqual(["p_xm"]);
    expect(detectMentions("@小明明 你好", [xiaoming])).toEqual([]);
  });
});

describe("detectMentions", () => {
  const cc = participant("p_cc", "cc");
  const ccBot = participant("p_ccbot", "cc-bot");
  const codex = participant("p_codex", "codex", "Codex");

  it("matches identifiers and display names case-insensitively", () => {
    expect(detectMentions("@CC look", [cc])).toEqual(["p_cc"]);
    expect(detectMentions("@codex and @CODEX", [codex])).toEqual(["p_codex"]);
  });

  it("does not wake a participant whose identifier is only a prefix of the mention", () => {
    expect(detectMentions("@cc-bot please", [cc, ccBot])).toEqual(["p_ccbot"]);
    expect(detectMentions("@ccx please", [cc])).toEqual([]);
  });

  it("stops the handle at punctuation so '@cc,' and '(@cc)' still match", () => {
    expect(detectMentions("thanks @cc, and (@codex)!", [cc, codex]).sort()).toEqual(["p_cc", "p_codex"]);
  });

  it("de-duplicates repeated mentions and keeps @all as a marker", () => {
    expect(detectMentions("@cc @cc @all @ALL", [cc])).toEqual(["p_cc", "@all"]);
  });

  it("returns no mentions for an unknown handle", () => {
    expect(detectMentions("@nobody hi", [cc, codex])).toEqual([]);
  });

  // 曾经的 bug：邮箱地址里的 "@cc.dev" 被当成 @cc，名为 cc 的 agent 会被唤醒。
  it("does not treat the domain of an e-mail address as a mention", () => {
    expect(detectMentions("send it to alice@cc.dev please", [cc])).toEqual([]);
    expect(detectMentions("mail a.b+tag@codex.io", [codex])).toEqual([]);
    // still a mention at the start, after a space, a bracket or CJK text
    expect(detectMentions("@cc ok (@codex) 请@cc", [cc, codex]).sort()).toEqual(["p_cc", "p_codex"]);
  });
});

describe("mention → trigger end to end", () => {
  let dir: string;
  let hub: RoomHub;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-room-mention-"));
    hub = new RoomHub(new JsonlRoomStore(dir));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("wakes only the mentioned agent for a human message, and nobody for an agent's @all", async () => {
    const cc = await hub.registerParticipant("dev", { id: "p_cc", name: "cc", type: "agent", client: "claude" });
    const codex = await hub.registerParticipant("dev", { id: "p_codex", name: "codex", type: "agent", client: "codex" });

    const human = await hub.sendMessage("dev", { senderId: "p_h", senderType: "human", content: "@cc review this" });
    const humanEvent: RoomEvent = { id: "e1", room: "dev", type: "message", message: human, createdAt: human.createdAt };
    expect(classifyEvent(humanEvent, cc.id, "mentioned")).toBe("trigger");
    expect(classifyEvent(humanEvent, codex.id, "mentioned")).toBe("content");

    const fromAgent = await hub.sendMessage("dev", { senderId: cc.id, senderType: "agent", content: "@all done" });
    const agentEvent: RoomEvent = { id: "e2", room: "dev", type: "message", message: fromAgent, createdAt: fromAgent.createdAt };
    expect(classifyEvent(agentEvent, codex.id, "mentioned")).toBe("content");
    expect(classifyEvent(agentEvent, cc.id, "mentioned")).toBe("drop");
  });

  it("computes mentions from the redacted text, so a secret cannot smuggle in a handle", async () => {
    await hub.registerParticipant("dev", { id: "p_cc", name: "cc", type: "agent", client: "claude" });
    const original = console.warn;
    console.warn = () => undefined;
    try {
      const message = await hub.sendMessage("dev", {
        senderId: "p_h",
        senderType: "human",
        content: "-----BEGIN PRIVATE KEY-----\n@cc\n-----END PRIVATE KEY-----",
      });
      expect(message.content).toBe("[REDACTED:pem-block]");
      expect(message.mentions).toEqual([]);
    } finally {
      console.warn = original;
    }
  });
});
