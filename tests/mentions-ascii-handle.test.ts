// An ASCII handle written right before CJK text ("@cc帮我看下") must still
// mention cc, as it did before non-ASCII handles were supported.
import { describe, expect, it } from "vitest";
import { slugifyName } from "../src/ids.js";
import { detectMentions } from "../src/room-server.js";
import type { Participant } from "../src/types.js";

function participant(id: string, identifier: string, name = identifier): Participant {
  return {
    id,
    room: "dev",
    name,
    identifier,
    type: "agent",
    client: "claude",
    mode: "mentioned",
    joinedAt: "2026-01-01T00:00:00.000Z",
    lastSeenAt: "2026-01-01T00:00:00.000Z",
  } as Participant;
}

const cc = participant("p_cc", "cc");
const codex = participant("p_codex", "codex");
const ccBot = participant("p_ccbot", "cc-bot");
const xiaoming = participant("p_xm", slugifyName("小明"), "小明");

describe("ASCII handles followed by non-ASCII text", () => {
  it("stops an ASCII handle at the first non-ASCII character", () => {
    expect(detectMentions("@cc帮我看下", [cc, codex])).toEqual(["p_cc"]);
    expect(detectMentions("@codex请review", [cc, codex])).toEqual(["p_codex"]);
    expect(detectMentions("先看@cc帮我，再@codex请review", [cc, codex]).sort()).toEqual(["p_cc", "p_codex"]);
  });

  it("keeps the ASCII-handle rules that already held", () => {
    expect(detectMentions("@ccx 帮我", [cc])).toEqual([]);
    expect(detectMentions("@cc-bot帮我", [cc, ccBot])).toEqual(["p_ccbot"]);
    expect(detectMentions("alice@cc.dev", [cc])).toEqual([]);
  });

  it("leaves non-ASCII handles as they are: they need a space or punctuation after them", () => {
    expect(detectMentions("@小明 帮我", [xiaoming])).toEqual(["p_xm"]);
    expect(detectMentions("@小明，帮我", [xiaoming])).toEqual(["p_xm"]);
    expect(detectMentions("@小明帮我", [xiaoming])).toEqual([]);
  });
});
