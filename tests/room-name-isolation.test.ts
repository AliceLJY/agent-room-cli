// Room names arrive from the network (`/rooms/<name>/...`) and from CLI flags,
// and are turned into file names for the JSONL log and the archive directory.
// These tests cover what a hostile or merely unusual room name can do to the
// files on disk.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { archiveDir, listArchives, matchRoomFilter, resolveArchivePath, writeArchive } from "../src/archive.js";
import { RoomHub } from "../src/room-server.js";
import { JsonlRoomStore } from "../src/store.js";
import type { RoomEvent, RoomSnapshot } from "../src/types.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agent-room-roomname-"));
  tempDirs.push(dir);
  return dir;
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

function messageEvent(room: string, id: string, content: string): RoomEvent {
  const createdAt = "2026-12-03T00:00:00.000Z";
  return {
    id: `evt_${id}`,
    room,
    type: "message",
    createdAt,
    message: {
      id: `msg_${id}`,
      room,
      senderId: "p_human",
      senderName: "human",
      senderType: "human",
      content,
      mentions: [],
      createdAt,
    },
  };
}

const HOSTILE_ROOM_NAMES = [
  "../escape",
  "../../../../etc/passwd",
  "/absolute/path",
  "a/../../b",
  "..\\windows\\style",
  "nul\u0000byte",
];

describe("JsonlRoomStore room-name to file mapping", () => {
  it.each(HOSTILE_ROOM_NAMES)("keeps the log for room %j inside the data dir", async (room) => {
    const parent = await tempRoot();
    const root = join(parent, "data");
    const store = new JsonlRoomStore(root);

    await store.append(messageEvent(room, "1", "hello"));

    const written = await listFilesRecursive(parent);
    expect(written).toHaveLength(1);
    // directly inside the data dir, never in a parent or a sub-directory
    expect(dirname(written[0])).toBe(root);
    expect(basename(written[0]).endsWith(".jsonl")).toBe(true);

    // The same name reads back its own events.
    expect((await store.load(room)).map((e) => e.id)).toEqual(["evt_1"]);
  });

  it("keeps different plain ASCII room names in different files", async () => {
    const store = new JsonlRoomStore(await tempRoot());
    await store.append(messageEvent("dev", "1", "dev only"));
    await store.append(messageEvent("ops", "2", "ops only"));

    expect((await store.load("dev")).map((e) => e.id)).toEqual(["evt_1"]);
    expect((await store.load("ops")).map((e) => e.id)).toEqual(["evt_2"]);
  });

  // 疑似 bug：safeRoomName 把所有非 [a-zA-Z0-9._-] 的字符都换成 "_"，
  // 所以「开发」和「测试」两个房间都写进 "_.jsonl"，重启后互相串消息。
  it.fails("does not mix the logs of two different non-ASCII room names", async () => {
    const store = new JsonlRoomStore(await tempRoot());
    await store.append(messageEvent("开发", "1", "开发房间的消息"));
    await store.append(messageEvent("测试", "2", "测试房间的消息"));

    expect((await store.load("开发")).map((e) => e.id)).toEqual(["evt_1"]);
    expect((await store.load("测试")).map((e) => e.id)).toEqual(["evt_2"]);
  });

  // Same root cause, seen through the hub: after a restart, a room's snapshot
  // contains another room's messages.
  it.fails("does not show room B's messages in room A after a restart when names only differ in punctuation", async () => {
    const root = await tempRoot();
    const first = new RoomHub(new JsonlRoomStore(root));
    await first.sendMessage("team/a", { senderId: "p_x", senderType: "human", content: "secret plan for team/a" });
    await first.sendMessage("team a", { senderId: "p_y", senderType: "human", content: "hello from team a" });

    const restarted = new RoomHub(new JsonlRoomStore(root));
    const snapshot = await restarted.snapshot("team a");
    expect(snapshot.messages.map((m) => m.content)).toEqual(["hello from team a"]);
  });
});

describe("archive room-name to path mapping", () => {
  const snapshot = (room: string): RoomSnapshot => ({
    room,
    participants: [],
    messages: [(messageEvent(room, "1", `hello ${room}`) as Extract<RoomEvent, { type: "message" }>).message],
  });

  it.each(HOSTILE_ROOM_NAMES)("writes the archive for room %j under <data>/archives", async (room) => {
    const dataDir = await tempRoot();
    const file = await writeArchive(resolveArchivePath(dataDir, room), snapshot(room));

    // exactly <data>/archives/<room-dir>/<stamp>.md
    expect(dirname(dirname(file))).toBe(join(dataDir, "archives"));
    expect(dirname(file)).toBe(archiveDir(dataDir, room));
    expect(basename(file).endsWith(".md")).toBe(true);
  });

  it("keeps the JSONL log for the dot-only room names inside the data dir", async () => {
    const root = await tempRoot();
    const store = new JsonlRoomStore(root);
    await store.append(messageEvent("..", "1", "dot dot"));
    await store.append(messageEvent(".", "2", "dot"));
    const written = await listFilesRecursive(root);
    expect(written.map((file) => dirname(file))).toEqual([root, root]);
  });

  // 疑似 bug：safeName("..") 原样返回 ".."，于是 archiveDir 解析成 <data>/archives/..，
  // 也就是数据目录本身；归档文件跳出了 archives/，`agent-room list` 也列不到它。
  it.fails("writes the archive for room \"..\" under <data>/archives", async () => {
    const dataDir = await tempRoot();
    const file = await writeArchive(resolveArchivePath(dataDir, ".."), snapshot(".."));
    expect(dirname(dirname(file))).toBe(join(dataDir, "archives"));
    expect((await listArchives(dataDir)).map((entry) => entry.file)).toEqual([file]);
  });

  // 疑似 bug（与上面同根）：`agent-room list --room 开发` 会把「测试」房间的归档也列出来。
  it.fails("does not list another non-ASCII room's archives when filtering by room", async () => {
    const dataDir = await tempRoot();
    await writeArchive(resolveArchivePath(dataDir, "开发"), snapshot("开发"));
    await writeArchive(resolveArchivePath(dataDir, "测试"), snapshot("测试"));

    const entries = await listArchives(dataDir);
    const filtered = entries.filter((entry) => matchRoomFilter(entry, "开发"));
    expect(filtered.map((entry) => entry.room)).toEqual(["开发"]);
  });
});
