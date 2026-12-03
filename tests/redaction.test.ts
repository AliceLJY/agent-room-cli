import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/redaction.js";

describe("redactSecrets", () => {
  it("passes through short or empty content unchanged", () => {
    expect(redactSecrets("").content).toBe("");
    expect(redactSecrets("hi there").content).toBe("hi there");
    expect(redactSecrets("hi there").hits).toHaveLength(0);
  });

  it("passes through benign content without matches", () => {
    const text = "Let's look at commit 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b and call it done.";
    const result = redactSecrets(text);
    expect(result.content).toBe(text);
    expect(result.hits).toHaveLength(0);
  });

  it("redacts an OpenAI-style key", () => {
    const key = "sk-proj-" + "a".repeat(40);
    const text = `please use ${key} as the token`;
    const result = redactSecrets(text);
    expect(result.content).toBe("please use [REDACTED:openai-key] as the token");
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].type).toBe("openai-key");
  });

  it("redacts an Anthropic-style key ahead of the generic openai pattern", () => {
    const key = "sk-ant-api03-" + "Z".repeat(50);
    const result = redactSecrets(`token=${key} end`);
    expect(result.content).toBe("token=[REDACTED:anthropic-key] end");
    expect(result.hits[0].type).toBe("anthropic-key");
  });

  it("redacts a github token", () => {
    const token = "ghp_" + "A".repeat(36);
    const result = redactSecrets(`export GH_TOKEN=${token}`);
    expect(result.content).toContain("[REDACTED:github-token]");
    expect(result.content).not.toContain(token);
  });

  it("redacts AWS access keys", () => {
    const result = redactSecrets("access=AKIAABCDEFGHIJKLMNOP here");
    expect(result.content).toBe("access=[REDACTED:aws-access-key] here");
  });

  it("redacts Google API keys", () => {
    const key = "AIza" + "B".repeat(35);
    const result = redactSecrets(`key=${key}!`);
    expect(result.content).toBe("key=[REDACTED:google-api-key]!");
  });

  it("redacts Slack tokens", () => {
    const result = redactSecrets("xoxb-1234567890-abcdefghij test");
    expect(result.content).toContain("[REDACTED:slack-token]");
  });

  it("redacts a bearer token", () => {
    const result = redactSecrets("Authorization header: Bearer abcdef1234567890XYZ and rest");
    // 'Authorization' line match takes the whole line; check content was changed.
    expect(result.content).not.toContain("Bearer abcdef1234567890XYZ");
    expect(result.content.includes("[REDACTED:")).toBe(true);
  });

  it("redacts a full Authorization header line", () => {
    const result = redactSecrets("line1\nAuthorization: Token deadbeefcafebabe1234\nline3");
    expect(result.content).toContain("[REDACTED:auth-header]");
    expect(result.content).not.toContain("deadbeefcafebabe1234");
  });

  it("redacts a JWT", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijABCDEFGHIJ123";
    const result = redactSecrets(`token: ${jwt}; end`);
    expect(result.content).toBe("token: [REDACTED:jwt]; end");
  });

  it("redacts a PEM block and everything inside it", () => {
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC",
      "sk-proj-nestedShouldNotEscape1234567890",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const result = redactSecrets(`before\n${pem}\nafter`);
    expect(result.content).toBe("before\n[REDACTED:pem-block]\nafter");
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].type).toBe("pem-block");
  });

  it("handles multiple different secrets in one message", () => {
    const text = `ghp_${"A".repeat(36)} plus AKIAABCDEFGHIJKLMNOP`;
    const result = redactSecrets(text);
    expect(result.content).toBe("[REDACTED:github-token] plus [REDACTED:aws-access-key]");
    expect(result.hits).toHaveLength(2);
  });
});

// The four shapes README promises but the redactor used to miss. Fake values,
// assembled from pieces so no complete token-shaped string is in the repo.
describe("redactSecrets: README-promised shapes", () => {
  const PAT = "github_" + "pat_" + "11AAAAAAA0" + "x".repeat(70);
  const TOKEN = "abcdefghij" + "0123456789" + "KLMNOP";

  it("redacts a github_pat_ token", () => {
    const { content, hits } = redactSecrets(`use ${PAT} here`);
    expect(content).toBe("use [REDACTED:github-token] here");
    expect(hits[0].type).toBe("github-token");
  });

  it("does not redact the bare github_pat_ prefix mentioned in prose", () => {
    const text = "fine-grained tokens start with github_pat_ and are longer";
    expect(redactSecrets(text).content).toBe(text);
  });

  it.each(["Bearer", "bearer", "BEARER", "BeArEr"])("redacts a %s token in any case", (scheme) => {
    const { content } = redactSecrets(`send ${scheme} ${TOKEN}== now`);
    expect(content).toBe("send [REDACTED:bearer-token] now");
  });

  it("does not redact the word bearer in prose", () => {
    const text = "the bearer of this letter is my colleague from accounting";
    expect(redactSecrets(text).content).toBe(text);
  });

  it.each([
    ["a curl command", `curl -H "Authorization: Basic ${TOKEN}" https://example.test`, `curl -H "[REDACTED:auth-header]" https://example.test`],
    ["single quotes", `curl -H 'Authorization: Bearer ${TOKEN}' x`, `curl -H '[REDACTED:auth-header]' x`],
    ["a markdown quote", `> Authorization: token ${TOKEN}`, `> [REDACTED:auth-header]`],
    ["a list item", `- Authorization: ${TOKEN}`, `- [REDACTED:auth-header]`],
    ["a JSON value", `{"Authorization": "Bearer ${TOKEN}", "x": 1}`, `{"[REDACTED:auth-header]", "x": 1}`],
    ["mid-sentence, lower case", `I sent authorization: Digest ${TOKEN} to it`, `I sent [REDACTED:auth-header] to it`],
  ])("redacts an Authorization header inside %s", (_label, input, expected) => {
    expect(redactSecrets(input).content).toBe(expected);
  });

  it("does not redact prose that mentions an Authorization: header", () => {
    for (const text of [
      "You need to set the Authorization: header on every request",
      "Check that `Authorization:` is present in the request",
      "X-Authorization: see docs",
    ]) {
      expect(redactSecrets(text).content).toBe(text);
    }
  });

  it("redacts a private key block that has no END line, to the end of the text", () => {
    const text = "here is my key\n-----BEGIN " + "RSA PRIVATE KEY-----\nMIIEow" + "IBAAKCAQEA\nabc";
    expect(redactSecrets(text).content).toBe("here is my key\n[REDACTED:pem-block]");
  });

  it("does not swallow text after a complete PEM block, and catches a second, unterminated one", () => {
    const begin = "-----BEGIN " + "PRIVATE KEY-----";
    const end = "-----END " + "PRIVATE KEY-----";
    const text = `${begin}\nAAAA\n${end}\nkeep this\n${begin}\nBBBB`;
    expect(redactSecrets(text).content).toBe("[REDACTED:pem-block]\nkeep this\n[REDACTED:pem-block]");
  });

  it("does not treat an unterminated certificate or a mention of a key as a private key", () => {
    for (const text of [
      "-----BEGIN " + "CERTIFICATE-----\nMIIB",
      "paste the BEGIN PRIVATE KEY line too, not just the body",
    ]) {
      expect(redactSecrets(text).content).toBe(text);
    }
  });
});
