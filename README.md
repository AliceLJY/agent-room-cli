# Agent Room CLI

Local CLI room for a human, Claude Code, and Codex.

Chinese documentation: [README_CN.md](README_CN.md).

> **Status:** stable · low-frequency maintenance · last verified 2026-10.

The design goal is simple: keep the original AI CLIs, put them in one shared terminal room, and make agents answer only when they are mentioned.

**Who it's for:** people who already use Claude Code (and optionally Codex) in a terminal and want a free-form room where a human types `@cc` or `@codex` and only the mentioned agent answers. If you want structured review instead — one owner session, several cold and isolated reviewers, a durable record of each round — use [mutual-review-room](https://github.com/AliceLJY/mutual-review-room); this repo does not do that.

```text
you> @cc review the retry design
cc> I see two risks...

you> @codex do you agree with cc?
codex> Mostly, but I would change the backoff cap...

you> @cc fold codex's point into the final recommendation
cc> Updated recommendation...
```

![A real room: one human and one Claude Code agent; only the mentioned agent answers.](docs/assets/room-demo.png)

## What This Is

`agent-room` starts a local HTTP/SSE room server. Human messages, Claude Code, and Codex messages share one transcript.

`agent-room run claude` and `agent-room run codex` launch the original CLI inside tmux. Each agent gets:

- MCP tools for `send_message`, `catch_up`, and `who`
- a room event relay
- mention-based trigger policy
- buffered context for messages it did not need to answer immediately

> The package also exposes an `agent-room-mcp` bin. This is an **internal** MCP server launched automatically by `agent-room run`; it is not meant to be invoked directly.

It is a room you sit in at your own terminal, not a chat bridge that relays agents to a messaging app.

## Security Boundary

- The room binds to `127.0.0.1` by default and has **no application-level authentication**. `host` and `trio` refuse a non-loopback `--host` unless you also pass `--unsafe-no-auth`.
- `--unsafe-no-auth` is an explicit escape hatch, not a secure remote mode: every peer that can reach the port can read the transcript, follow the SSE stream, register participants, and send messages. Prefer an authenticated tunnel that keeps the room listener on loopback. If an agent's CLI has exited and its pane fell back to a shell, an `@mention` sent while `--unsafe-no-auth` is in effect could otherwise land as shell input; the bridge checks the pane's foreground process before every injection and drops the message (posting a system note back to the room) instead of typing it into that shell.
- The API does not enable cross-origin browser reads, and JSON request bodies are capped at 64 KiB. These are containment measures, not authentication.
- JSONL transcripts and markdown archives remain sensitive plaintext under `~/.agent-room/`. Pattern-based redaction is best effort and cannot guarantee that every credential or private detail is removed.

## Resource Limits

The server bounds its long-lived in-memory state while leaving the append-only JSONL transcript intact:

- At most 100 rooms are loaded per server process. Once full, a request for a new room returns `503`; already loaded rooms keep working.
- Each loaded room retains the newest 10,000 messages and 20,000 events in memory. `snapshot`, `/history`, `catch_up`, reconnect replay, and archives created by that process see only the retained window after a limit is crossed. Older records remain in the JSONL file for manual recovery; the HTTP/MCP APIs do not return records outside the retained window.
- `GET /rooms/<room>/messages` defaults to 50 messages and accepts integer limits from 1 through 100. Invalid values such as `0` or `NaN` return `400`.
- Ordinary `RoomClient` requests time out after 10 seconds. A mutation timeout only ends the client's wait; the server may still commit the change, so inspect current state before retrying. The long-lived SSE stream uses its caller-provided abort signal instead.

All values must be positive integers. Override the defaults with `AGENT_ROOM_MAX_LOADED_ROOMS`, `AGENT_ROOM_MAX_MESSAGES_PER_ROOM`, `AGENT_ROOM_MAX_EVENTS_PER_ROOM`, and `AGENT_ROOM_REQUEST_TIMEOUT_MS` before starting `agent-room`.

## Upgrade Notes

- **tmux sessions started by an older version are not recognized after upgrading.** Names that contain non-ASCII characters (for example a Chinese agent name or room name) now map to different tmux session names. The new version neither finds nor closes sessions named under the old rules, and the agents inside them keep running. List and close them by hand:

```bash
tmux ls
tmux kill-session -t <old-session-name>
```

- **Old log files are kept and only read.** Logs written under the old file names stay in the data directory unchanged; their messages are still replayed for the room they belong to, and new messages go to the new file names.

## Install

From a local checkout (clone and build — `npm install -g github:...` does not install devDependencies like `tsc` during global git-dep preparation):

