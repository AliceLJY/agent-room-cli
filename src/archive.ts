import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, extname, join } from "node:path";
import { redactName } from "./redaction.js";
import { roomFileStem } from "./store.js";
import type { RoomMessage, RoomSnapshot } from "./types.js";

export interface ArchiveLocation {
  dataDir: string;
  room: string;
  file: string;
}

export interface ArchiveEntry {
  file: string;
  room: string;
  /**
   * When the discussion last had activity (frontmatter `last_message_at`),
   * falling back to `archived_at` for old archives. Re-archiving an unchanged
   * room must not make a stale transcript look like a fresh discussion.
   */
  createdAt: string;
  archivedAt: string;
  messageCount: number;
  participantCount: number;
  sizeBytes: number;
}

export function archiveDir(dataDir: string, room: string): string {
  // Same naming as the JSONL log: one directory per room name, never "." or
  // "..". Archives written under the old names stay where they are and are
  // still listed, since listArchives reads every directory under archives/.
  return join(dataDir, "archives", roomFileStem(room));
}

export function resolveArchivePath(dataDir: string, room: string, now: Date = new Date()): ArchiveLocation {
  const dir = archiveDir(dataDir, room);
  const stamp = timestampSlug(now);
  return { dataDir, room, file: join(dir, `${stamp}.md`) };
}

export async function writeArchive(location: ArchiveLocation, snapshot: RoomSnapshot, now: Date = new Date()): Promise<string> {
  await mkdir(dirname(location.file), { recursive: true });
  const body = renderArchiveMarkdown(snapshot, now);
  const ext = extname(location.file) || ".md";
  const base = location.file.slice(0, location.file.length - ext.length);
  let target = location.file;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await writeFile(target, body, { encoding: "utf8", flag: "wx" });
      return target;
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") throw error;
      target = `${base}-${shortId()}${ext}`;
    }
  }
  throw new Error(`archive write failed: collision retries exhausted at ${location.file}`);
}

function shortId(): string {
  return randomBytes(3).toString("hex");
}

export function renderArchiveMarkdown(input: RoomSnapshot, now: Date = new Date()): string {
  // Names are normally redacted when they enter the room; do it again here
  // for snapshots built from older logs or by other callers.
  const snapshot: RoomSnapshot = {
    room: redactName(input.room),
    participants: input.participants.map((p) => ({ ...p, name: redactName(p.name), identifier: redactName(p.identifier) })),
    messages: input.messages.map((m) => (m && typeof m === "object" ? { ...m, senderName: redactName(m.senderName) } : m)),
  };
  // A malformed message (e.g. one written by an older server without content)
  // must not fail the whole room's archive; skip it and say so.
  const messages = snapshot.messages.filter((m) => typeof m?.content === "string");
  const skipped = snapshot.messages.length - messages.length;
  if (skipped > 0) {
    console.warn(`[agent-room] archive of room="${snapshot.room}" skipped ${skipped} message(s) without string content`);
  }
  const first = messages[0]?.createdAt ?? now.toISOString();
  const last = messages[messages.length - 1]?.createdAt ?? now.toISOString();

  const idToHandle = new Map<string, string>();
  for (const p of snapshot.participants) idToHandle.set(p.id, p.identifier);

  const participantLines = snapshot.participants.length
    ? snapshot.participants.map((p) => `  - ${p.name} (@${p.identifier}, ${p.type}/${p.client})`).join("\n")
    : "  - (none)";

  const frontmatter = [
    "---",
    `room: ${snapshot.room}`,
    `archived_at: ${now.toISOString()}`,
    `message_count: ${messages.length}`,
    `participant_count: ${snapshot.participants.length}`,
    `first_message_at: ${first}`,
    `last_message_at: ${last}`,
    "participants:",
    participantLines,
    "---",
    "",
  ].join("\n");

  const header = [
    `# Room archive: ${snapshot.room}`,
    "",
    `Archived at ${now.toISOString()}.`,
    "",
    `This is a point-in-time export of the \`${snapshot.room}\` room transcript. It is the pull-by-reference companion to the live JSONL store: paste the path to this file into a new room when you want agents to read the prior discussion on demand.`,
    "",
    "## Transcript",
    "",
  ].join("\n");

  const body = messages.length
    ? messages.map((m) => renderMessage(m, idToHandle)).join("\n\n")
    : "_(no messages)_";

  return `${frontmatter}${header}${body}\n`;
}

function renderMessage(message: RoomMessage, idToHandle: Map<string, string>): string {
  const handle = idToHandle.get(message.senderId);
  const handleSuffix = handle ? ` (@${handle})` : "";
  const mentionTargets = message.mentions
    .map((m) => (m === "@all" ? "@all" : idToHandle.get(m) ? `@${idToHandle.get(m)}` : m))
    .join(", ");
  const mentionBlock = mentionTargets ? ` → ${mentionTargets}` : "";
  const header = `### ${message.senderName}${handleSuffix}${mentionBlock}`;
  const meta = `_${message.createdAt} · ${message.senderType}_`;
  return [header, meta, "", message.content.trimEnd()].join("\n");
}

export async function listArchives(dataDir: string): Promise<ArchiveEntry[]> {
  const root = join(dataDir, "archives");
  let rooms: string[] = [];
  try {
    rooms = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const entries: ArchiveEntry[] = [];
  for (const room of rooms) {
    const roomDir = join(root, room);
    let files: string[] = [];
    try {
      files = await readdir(roomDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const full = join(roomDir, file);
      try {
        const info = await stat(full);
        if (!info.isFile()) continue;
        entries.push(await readEntry(full, room, info.size));
      } catch {
        continue;
      }
    }
  }
  entries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return entries;
}

async function readEntry(file: string, room: string, sizeBytes: number): Promise<ArchiveEntry> {
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(file, "utf8");
  const front = parseFrontmatter(raw);
  return {
    file,
    room: front.room || room,
    createdAt: front.last_message_at || front.archived_at || "",
    archivedAt: front.archived_at ?? "",
    messageCount: Number(front.message_count ?? 0),
    participantCount: Number(front.participant_count ?? 0),
    sizeBytes,
  };
}

export function matchRoomFilter(entry: ArchiveEntry, filter: string): boolean {
  // The frontmatter carries the exact room name (the parser trims values).
  // Archives record the redacted room name, so compare against that too.
  if (entry.room.trim() === filter.trim() || entry.room.trim() === redactName(filter).trim()) return true;
  // Convenience kept from before: `--room my_room` finds "my room". Only when
  // the filter is itself already in sanitized form and has a letter or digit;
  // otherwise every all-Chinese room would match every other one ("_" === "_").
  return safeName(filter) === filter && /[a-zA-Z0-9]/.test(filter) && safeName(entry.room) === filter;
}

function parseFrontmatter(raw: string): Record<string, string> {
  const match = raw.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  const out: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!out[key]) out[key] = value;
  }
  return out;
}

function timestampSlug(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
  ].join("-") + "-" + [
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_") || "main";
}
