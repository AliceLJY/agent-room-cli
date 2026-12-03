// Signed-URL signatures, lower-case api_key form fields and Slack incoming
// webhook URLs are credentials too.
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/redaction.js";

const SECRET = "Zq8" + "xK2mP9vL4" + "nR7tW1yB6";
const SLACK_PATH = "T0" + "1ABCDEFG/B0" + "2HIJKLMN/" + "aBcDeFgHiJkLmNoPqRsTuVwX";

describe("more credential shapes", () => {
  it.each([
    ["?sig= in a signed URL", `GET https://blob.example.test/f.txt?sv=2020-08-04&sig=${SECRET}`, "GET https://blob.example.test/f.txt?sv=2020-08-04&sig=[REDACTED:url-token-param]"],
    ["&signature= in a signed URL", `https://cdn.example.test/a.png?expires=1700000000&signature=${SECRET}`, "https://cdn.example.test/a.png?expires=1700000000&signature=[REDACTED:url-token-param]"],
    ["a lower-case api_key form field", `curl -d "api_key=${SECRET}" https://api.example.test`, 'curl -d "api_key=[REDACTED:url-token-param]" https://api.example.test'],
    ["a lower-case apikey form body", `apikey=${SECRET}&format=json`, "apikey=[REDACTED:url-token-param]&format=json"],
    ["a lower-case api_key query parameter", `https://api.example.test/v1?api_key=${SECRET}`, "https://api.example.test/v1?api_key=[REDACTED:url-token-param]"],
    ["a Slack incoming webhook", `post to https://hooks.slack.com/services/${SLACK_PATH} now`, "post to https://hooks.slack.com/services/[REDACTED:slack-webhook] now"],
  ])("redacts %s", (_label, input, expected) => {
    expect(redactSecrets(input).content).toBe(expected);
  });

  it.each([
    ["signature-like parameter names", "https://s3.example.test/x?signature_version=v4&sig_algo=hmac-sha256"],
    ["an api_key placeholder or reference", 'set api_key=<your-key> or api_key="$API_KEY_FROM_VAULT" first'],
    ["a variable that only ends in api_key", "rotate the old_api_key_name=primary_service entry"],
    ["Slack's webhook documentation URL", "see https://hooks.slack.com/services/ and https://api.slack.com/messaging/webhooks"],
  ])("leaves %s alone", (_label, text) => {
    expect(redactSecrets(text).content).toBe(text);
  });
});
