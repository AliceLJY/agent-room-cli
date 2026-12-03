// Pattern-based secret redaction for room message content.
//
// This runs on every write path before content is persisted, replayed over
// SSE, or returned via catch_up. See docs/design-principles.md §3a:
// redaction is an allowlist/pattern-based filter that must apply before the
// transcript ever sees the raw content.
//
// Current pattern set is conservative — we'd rather miss an exotic secret
// than corrupt benign text (commit hashes, UUIDs, base64 payloads that
// happen to look secret-ish). New patterns should be added with tests.

export interface RedactionHit {
  type: string;
  start: number;
  end: number;
  matched: string;
}

export interface RedactionResult {
  content: string;
  hits: RedactionHit[];
}

interface PatternDef {
  type: string;
  re: RegExp;
}

// Order matters: PEM blocks first because they can contain content that
// would otherwise match narrower patterns line-by-line.
const PATTERNS: PatternDef[] = [
  {
    type: "pem-block",
    re: /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
  },
  {
    // A private key pasted without its END line (cut off, or truncated by the
    // sender): everything from BEGIN to the end of the text is key material.
    type: "pem-block",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?![\s\S]*-----END [A-Z0-9 ]+-----)[\s\S]*/g,
  },
  {
    type: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    type: "anthropic-key",
    re: /\bsk-ant-(?:api\d\d|admin\d\d)-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    type: "openai-key",
    re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    type: "github-token",
    re: /\b(?:ghp|ghs|gho|ghr|ghu)_[A-Za-z0-9]{20,}\b/g,
  },
  {
    // Fine-grained personal access token.
    type: "github-token",
    re: /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  },
  {
    type: "aws-access-key",
    re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  },
  {
    type: "google-api-key",
    re: /\bAIza[A-Za-z0-9_-]{35}\b/g,
  },
  {
    type: "slack-token",
    re: /\bxox[abpsr]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    type: "bearer-token",
    // Any case ("Bearer", "bearer", "BEARER"); the token may end in "=".
    // It must contain a digit, so "the bearer responsibilities_documentation"
    // stays prose (a random 16+ character token without a digit is rare).
    re: /\bbearer\s+(?=[A-Za-z0-9_.\-+/=]*\d)[A-Za-z0-9_.\-+/=]{16,}/gi,
  },
  {
    // An "Authorization: ..." header line. Captures the whole line so the
    // credential (whatever scheme) is replaced together with the header name.
    type: "auth-header",
    re: /^[ \t]*Authorization[ \t]*:[ \t]*[^\n\r]+$/gmi,
  },
  {
    // An Authorization header that is not at the start of a line: in a curl
    // command (-H "Authorization: ..."), a quote (> Authorization: ...), a list
    // item, or a JSON value ("Authorization": "..."). Only the header and its
    // credential are replaced, and only when a credential-looking value
    // follows, so prose like "the Authorization: header is required" stays.
    type: "auth-header",
    // A known scheme (Basic, Bearer, ...) takes any credential; an unknown
    // word, or no scheme, only a credential with a digit or + / =, so
    // "the Authorization: required parameter" stays prose.
    re: /(?<![A-Za-z0-9_-])Authorization["']?[ \t]*:[ \t]*["']?(?:(?:basic|bearer|digest|token|negotiate|ntlm|apikey|oauth|hawk|aws4-hmac-sha256)[ \t]+[A-Za-z0-9._~+/=-]{8,}|[A-Za-z][A-Za-z0-9_-]*[ \t]+(?=[A-Za-z0-9._~+/=-]*[0-9+/=])[A-Za-z0-9._~+/=-]{8,}|(?=[A-Za-z0-9._~+/=-]*[0-9+/=])[A-Za-z0-9._~+/=-]{16,})/gi,
  },
  {
    type: "github-token",
    // GitLab personal access token.
    re: /\bglpat-[A-Za-z0-9_-]{20,}/g,
  },
  {
    type: "stripe-key",
    // Live secret and restricted keys (publishable pk_ keys are public).
    re: /\b[sr]k_live_[A-Za-z0-9]{16,}/g,
  },
  {
    type: "slack-token",
    // Slack app-level token.
    re: /\bxapp-[A-Za-z0-9-]{20,}/g,
  },
  {
    type: "npm-token",
    re: /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g,
  },
  {
    type: "huggingface-token",
    re: /\bhf_[A-Za-z0-9]{30,}(?![A-Za-z0-9])/g,
  },
  {
    type: "telegram-bot-token",
    // <bot id>:<35-char secret>. The secret is mixed case; requiring an
    // upper-case letter keeps "build 20261204:<hex digest>" out.
    re: /(?<![A-Za-z0-9_:])\d{6,12}:(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{33,37}(?![A-Za-z0-9_-])/g,
  },
  {
    type: "api-key-header",
    // X-Api-Key / Api-Key header anywhere on a line; replaced like auth-header.
    re: /(?<![A-Za-z0-9_-])(?:X-)?Api-Key["']?[ \t]*:[ \t]*["']?[A-Za-z0-9._~+/=-]{12,}/gi,
  },
  {
    type: "url-credentials",
    // user:password in a URL (https://user:pass@host); host and path stay.
    re: /(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+(?=@)/gi,
  },
  {
    type: "url-credentials",
    // curl -u user:password / --user user:password. The look-behind is
    // bounded (-u within 300 characters of curl, at most 8 blanks): unbounded
    // it rescans the whole line at every position, quadratic on long lines.
    re: /(?<=\bcurl\b[^\n]{0,300}?\s(?:-u|--user)(?:[ \t]{1,8}|=)["']?)[^\s"':]+:[^\s"']+/g,
  },
  {
    type: "url-token-param",
    // ?token=… / &api_key=… query parameters; only the value is replaced.
    re: /(?<=[?&](?:access_token|refresh_token|id_token|token|api_key|apikey|api-key|client_secret|secret|password|passwd|sig|signature)=)[^\s&#"'<>]{6,}/gi,
  },
  {
    type: "url-token-param",
    // A lower-case api_key= / apikey= form field or body that does not start
    // with ? or & (curl -d "api_key=…", apikey=…&format=json). Upper-case
    // API_KEY= is the env-secret rule's; $references and <placeholders> stay.
    re: /(?<=(?<![A-Za-z0-9_.-])(?:api_key|apikey)=)(?!\$)[^\s&#"'<>]{8,}/g,
  },
  {
    type: "slack-webhook",
    // https://hooks.slack.com/services/T…/B…/<secret>: the whole path is the
    // credential; the host stays so the reader knows what it was.
    re: /(?<=\bhooks\.slack\.com\/services\/)[A-Za-z0-9_\/-]{20,}/g,
  },
  {
    type: "env-secret",
    // FOO_TOKEN=value, export OPENAI_API_KEY="value": an upper-case variable
    // with a segment that names a credential (TOKEN, SECRET, PASSWORD, PASSWD,
    // API_KEY, APIKEY, ACCESS_KEY, PRIVATE_KEY, CREDENTIAL(S), AUTH). A bare
    // *_KEY (SORT_KEY, CACHE_KEY) or PWD is ordinary configuration. Only the
    // value is replaced, and not when it is a reference ($API_KEY), a path,
    // a number, or shorter than 8 characters (true, false, hunter2).
    // Listed last so a recognizable token in the value keeps its own type.
    re: /(?<=\b(?:[A-Z0-9]+_)*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?|AUTH)(?:_[A-Z0-9]+)*[ \t]{0,8}=[ \t]{0,8}["']?)(?!\$)(?![~.]{0,2}\/)(?![0-9.]+(?![^\s"'`]))[^\s"'`]{8,}/g,
  },
];

export function redactSecrets(raw: string): RedactionResult {
  if (!raw || raw.length < 16) {
    // Shortest credential pattern we catch is ~16 chars; skip tiny messages.
    return { content: raw, hits: [] };
  }

  const hits: RedactionHit[] = [];
  for (const pattern of PATTERNS) {
    for (const match of raw.matchAll(pattern.re)) {
      if (match.index === undefined) continue;
      hits.push({
        type: pattern.type,
        start: match.index,
        end: match.index + match[0].length,
        matched: match[0],
      });
    }
  }

  if (hits.length === 0) return { content: raw, hits: [] };

  // Sort by start ascending; resolve overlaps by keeping the earliest/longest
  // so PEM blocks swallow nested hits and nothing double-redacts.
  hits.sort((a, b) => (a.start - b.start) || (b.end - a.end));
  const merged: RedactionHit[] = [];
  for (const hit of hits) {
    const last = merged[merged.length - 1];
    if (last && hit.start < last.end) {
      // overlapping — skip; the earlier/longer wins.
      continue;
    }
    merged.push(hit);
  }

  // Rebuild content with replacements, walking hits in order.
  const out: string[] = [];
  let cursor = 0;
  for (const hit of merged) {
    if (hit.start > cursor) out.push(raw.slice(cursor, hit.start));
    out.push(`[REDACTED:${hit.type}]`);
    cursor = hit.end;
  }
  if (cursor < raw.length) out.push(raw.slice(cursor));

  return { content: out.join(""), hits: merged };
}

/**
 * Redacted form of a name (room, participant, sender) for anything that is
 * written to disk or sent to clients. Non-strings pass through unchanged so
 * input validation elsewhere still sees them.
 */
export function redactName<T>(value: T): T {
  return (typeof value === "string" ? redactSecrets(value).content : value) as T;
}
