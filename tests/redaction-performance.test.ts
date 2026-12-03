// Redaction runs on the server's only thread for every message and name, so
// no input up to the 64 KiB body limit may make a pattern backtrack for
// seconds. The limit is loose on purpose: these inputs take a few ms when the
// patterns are linear and seconds when one of them is quadratic.
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/redaction.js";

const LIMIT_MS = 300;

function timed(input: string): number {
  const start = performance.now();
  redactSecrets(input);
  return performance.now() - start;
}

function repeatTo(chunk: string, length: number): string {
  return chunk.repeat(Math.ceil(length / chunk.length)).slice(0, length);
}

describe("redaction time on adversarial input", () => {
  const cases: Array<[string, string]> = [
    ["KEY= followed by 60,000 spaces", "KEY=" + " ".repeat(60_000)],
    ["KEY= followed by 60,000 tabs", "KEY=" + "\t".repeat(60_000)],
    ["100,000 characters of ordinary text", repeatTo("今天我们讨论一下房间名 and the quick brown fox 12345 ", 100_000)],
    ["100,000 characters of near-misses for curl -u", "curl" + repeatTo(" -u", 100_000)],
    ["100,000 characters of near-misses for env assignments", repeatTo("API_TOKEN= ", 100_000)],
    ["a 100,000-character variable name made of segments", "A_".repeat(50_000) + "TOKEN=x"],
    ["100,000 characters of segmented names ending in =", repeatTo("A_B_C_D_E_F_G_TOKEN_H=", 100_000)],
    ["100,000 characters of near-misses for PEM blocks", repeatTo("-----BEGIN PRIVATE KEY-----\n", 100_000)],
    ["100,000 characters of near-misses for headers", repeatTo("Authorization: ", 100_000)],
    ["100,000 characters of near-misses for bearer", repeatTo("bearer ", 100_000)],
    ["100,000 characters of near-misses for URL credentials", repeatTo("https://a:", 100_000)],
  ];

  for (const [name, input] of cases) {
    it(`stays under ${LIMIT_MS} ms: ${name}`, () => {
      redactSecrets(input.slice(0, 1000)); // warm up the regex engine
      expect(timed(input)).toBeLessThan(LIMIT_MS);
    });
  }
});
