// RoomClient.stream() is how every agent and the host hear the room. It parses
// raw SSE bytes from the network and reconnects with ?since catch-up. These
// tests feed it hand-built byte streams through a stubbed fetch (no network).
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoomClient } from "../src/client.js";
import type { RoomEvent } from "../src/types.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function messageEvent(id: string, content: string, createdAt = "2026-12-03T00:00:00.000Z"): RoomEvent {
  return {
    id,
    room: "dev",
    type: "message",
    createdAt,
    message: {
      id: `msg_${id}`,
      room: "dev",
      senderId: "p_h",
      senderName: "h",
      senderType: "human",
      content,
      mentions: [],
      createdAt,
    },
  };
}

function frame(event: RoomEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function byteStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
  });
}

/** Split bytes at the given offsets (so a chunk boundary can land mid-character). */
function splitBytes(bytes: Uint8Array, offsets: number[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  let start = 0;
  for (const end of [...offsets, bytes.length]) {
    out.push(bytes.slice(start, end));
    start = end;
  }
  return out;
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

describe("RoomClient.stream SSE parsing", () => {
  it("reassembles an event split mid-JSON and mid-UTF-8 character across chunks", async () => {
    const event = messageEvent("evt_cn", "你好，房间 🎉 第二行\n第三行");
    const bytes = new TextEncoder().encode(`: connected\n\n${frame(event)}: heartbeat\n\n`);
    // Find the byte offset of "好" and split one byte into it (a 3-byte char),
    // and another split inside the emoji (a 4-byte char).
    const text = new TextDecoder().decode(bytes);
    const goodAt = new TextEncoder().encode(text.slice(0, text.indexOf("好"))).length;
    const emojiAt = new TextEncoder().encode(text.slice(0, text.indexOf("🎉"))).length;
    const chunks = splitBytes(bytes, [5, goodAt + 1, emojiAt + 2, emojiAt + 3, bytes.length - 3]);

    let streamCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/stream")) {
        streamCalls += 1;
        if (streamCalls === 1) return new Response(byteStream(chunks), { status: 200 });
        return new Response(byteStream([]), { status: 200 });
      }
      return new Response("[]", { status: 200 });
    });

    const controller = new AbortController();
    const received: RoomEvent[] = [];
    const task = new RoomClient("http://127.0.0.1:1", "dev").stream((e) => received.push(e), controller.signal);
    await waitFor(() => received.length >= 1);
    controller.abort();
    await task;

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(event);
  });

  it("delivers several events from one chunk in order and ignores comment/heartbeat frames", async () => {
    const events = [messageEvent("a", "one"), messageEvent("b", "two"), messageEvent("c", "three")];
    const payload = `: connected\n\n${events.map(frame).join(": heartbeat\n\n")}`;
    let streamCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).endsWith("/stream")) {
        streamCalls += 1;
        return new Response(byteStream(streamCalls === 1 ? [new TextEncoder().encode(payload)] : []), { status: 200 });
      }
      return new Response("[]", { status: 200 });
    });

    const controller = new AbortController();
    const received: string[] = [];
    const task = new RoomClient("http://127.0.0.1:1", "dev").stream((e) => received.push(e.id), controller.signal);
    await waitFor(() => received.length >= 3);
    controller.abort();
    await task;
    expect(received).toEqual(["a", "b", "c"]);
  });

  it("after a dropped connection, catches up with ?since and does not re-deliver what it already saw", async () => {
    const first = messageEvent("evt_1", "before drop", "2026-12-03T00:00:01.000Z");
    const missed = messageEvent("evt_2", "while disconnected", "2026-12-03T00:00:02.000Z");
    const urls: string[] = [];
    let streamCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/stream")) {
        streamCalls += 1;
        const body = streamCalls === 1 ? [new TextEncoder().encode(frame(first))] : [];
        return new Response(byteStream(body), { status: 200 });
      }
      if (url.includes("/events?since=")) {
        // the server's ">= since" filter returns the boundary event again
        return new Response(JSON.stringify([first, missed]), { status: 200 });
      }
      return new Response("[]", { status: 200 });
    });

    const controller = new AbortController();
    const received: string[] = [];
    const task = new RoomClient("http://127.0.0.1:1", "dev").stream((e) => received.push(e.id), controller.signal);
    await waitFor(() => received.length >= 2);
    controller.abort();
    await task;

    expect(received).toEqual(["evt_1", "evt_2"]);
    const catchUp = urls.find((url) => url.includes("/events?since="));
    expect(catchUp).toBe(`http://127.0.0.1:1/rooms/dev/events?since=${encodeURIComponent(first.createdAt)}`);
  });

  it("recovers events that followed a malformed SSE frame through catch-up", async () => {
    const good1 = messageEvent("g1", "ok", "2026-12-03T00:00:01.000Z");
    const good2 = messageEvent("g2", "after garbage", "2026-12-03T00:00:02.000Z");
    let streamCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/stream")) {
        streamCalls += 1;
        const body = streamCalls === 1
          ? [new TextEncoder().encode(`${frame(good1)}event: message\ndata: {not json\n\n${frame(good2)}`)]
          : [];
        return new Response(byteStream(body), { status: 200 });
      }
      if (url.includes("/events?since=")) return new Response(JSON.stringify([good1, good2]), { status: 200 });
      return new Response("[]", { status: 200 });
    });

    const controller = new AbortController();
    const received: string[] = [];
    const task = new RoomClient("http://127.0.0.1:1", "dev").stream((e) => received.push(e.id), controller.signal);
    await waitFor(() => received.length >= 2);
    controller.abort();
    await task;
    expect(received).toEqual(["g1", "g2"]);
  });

  it("percent-encodes the room name so it cannot change the request path", async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      urls.push(String(input));
      return new Response("[]", { status: 200 });
    });
    await new RoomClient("http://127.0.0.1:1/", "../admin?x=1#y").messages(5);
    expect(urls).toEqual(["http://127.0.0.1:1/rooms/..%2Fadmin%3Fx%3D1%23y/messages?limit=5"]);
  });

  it("surfaces the server's JSON error message on a non-2xx response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "limit must be an integer from 1 to 100" }), { status: 400 }),
    );
    await expect(new RoomClient("http://127.0.0.1:1", "dev").messages(5)).rejects.toThrow(
      "limit must be an integer from 1 to 100",
    );
  });

  // 曾经的 bug：非 2xx 且响应体不是 JSON（代理或端口被别的程序占用时常见）时，
  // request() 先 JSON.parse 再判断状态码，用户看到的是 "Unexpected token '<'" 这种 SyntaxError，
  // 而不是 "GET /messages failed: 502"。
  it("reports the HTTP status when an error response is not JSON", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<html><body>Bad Gateway</body></html>", { status: 502 }),
    );
    await expect(new RoomClient("http://127.0.0.1:1", "dev").messages(5)).rejects.toThrow(
      "GET /messages?limit=5 failed: 502",
    );
  });
});
