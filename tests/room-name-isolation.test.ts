// Room names arrive from the network (`/rooms/<name>/...`) and from CLI flags,
// and are turned into file names for the JSONL log and the archive directory.
// These tests cover what a hostile or merely unusual room name can do to the
// files on disk.
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { archiveDir, listArchives, matchRoomFilter, resolveArchivePath, writeArchive } from "../src/archive.js";
import { RoomHub } from "../src/room-server.js";
import { JsonlRoomStore, roomFileStem } from "../src/store.js";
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

  // 曾经的 bug：safeRoomName 把所有非 [a-zA-Z0-9._-] 的字符都换成 "_"，
  // 所以「开发」和「测试」两个房间都写进 "_.jsonl"，重启后互相串消息。
  it("does not mix the logs of two different non-ASCII room names", async () => {
    const store = new JsonlRoomStore(await tempRoot());
    await store.append(messageEvent("开发", "1", "开发房间的消息"));
    await store.append(messageEvent("测试", "2", "测试房间的消息"));

    expect((await store.load("开发")).map((e) => e.id)).toEqual(["evt_1"]);
    expect((await store.load("测试")).map((e) => e.id)).toEqual(["evt_2"]);
  });

  // Same root cause, seen through the hub: after a restart, a room's snapshot
  // contains another room's messages.
  it("does not show room B's messages in room A after a restart when names only differ in punctuation", async () => {
    const root = await tempRoot();
    const first = new RoomHub(new JsonlRoomStore(root));
    await first.sendMessage("team/a", { senderId: "p_x", senderType: "human", content: "secret plan for team/a" });
    await first.sendMessage("team a", { senderId: "p_y", senderType: "human", content: "hello from team a" });

    const restarted = new RoomHub(new JsonlRoomStore(root));
    const snapshot = await restarted.snapshot("team a");
    expect(snapshot.messages.map((m) => m.content)).toEqual(["hello from team a"]);
  });
});

describe("room file names", () => {
  const NAMES = ["开发", "测试", "dev开发", "dev测试", "Dev", "dev", "DEV", "team a", "team/a", "team_a", "team\\a", ".", "..", "", "x".repeat(300), "😀".repeat(50)];

  it("gives every distinct room name its own file, also when compared case-insensitively", () => {
    const stems = NAMES.map((name) => roomFileStem(name));
    expect(new Set(stems.map((stem) => stem.toLowerCase())).size).toBe(NAMES.length);
  });

  it("maps the same room name to the same file every time", () => {
    for (const name of NAMES) expect(roomFileStem(name)).toBe(roomFileStem(String(name)));
  });

  it("uses only safe characters, never a dot-only or hidden name, and stays short", () => {
    for (const name of NAMES) {
      const stem = roomFileStem(name);
      expect(stem).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
      expect(stem.length).toBeLessThanOrEqual(64);
    }
  });

  it("keeps a readable ASCII part of the name", () => {
    expect(roomFileStem("Team A")).toMatch(/^team_a-[0-9a-f]{16}$/);
    expect(roomFileStem("开发")).toMatch(/^room-[0-9a-f]{16}$/);
  });

  it.each([["Dev", "dev"], ["team a", "team/a"], ["dev开发", "dev测试"]])(
    "keeps rooms %j and %j apart on disk and after a restart",
    async (a, b) => {
      const root = await tempRoot();
      const store = new JsonlRoomStore(root);
      await store.append(messageEvent(a, "1", `only in ${a}`));
      await store.append(messageEvent(b, "2", `only in ${b}`));
      expect(await readdir(root)).toHaveLength(2);
      const reopened = new JsonlRoomStore(root);
      expect((await reopened.load(a)).map((e) => e.id)).toEqual(["evt_1"]);
      expect((await reopened.load(b)).map((e) => e.id)).toEqual(["evt_2"]);
    },
  );
});

describe("logs written under the old file-name scheme", () => {
  it("still reads a room's own old lines from a shared legacy file, and none of the other rooms' lines", async () => {
    const root = await tempRoot();
    // Before the fix both rooms were written to "_.jsonl".
    await writeFile(
      join(root, "_.jsonl"),
      [messageEvent("开发", "1", "old 开发"), messageEvent("测试", "2", "old 测试")].map((e) => JSON.stringify(e)).join("\n") + "\n",
      "utf8",
    );
    const store = new JsonlRoomStore(root);
    await store.append(messageEvent("开发", "3", "new 开发"));

    expect((await store.load("开发")).map((e) => e.id)).toEqual(["evt_1", "evt_3"]);
    expect((await store.load("测试")).map((e) => e.id)).toEqual(["evt_2"]);
  });

  it("leaves the legacy file untouched and writes new lines to the new file", async () => {
    const root = await tempRoot();
    const legacy = JSON.stringify(messageEvent("dev", "1", "old")) + "\n";
    await writeFile(join(root, "dev.jsonl"), legacy, "utf8");
    const store = new JsonlRoomStore(root);
    await store.append(messageEvent("dev", "2", "new"));

    expect(await readFile(join(root, "dev.jsonl"), "utf8")).toBe(legacy);
    expect((await readdir(root)).sort()).toEqual([`${roomFileStem("dev")}.jsonl`, "dev.jsonl"].sort());
    expect((await store.load("dev")).map((e) => e.id)).toEqual(["evt_1", "evt_2"]);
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

  // 曾经的 bug：safeName("..") 原样返回 ".."，于是 archiveDir 解析成 <data>/archives/..，
  // 也就是数据目录本身；归档文件跳出了 archives/，`agent-room list` 也列不到它。
  it("writes the archive for room \"..\" under <data>/archives", async () => {
    const dataDir = await tempRoot();
    const file = await writeArchive(resolveArchivePath(dataDir, ".."), snapshot(".."));
    expect(dirname(dirname(file))).toBe(join(dataDir, "archives"));
    expect((await listArchives(dataDir)).map((entry) => entry.file)).toEqual([file]);
  });

  // 曾经的 bug（与上面同根）：`agent-room list --room 开发` 会把「测试」房间的归档也列出来。
  it("does not list another non-ASCII room's archives when filtering by room", async () => {
    const dataDir = await tempRoot();
    await writeArchive(resolveArchivePath(dataDir, "开发"), snapshot("开发"));
    await writeArchive(resolveArchivePath(dataDir, "测试"), snapshot("测试"));

    const entries = await listArchives(dataDir);
    const filtered = entries.filter((entry) => matchRoomFilter(entry, "开发"));
    expect(filtered.map((entry) => entry.room)).toEqual(["开发"]);
  });

  it("still lists and filters an archive written under the old directory name", async () => {
    const dataDir = await tempRoot();
    // Before the fix, rooms "开发" and "测试" both archived into archives/_/.
    const oldFile = await writeArchive({ dataDir, room: "开发", file: join(dataDir, "archives", "_", "2026-01-01-000000.md") }, snapshot("开发"));
    await writeArchive(resolveArchivePath(dataDir, "测试"), snapshot("测试"));
    const entries = await listArchives(dataDir);
    expect(entries.filter((entry) => matchRoomFilter(entry, "开发")).map((entry) => entry.file)).toEqual([oldFile]);
  });
});
