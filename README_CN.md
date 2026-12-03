# Agent Room CLI

一个本地 CLI 房间，让你、Claude Code 和 Codex 在同一个终端协作空间里对话。

主文档是英文版：[README.md](README.md)。

> **状态：** 稳定 · 低频维护 · 2026-10 最后核验。

设计目标很直接：保留原生 AI CLI，把它们放进同一个共享终端房间，并让 agent 只在被点名时回答。

**给谁用：** 已经在终端里用 Claude Code（Codex 可有可无）、想要一个自由讨论房间的人——你打 `@cc` 或 `@codex`，只有被点名的 agent 回答。如果你要的是结构化互审——一个 owner 会话、几个冷读且彼此隔离的 reviewer、每一轮都有持久记录——请用 [mutual-review-room](https://github.com/AliceLJY/mutual-review-room)，本仓不做这件事。

```text
you> @cc review the retry design
cc> I see two risks...

you> @codex do you agree with cc?
codex> Mostly, but I would change the backoff cap...

you> @cc fold codex's point into the final recommendation
cc> Updated recommendation...
```

![真实运行的房间：一个人加一个 Claude Code agent，只有被点名的 agent 回答。](docs/assets/room-demo.png)

## 这是什么

`agent-room` 会启动一个本地 HTTP/SSE 房间服务器。你的消息、Claude Code 的消息、Codex 的消息会进入同一份 transcript。

`agent-room run claude` 和 `agent-room run codex` 会在 tmux 里启动原生 CLI。每个 agent 会获得：

- MCP tools：`send_message`、`catch_up`、`who`
- 房间事件 relay
- 基于 mention 的唤醒策略
- 未被要求回答时的上下文缓冲

它是你在自己终端里坐进去的房间，不是把 agent 转发到聊天软件的桥。

## 安全边界

- 房间默认只绑定 `127.0.0.1`，并且**没有应用层鉴权**。`host` 和 `trio` 遇到非 loopback 的 `--host` 会拒绝启动，除非同时显式传入 `--unsafe-no-auth`。
- `--unsafe-no-auth` 只是明确接受风险的逃生口，不是安全的远程模式：任何能连到该端口的设备都能读取 transcript、订阅 SSE、注册参与者和发送消息。远程使用应优先走保留 loopback 监听的鉴权隧道。如果某个 agent 的 CLI 已经退出、pane 落回了 shell，开着 `--unsafe-no-auth` 时一条 `@它` 的消息本可能被当成 shell 输入敲进去；现在 bridge 在每次注入前都会先查 pane 的前台进程，命中就丢弃这条消息（并向 room 回一条系统提示），不会再敲进那个 shell。
- API 不开放跨域浏览器读取，JSON 请求体上限为 64 KiB。这些只是收窄暴露面的措施，不能代替鉴权。
- `~/.agent-room/` 下的 JSONL transcript 和 markdown 归档仍是敏感明文。pattern 脱敏只能尽力而为，不能保证剔除所有凭据或隐私内容。

## 资源上限

服务端会限制长期驻留的内存状态，append-only JSONL transcript 不会因此删除内容：

- 每个服务进程最多加载 100 个房间。达到上限后，新房间请求返回 `503`，已加载房间继续可用。
- 每个已加载房间在内存中保留最新 10,000 条消息和 20,000 个事件。超过上限后，`snapshot`、`/history`、`catch_up`、断线重放以及该进程生成的归档只能看到保留窗口；更早的记录仍留在 JSONL 文件中供人工恢复，HTTP/MCP API 不再返回窗口以外的记录。
- `GET /rooms/<room>/messages` 默认返回 50 条，只接受 1 到 100 的整数；`0`、`NaN` 等非法值返回 `400`。
- 普通 `RoomClient` 请求默认 10 秒超时。写操作超时只代表客户端停止等待，服务端仍可能完成写入，重试前应先检查当前状态。长期 SSE 流仍由调用方传入的 abort signal 控制。

所有配置值都必须是正整数。启动 `agent-room` 前可用 `AGENT_ROOM_MAX_LOADED_ROOMS`、`AGENT_ROOM_MAX_MESSAGES_PER_ROOM`、`AGENT_ROOM_MAX_EVENTS_PER_ROOM` 和 `AGENT_ROOM_REQUEST_TIMEOUT_MS` 覆盖默认值。

## 升级注意

- **旧版本启动的 tmux 会话，升级后新版本不认识。** 名字里含非 ASCII 字符（比如中文的 agent 名或房间名）时，对应的 tmux 会话名变了。新版本既找不到、也不会自动关闭按旧规则命名的会话，里面的 agent 会继续跑。需要手动查看并关闭：

```bash
tmux ls
tmux kill-session -t <旧会话名>
```

- **旧日志文件保留、只读。** 按旧文件名写下的日志原样留在数据目录里，重放时照样读出、并只归属到它自己的房间；新消息写到新文件名。

## 安装

从本地 checkout 克隆并编译安装（`npm install -g github:...` 在全局准备 git 依赖时不会安装 `tsc` 等 devDependencies，会导致编译失败）：

```bash
git clone https://github.com/AliceLJY/agent-room-cli.git
cd agent-room-cli
npm install
npm run build
npm link
```

前置依赖：

- Node.js 20+
- tmux
- Claude Code CLI，用于 `agent-room run claude`
- Codex CLI，用于 `agent-room run codex`（可选：需要你自己的 Codex 订阅并已登录；没有的话用 `agent-room host` 加 `agent-room run claude`）

## 快速开始

一条命令打开一个三窗格 tmux 房间。`trio` 要求 `claude` 和 `codex` **两个**都在 `PATH` 里；缺 `codex` 会直接报 `Error: codex CLI is required but was not found in PATH` 退出。没有 Codex 的话，直接看下面的「**只有 Claude Code？**」。

```bash
agent-room trio --room dev --name me --fresh
```

左边窗格是你的聊天框，右边两个窗格分别跑 Claude Code 和 Codex。你在左边输入：

```text
you> @cc first pass on this design
you> @codex challenge cc's conclusion
you> @all settle on the final version
```

默认已开启鼠标切 pane。Codex 要登录时，可以直接点右下角 Codex 窗格处理；也可以按 `Ctrl-b` 再按方向键切换，或者 `Ctrl-b q` 显示 pane 编号后按数字。

窗格出现不等于 agent 就绪。左边窗格会先打印 `[room] launching @cc (claude)…`（表示开始启动），等该 agent 的 MCP 真正接上房间后才打印 `[room] @cc connected (claude)`。@ 一个 agent 之前先等它的 `connected`；`/who` 也能看每个 agent 的连接状态。

在 `you>` 提示符里粘贴多行文本会聚合成一条消息（不再一行变一条）；注入到 agent 窗格的 prompt 走 bracketed paste，贴进去的代码和 diff 全程保留格式。

**只有 Claude Code？** `trio` 会同时启动两个 CLI。改成自己开房间、只接入 Claude：

```bash
agent-room host --room dev --name me                                        # 终端 1：房间和你的输入框
agent-room run claude --name cc --server http://127.0.0.1:43110 --room dev  # 终端 2
```

Codex 会复用你正常的 `~/.codex` 登录态。`agent-room` 只会通过临时 CLI 参数传入房间 MCP 配置，所以重开房间不应该要求重新登录 Codex。

如果只想创建 tmux 房间、稍后自己 attach：

```bash
agent-room trio --room dev --name me --fresh --no-attach --keep
tmux attach -t agent_room_dev_trio
```

## 路由模式

默认模式是 `mentioned`。

| Mode | 行为 |
|---|---|
| `mentioned` | 只在人类发出 `@agent` 或 `@all` 时触发；agent 消息只缓冲为上下文 |
| `people` | 人类消息会触发；agent 消息缓冲 |
| `agents` | agent 消息会触发；人类消息缓冲 |
| `everyone` | 每条非自己消息都会触发 |
| `silent` | 从不触发，只缓冲上下文 |

@ 的写法：英文句柄后面可以直接接中文（`@cc帮我看下` 会唤醒 `cc`）。以中文等非 ASCII 字符开头的句柄（比如中文名）后面要留空格或标点：`@小明 帮我`、`@小明，帮我` 能唤醒小明，`@小明帮我` 不行（中文没有词边界，分不出名字在哪结束）。

一个人加 Claude Code 和 Codex 的房间，默认的 `mentioned` 就合适：

```bash
agent-room trio --room dev --name me --fresh
```

## 工作方式

```text
human CLI
  -> room server
      -> JSONL transcript
      -> SSE event stream
          -> claude relay -> tmux injects trigger prompt -> Claude Code MCP send_message
          -> codex relay  -> tmux injects trigger prompt -> Codex MCP send_message
```

未被点名的 agent 后续仍然能看到上下文：它的 relay 会把 `content` 类型消息缓冲起来，下次被点名时一起注入。

## 命令

```bash
agent-room trio --room dev --name me --fresh
agent-room host --room dev --name me
agent-room run claude --name cc --server http://127.0.0.1:43110 --room dev
agent-room run codex --name codex --server http://127.0.0.1:43110 --room dev
agent-room send --server http://127.0.0.1:43110 --room dev "@cc hello"
```

手动 `run` 时，原生 Claude Code 或 Codex 参数放在 `--` 后面透传：

```bash
agent-room run claude --name cc --server http://127.0.0.1:43110 --room dev -- --dangerously-skip-permissions
agent-room run codex --name codex --server http://127.0.0.1:43110 --room dev -- --ask-for-approval never
```

用 `trio` 时，通过重复的 `--cc-arg=<value>` 和 `--codex-arg=<value>` 传参数：

```bash
agent-room trio --room dev --name me --fresh \
  --cc-arg=--dangerously-skip-permissions \
  --codex-arg=--ask-for-approval --codex-arg=never
```

在 `agent-room host` 里（房间开着时，在 `you>` 提示符后面敲）：

- `/who` 列出参与者和每个 agent 的连接状态
- `/history` 打印最近 transcript
- `/exit` 自动归档当前 transcript 并停止 host

记一个规律就不会混：`/` 开头的是房间命令（在 host 里敲），`agent-room` 开头的是系统命令（在任何终端里敲，不用进房间）。

## 回头查以前的聊天

`/exit` 时 host 会把整个房间写成一份 markdown，路径是 `~/.agent-room/archives/<房间名>/<年-月-日-时分秒>.md`。以后想翻旧账，打开任何终端——不用在房间里——敲：

```bash
agent-room list
```

每条输出的时间是该讨论的最后活动时间（最后一条消息的时间，不是归档时间——重复归档旧 transcript 不会让它看起来像新讨论），后面是房间名、消息数、文件大小和完整路径。用任何 markdown 阅读器（或 `cat`、编辑器）打开 `.md` 文件即可。

想在新房间接着以前的讨论聊，首次 @ 时贴上 archive 路径：

```text
you> @cc @codex 接上 ~/.agent-room/archives/dev/2026-04-22-012638.md 的讨论，下个问题是……
```

agent 会自己 Read 那份 markdown。relay 不会主动把旧上下文塞进新会话——只有你显式引用的内容才进入 agent 上下文。这么设计的原因见 [docs/design-principles.md](docs/design-principles.md)（英文）。

## 写入时的密钥剔除

每一条进入房间的消息在落到 JSONL transcript、推上 SSE 流、进入 `catch_up` buffer 之前，都会先过一层保守的 pattern 匹配。目前覆盖 PEM block（包括只贴了 BEGIN、没有 END 的私钥）、JWT、常见 API key 和令牌（OpenAI / Anthropic / GitHub 含 `github_pat_` / GitLab `glpat-` / AWS / Google / Slack 含 `xapp-` / Stripe `sk_live_` 与 `rk_live_` / npm / Hugging Face / Telegram 机器人令牌）、任意大小写的 bearer token、出现在任何位置的 `Authorization:` 与 `X-Api-Key:` header（curl 命令、引用、JSON 里都算）、URL 里的凭据（`user:pass@`、`?token=`、`?api_key=`、`?sig=`/`?signature=`）、小写的 `api_key=`/`apikey=` 表单字段、Slack 的 webhook 地址（`hooks.slack.com/services/…`）、`curl -u 用户:密码`，以及 `FOO_TOKEN=…`、`OPENAI_API_KEY=…` 这类变量名明确指向凭据的环境变量赋值（单独以 `_KEY` 结尾的如 `SORT_KEY`、以及 `PWD` 不算；值是路径、纯数字或少于 8 个字符时也不遮）。参与者名、发送者名和房间名在落盘和发给客户端之前也过同一层脱敏。命中的部分会替换成 `[REDACTED:<type>]`，服务端会 warn 一行命中摘要。

有意不遮的两种：不跟在 `Authorization:` 后面的 `Basic <base64>`（太容易和普通文本混淆），以及 Stripe 的测试密钥 `sk_test_…`（只能访问测试数据）。

这一层对应 design-principles §3a 的写入侧防线——secret 一旦进入 transcript，在归档 / catch_up 里也可能被读出来，撤回成本极高，所以过滤必须在第一次写入之前发生。pattern 集合刻意保守，要扩也优先新增 pattern + 测试，而不是加熵启发；即使没有出现脱敏警告，也要把 transcript 当敏感内容看待。

## Buffer 截断提示

每个 agent 在两次 mention 之间会把其它消息缓冲在本地。buffer 上限是 30 条，防止下一次 mention 注入时 prompt 炸掉（Codex 上下文尤其窄）。超过上限时最早的消息会被丢弃，丢弃条数会在下一次注入的 prompt 里作为一行 sentinel 出现，并指向 `agent_room.catch_up`。这保留了 design-principles §4 的 pull-by-reference 原则——relay 不主动把被丢弃的内容再塞回来，只告诉 agent "有这回事，需要自己拉"。

## 设计约束

改动路由、transcript schema，或任何让 agent 在没有人类 @ 的情况下触发另一个 agent 的路径之前，请先读 [docs/design-principles.md](docs/design-principles.md)（英文）。里面写清楚了这个 repo 依赖的几条不变式：为什么 `mentioned` 是默认、真正要做 agent-to-agent handoff 的话需要同时设计什么（dedup / ack / TTL / 单次消费），以及要让 transcript 支持跨 session resume 需要哪些现在还没有的字段。

发布步骤见 [docs/release-checklist.md](docs/release-checklist.md)。

## 与 trio 的关系

这个房间最初是 `trio` 的 runtime——作者个人的三方协作协议（一个人类 + Claude Code + Codex），定义角色分工、默认流程、触发短语（`预读 brief` / `反向产品经理` / `借鉴审计` / `盲点扫描` / `三角制衡`）。`agent-room-cli` 让这些短语真的能在共享终端里被"说出来并触发"，不再只是一份心智模型。

这套协议后来演化成 owner 带队的互审模型，工程化落地是 [mutual-review-room](https://github.com/AliceLJY/mutual-review-room)——owner 窗格 + 只读 reviewer 窗格，各 provider 保持原生持久会话。本仓仍是那个 @ 点名路由的自由讨论房间；想借鉴的话，看这里怎么用一层薄 relay 把协作协议变成敲得出来的命令。

## 借鉴来源

- Stoops：终端房间、MCP tools、tmux 注入、engagement modes
- squad：简单命令语义和持久 transcript 思路
- claude-code-studio：任务/team framing 和 agent identity
- telegram-ai-bridge：loop-awareness 和 mention-first routing

这个项目当前刻意保持小范围：默认只绑定 loopback、一个 room server、先支持 Claude/Codex。
