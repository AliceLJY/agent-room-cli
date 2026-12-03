import { createHash } from "node:crypto";
import { appendFile, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { redactName } from "./redaction.js";
import type { RoomEvent } from "./types.js";

export class JsonlRoomStore {
  constructor(private readonly rootDir: string) {}

  private eventFile(room: string): string {
    return join(this.rootDir, `${roomFileStem(room)}.jsonl`);
  }

  /**
   * File name used before room names were hashed. Several rooms could share
   * it (e.g. every all-Chinese name mapped to "_.jsonl"), so it is only ever
   * read, never written, and only this room's lines are taken from it.
   */
  private legacyEventFile(room: string): string {
    return join(this.rootDir, `${legacyRoomFileStem(room)}.jsonl`);
  }

  /**
   * `room` is the room's real name. event.room may be its redacted form, so it
   * cannot be used to pick the file.
   */
  async append(event: RoomEvent, room: string = event.room): Promise<void> {
    const file = this.eventFile(room);
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, JSON.stringify(event) + "\n", "utf8");
  }

  async load(room: string): Promise<RoomEvent[]> {
    const events: RoomEvent[] = [];
    await this.replay(room, (event) => events.push(event));
    return events;
  }

  async replay(room: string, onEvent: (event: RoomEvent) => void): Promise<void> {
    const current = this.eventFile(room);
    const legacy = this.legacyEventFile(room);
    // Old messages first: nothing is appended to the legacy file any more, so
    // everything in it predates the lines in the current file.
    if (legacy !== current) await this.replayFile(legacy, room, onEvent);
    await this.replayFile(current, room, onEvent);
  }

  private async replayFile(file: string, room: string, onEvent: (event: RoomEvent) => void): Promise<void> {
    let fileHandle: Awaited<ReturnType<typeof open>>;
    try {
      fileHandle = await open(file, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }

    const input = fileHandle.createReadStream({ encoding: "utf8", autoClose: false });
    const lines = createInterface({ input, crlfDelay: Infinity });
    let index = 0;
    // Events carry the redacted room name (see RoomHub). Computed once: it runs
    // every redaction pattern, and a shared legacy file can hold many lines of
    // other rooms.
    const redactedRoom = redactName(room);
    try {
      for await (const line of lines) {
        index += 1;
        const trimmed = line.trim();
        if (!trimmed) continue;

        let event: RoomEvent;
        try {
          event = JSON.parse(trimmed) as RoomEvent;
        } catch (error) {
          console.warn(
            `[agent-room] skipped invalid event JSON in ${file}:${index}: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        // A file can hold another room's lines (legacy shared file names);
        // never let them leak into this room.
        if (!event || typeof event !== "object" || (event.room !== room && event.room !== redactedRoom)) continue;
        if (event.type === "message" && typeof event.message?.content !== "string") {
          console.warn(`[agent-room] skipped message without string content in ${file}:${index}`);
          continue;
        }
        onEvent(event);
      }
    } finally {
      lines.close();
      input.destroy();
      await fileHandle.close();
    }
  }
}

const MAX_READABLE_STEM = 40;

/**
 * Maps a room name to a file-name stem that is
 * - different for different room names (a hash of the exact name is appended),
 * - the same for the same room name every time,
 * - made of [a-z0-9._-] only and short, so it is safe as a file or directory
 *   name, never "." / "..", and does not collide on case-insensitive file
 *   systems (the readable part is lower-cased; the hash is lower-case hex).
 */
export function roomFileStem(room: string): string {
  // The readable part must not carry a secret pasted as a room name.
  const readable = redactName(room)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, MAX_READABLE_STEM)
    .replace(/[._]+$/g, "") || "room";
  const digest = createHash("sha256").update(room, "utf8").digest("hex").slice(0, 16);
  return `${readable}-${digest}`;
}

function legacyRoomFileStem(room: string): string {
  return room.replace(/[^a-zA-Z0-9._-]+/g, "_") || "main";
}