```bash
git clone https://github.com/AliceLJY/agent-room-cli.git
cd agent-room-cli
npm install
npm run build
npm link
```

Prerequisites:

- Node.js 20+
- tmux
- Claude Code CLI for `agent-room run claude`
- Codex CLI for `agent-room run codex` (optional: requires your own Codex subscription and login; without it, use `agent-room host` plus `agent-room run claude`)

## Quick Start

One command opens a three-pane tmux room. `trio` needs **both** `claude` and `codex` on your `PATH`; if `codex` is missing it stops with `Error: codex CLI is required but was not found in PATH`. No Codex? Skip to **Only have Claude Code?** below.

```bash
agent-room trio --room dev --name me --fresh
```

The left pane is the human room. The right panes run Claude Code and Codex. In the left pane:

```text
you> @cc first pass on this design
you> @codex challenge cc's conclusion
you> @all settle on the final version
```

Mouse pane switching is enabled. You can click the Codex pane to finish login, or use `Ctrl-b` then an arrow key. `Ctrl-b q` shows pane numbers.

Pane creation is not readiness. The left pane prints `[room] launching @cc (claude)…` when an agent launch is attempted, and `[room] @cc connected (claude)` once that agent's MCP server is actually attached to the room. Wait for `connected` before mentioning an agent; `/who` also shows per-agent connection state.

Multi-line pastes into the `you>` prompt are aggregated into one message instead of one message per line, and prompts injected into agent panes use bracketed paste — pasted code and diffs keep their formatting end to end.

**Only have Claude Code?** `trio` launches both CLIs. Start the room yourself and attach only Claude:

```bash
agent-room host --room dev --name me                                        # terminal 1: the room and your prompt
agent-room run claude --name cc --server http://127.0.0.1:43110 --room dev  # terminal 2
```

Codex uses your normal `~/.codex` login state. `agent-room` only passes the room MCP config as temporary CLI overrides, so restarting the room should not require a fresh Codex login.

To create the tmux room without attaching immediately:

```bash
agent-room trio --room dev --name me --fresh --no-attach --keep
tmux attach -t agent_room_dev_trio
```

## Routing Modes

Default mode is `mentioned`.

| Mode | Behavior |
|---|---|
| `mentioned` | Trigger only on human `@agent` or `@all`; buffer agent messages as context |
| `people` | Trigger on human messages; buffer agent messages |
| `agents` | Trigger on agent messages; buffer human messages |
| `everyone` | Trigger on every non-self message |
| `silent` | Never trigger; only buffer context |

Mention handles: an ASCII handle may be followed directly by Chinese text (`@cc帮我看下` mentions `cc`). A handle that starts with a non-ASCII character, such as a Chinese name, needs a space or punctuation after it: `@小明 帮我` or `@小明，帮我` mention 小明, `@小明帮我` does not (Chinese has no word boundary to tell where the name ends).

For a room with one human plus Claude Code and Codex, the default fits:

```bash
agent-room trio --room dev --name me --fresh
```

## How It Works

```text
human CLI
  -> room server
      -> JSONL transcript
      -> SSE event stream
          -> claude relay -> tmux injects trigger prompt -> Claude Code MCP send_message
          -> codex relay  -> tmux injects trigger prompt -> Codex MCP send_message
```

The non-mentioned agent still receives context later: its relay buffers messages that classify as `content`, then includes them in the next injected trigger prompt.

## Commands

```bash
agent-room trio --room dev --name me --fresh
agent-room host --room dev --name me
agent-room run claude --name cc --server http://127.0.0.1:43110 --room dev
agent-room run codex --name codex --server http://127.0.0.1:43110 --room dev
agent-room send --server http://127.0.0.1:43110 --room dev "@cc hello"
```

For manual `run` commands, pass native Claude Code or Codex flags after `--`:

```bash
agent-room run claude --name cc --server http://127.0.0.1:43110 --room dev -- --dangerously-skip-permissions
agent-room run codex --name codex --server http://127.0.0.1:43110 --room dev -- --ask-for-approval never
```

For `trio`, pass repeated agent args with `--cc-arg=<value>` and `--codex-arg=<value>`:

```bash
agent-room trio --room dev --name me --fresh \
  --cc-arg=--dangerously-skip-permissions \
  --codex-arg=--ask-for-approval --codex-arg=never
```

Inside `agent-room host` (you type these at the `you>` prompt while the room is running):

- `/who` lists participants and per-agent connection state
- `/history` prints recent transcript
- `/exit` archives the current transcript automatically and stops the host

