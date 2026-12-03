// Redaction runs before the first write and cannot be undone, so ordinary
// configuration and prose must come through unchanged. Each case below was
// replaced by a [REDACTED:…] marker at some point.
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/redaction.js";

const SECRET = "Zq8" + "xK2mP9vL4" + "nR7tW1yB6";

describe("text that must not be redacted", () => {
  it.each([
    ["a sort key", "SORT_KEY=created_at_desc"],
    ["a primary key column", "PRIMARY_KEY=user_id_column"],
    ["a cache key", "CACHE_KEY=sessions_by_user"],
    ["the shell's working directory", "PWD=/Users/alice/projects/agent-room"],
    ["a path in a secret-named variable", "SSH_PRIVATE_KEY=~/.ssh/id_ed25519_work"],
    ["a boolean in a secret-named variable", "AUTH_ENABLED_FLAG=true and GITHUB_TOKEN_REQUIRED=false"],
    ["a number in a secret-named variable", "TOKEN_TTL_SECONDS=86400000"],
    ["a short value in a secret-named variable", "DB_PASSWORD=hunter2"],
    ["an author name", "AUTHOR=alice_smith_from_accounting"],
    ["bearer followed by a long word", "Who is the bearer responsibilities_documentation owner here?"],
    ["prose after Authorization: in the middle of a line", "See the Authorization: required parameter section."],
    ["a build id that looks like a Telegram token", "build 20261204:" + "a1b2c3d4e5f6a1b2c3d4" + "e5f6a1b2c3d4e5" + " ok"],
  ])("leaves %s alone", (_label, text) => {
    expect(redactSecrets(text).content).toBe(text);
  });
});

describe("secret-named environment assignments that must still be redacted", () => {
  it.each([
    [`DEPLOY_TOKEN=${SECRET}`, "DEPLOY_TOKEN=[REDACTED:env-secret]"],
    [`export OPENAI_API_KEY="${SECRET}"`, 'export OPENAI_API_KEY="[REDACTED:env-secret]"'],
    [`DB_PASSWORD=${SECRET}`, "DB_PASSWORD=[REDACTED:env-secret]"],
    [`MYSQL_ROOT_PASSWD=${SECRET}`, "MYSQL_ROOT_PASSWD=[REDACTED:env-secret]"],
    [`CLIENT_SECRET=${SECRET}`, "CLIENT_SECRET=[REDACTED:env-secret]"],
    [`SECRET_KEY_BASE=${SECRET}`, "SECRET_KEY_BASE=[REDACTED:env-secret]"],
    [`AWS_SECRET_ACCESS_KEY=${SECRET}`, "AWS_SECRET_ACCESS_KEY=[REDACTED:env-secret]"],
    [`SERVICE_ACCESS_KEY=${SECRET}`, "SERVICE_ACCESS_KEY=[REDACTED:env-secret]"],
    [`STRIPE_APIKEY=${SECRET}`, "STRIPE_APIKEY=[REDACTED:env-secret]"],
    [`JWT_PRIVATE_KEY=${SECRET}`, "JWT_PRIVATE_KEY=[REDACTED:env-secret]"],
    [`GOOGLE_CREDENTIALS=${SECRET}`, "GOOGLE_CREDENTIALS=[REDACTED:env-secret]"],
    [`BASIC_AUTH=${SECRET}`, "BASIC_AUTH=[REDACTED:env-secret]"],
    [`OAUTH_TOKEN = '${SECRET}'`, "OAUTH_TOKEN = '[REDACTED:env-secret]'"],
  ])("redacts case %#", (input, expected) => {
    expect(redactSecrets(input).content).toBe(expected);
  });

  it("still redacts a bearer token, a mid-line Authorization header and a Telegram token that carry digits", () => {
    expect(redactSecrets(`use bearer ${SECRET} now`).content).toBe("use [REDACTED:bearer-token] now");
    expect(redactSecrets(`set headers.Authorization: ${SECRET} later`).content).toBe("set headers.[REDACTED:auth-header] later");
    expect(redactSecrets("bot 1234567890:" + "AAF" + "abcdefghijklmnopqrstuvwxyz012345").content).toBe("bot [REDACTED:telegram-bot-token]");
  });
});