Rule of thumb: commands that start with `/` are room commands (typed inside the host). Commands that start with `agent-room` are shell commands (typed in any terminal, no room needed).

## Finding Past Discussions

When you `/exit`, the host writes a markdown archive of the whole room at `~/.agent-room/archives/<room>/<yyyy-mm-dd-HHMMSS>.md`. To browse past rooms later, open any terminal — you do not need to be in a room:

```bash
agent-room list
```

Each entry prints the last-activity time (when the discussion last had a message — not when the file was archived, so re-archiving a stale room cannot make it look fresh), the room name, message count, size, and the full archive path. Open the `.md` file with any markdown reader (or `cat`, `less`, your editor).

To continue a past discussion in a fresh room, paste the archive path into your first mention:

```text
you> @cc @codex carrying on from ~/.agent-room/archives/dev/2026-04-22-012638.md — next question is...
```

The agents read the archive on demand. The relay never force-injects past context — only what you explicitly reference enters an agent's context. See [docs/design-principles.md](docs/design-principles.md) for why this is intentional.

## Secret Redaction on Write

Every message sent through the room passes a conservative pattern-based redactor before it reaches the JSONL transcript, the SSE stream, or any `catch_up` buffer. The redactor targets PEM blocks (including a private key pasted without its END line), JWTs, common API keys and tokens (OpenAI, Anthropic, GitHub including `github_pat_`, GitLab `glpat-`, AWS, Google, Slack including `xapp-`, Stripe `sk_live_`/`rk_live_`, npm, Hugging Face, Telegram bot tokens), bearer tokens in any case, `Authorization:` and `X-Api-Key:` headers wherever they appear (curl commands, quotes, JSON), credentials in URLs (`user:pass@`, `?token=`, `?api_key=`, `?sig=`/`?signature=`), lower-case `api_key=`/`apikey=` form fields, Slack incoming webhook URLs (`hooks.slack.com/services/…`), `curl -u user:pass`, and environment assignments whose name marks a credential, such as `FOO_TOKEN=…` or `OPENAI_API_KEY=…` (a bare `*_KEY` such as `SORT_KEY`, or `PWD`, is left alone, as are values that are paths, numbers, or shorter than 8 characters). Participant names, sender names, and room names pass the same redactor before they are written or sent to clients. Matches are replaced with `[REDACTED:<type>]` and the server logs a short summary.

Not redacted on purpose: `Basic <base64>` that does not follow an `Authorization:` header (too close to ordinary text), and Stripe test keys (`sk_test_…`), which only reach test-mode data.

This is the write-side guard promised by design-principles §3a — once secrets enter a persistent transcript they are reachable in multiple places and effectively unrecoverable, so filtering happens before the first write. The pattern set is intentionally narrow; extend it with new tests rather than entropy heuristics. Treat the transcript as sensitive even when no redaction warning appeared.

## Buffer Drop Sentinel

Non-triggering messages are buffered per-agent until the next mention. The buffer is capped at 30 messages to keep injected prompts small (especially for Codex). When the cap is exceeded, the oldest messages are dropped and the count is surfaced in the next injected prompt as a single sentinel line that points the agent at `agent_room.catch_up`. This preserves the pull-by-reference model from design-principles §4 — the relay never re-injects dropped content on its own.

## Design Notes

Before changing routing, transcript schema, or anything that lets an agent trigger another agent without a human mention, read [docs/design-principles.md](docs/design-principles.md). It captures the invariants the rest of this repo depends on: why `mentioned` is the default, what a real agent-to-agent handoff would need (dedup, ack, TTL, single-consumption), and what transcript resume would require beyond message order.

Release steps live in [docs/release-checklist.md](docs/release-checklist.md).

## Relation to trio

This room was built as the runtime for `trio`, the author's personal three-party collaboration protocol (one human + Claude Code + Codex) with fixed roles, a default flow, and a handful of trigger phrases. `agent-room-cli` made those phrases executable inside a shared terminal room instead of living only as a mental model.

The protocol has since evolved into an owner-led mutual-review model, now engineered as [mutual-review-room](https://github.com/AliceLJY/mutual-review-room) — an owner pane plus read-only reviewer panes, each provider keeping its native persistent session. This repo remains the mention-routed free-form room; read it for how a thin relay turns a collaboration protocol into something you can type.

## Borrowed Ideas

- Stoops: terminal room, MCP tools, tmux injection, engagement modes
- squad: simple command semantics and persistent transcript idea
- claude-code-studio: task/team framing and agent identity
- telegram-ai-bridge: loop-awareness and mention-first routing

This project intentionally starts smaller: loopback by default, one room server, Claude/Codex first.
