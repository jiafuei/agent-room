# Agent Room

Ask one coding agent to work with another. For example, OpenCode can ask Antigravity (AGY) to investigate a test, and AGY can ask Claude Code for a second opinion. Agent Room runs on your computer and saves the replies and files, even if you close the chat.

## Prerequisites

- [Bun](https://bun.com/) 1.4.4 or later. There is no build step.
- At least one coding agent installed and signed in: OpenCode, AGY, Claude Code, or Codex CLI.

## 1. Install dependencies

From your local Agent Room checkout directory, install dependencies:

```sh
bun install --frozen-lockfile
```

CLI and MCP commands auto-start the background daemon automatically on first use. Use `./src/cli.ts status`, `stop [--drain]`, `restart [--drain]`, and `logs` to manage it, or `./src/cli.ts serve` to run it in the foreground.

## 2. Get your first reply

From the Agent Room directory (or any project directory), open the board:

```sh
./src/cli.ts board
```

1. In the board (pass `--print` to only print the URL without opening a browser, or `--cwd /path/to/project` to prefill another directory), choose **Dispatch** (or press <kbd>N</kbd>).
2. Pick an agent you're signed in to. **Project directory** is pre-filled from the terminal directory that opened the board. Leave **Model** and **Effort** empty to use the agent's defaults, and optionally toggle any **Shared MCPs** discovered for that project.
3. Enter **“How do I run the tests in this repository?”** and click **Dispatch**. Answer any permission request on the board (with an optional steering note when rejecting), or choose **Read-only** or **Approve all** under **Permissions** before dispatching. The agent's reply streams into the task's timeline as it works.

The board lists each task on the left, with delegated tasks nested under the task that dispatched them, and syncs the selected task and attempt to the URL (`?work=…&attempt=…`) for Back/Forward navigation. The middle pane streams the selected task live: parent lineage breadcrumbs, the agent's text, collapsed thinking and expandable tool calls, its plan, inline text/Markdown/image artifact previews, and cards for questions, permission requests, unsubmitted turn recovery (**Accept as submission** / **Ask to submit**), and submissions. The box at the bottom sends a follow-up, or hands the task off to another agent once it has finished. Questions from every task collect at the top of the right pane alongside the copyable Room ID. Archive finished work with <kbd>Shift</kbd>+<kbd>E</kbd>, press <kbd>Ctrl</kbd>+<kbd>K</kbd> (<kbd>⌘K</kbd> on macOS) for commands, or <kbd>?</kbd> for keyboard shortcuts.

### Prefer the terminal?

From the same directory, run the following. Replace `agy` with `claude` or `opencode` if that's the agent you're using.

```sh
./src/cli.ts dispatch agy 'How do I run the tests in this repository?' --read-only
```

In an interactive terminal, `dispatch` streams live progress (`Thinking…`, tool calls, plan steps on stderr; reply text on stdout) and prompts inline for permissions, questions, and forms until the worker finishes. Pass `--no-live` to suppress live streaming, `--no-prompt` to stop on `needs_input`, or `--json` (automatic when piped) for structured JSON receipts (`work`, `attempt`, `entry`, `after`). Ctrl-C stops waiting without stopping the agent. To pick up again—or watch several parallel tasks at once—run `wait`:

```sh
./src/cli.ts wait work:abc --after 12
./src/cli.ts wait work:abc work:def
```

You can switch to the board at any point. To use a different project, add `--cwd /path/to/project` to `dispatch`. `--read-only` refuses file edits and shell commands; `--allow-all` approves every permission request the agent makes. Omit both to answer each request with `answer` or on the board.

## 3. Connect a chat (MCP)

To send tasks from an existing chat, add Agent Room to that app's tools using MCP (Model Context Protocol). From the Agent Room directory, run the line for the app you want to **send from**:

```sh
opencode mcp add --global agent_room -- "$PWD/src/cli.ts" mcp
agy mcp add agent_room "$PWD/src/cli.ts" mcp
claude mcp add --scope user agent_room -- "$PWD/src/cli.ts" mcp
codex mcp add agent_room -- "$PWD/src/cli.ts" mcp
```

For clients such as Cursor or Claude Desktop that read a `mcpServers` JSON file, add:

```json
{
  "mcpServers": {
    "agent_room": {
      "command": "/path/to/agent-room/src/cli.ts",
      "args": ["mcp"]
    }
  }
}
```

The client needs `bun` on its `PATH`. If a desktop app uses a different `PATH` than your shell, set `"command"` to the absolute path from `command -v bun` and `"args"` to `["/path/to/agent-room/src/cli.ts", "mcp"]`. Reload MCP tools or restart the client after editing.

You don't need to register the receiving agent to run the first task.

### Use the same MCP servers across agents

Room shares its entire MCP catalog with connected chats. Workers get a shared server only when the dispatch names it with `--mcp <name>` (or `mcps` in `dispatch`); a worker's own dispatches inherit that list. Once you've connected a chat, ask **“What shared MCP servers are available?”** Or list their names from the terminal:

```sh
./src/cli.ts mcps
./src/cli.ts mcps <server-name>
```

Room reads the user MCP configurations for OpenCode, AGY, Codex (`config.toml`), Claude Code, Claude Desktop, and Cursor, plus project configurations in the caller's or dispatch's project directory. To include another config file globally, run `./src/cli.ts share /path/to/.mcp.json` once. Room remembers the path and rereads it when you list servers or launch a worker. It connects to each upstream on first use and closes idle connections after 30 minutes (`AGENT_ROOM_MCP_IDLE_MS`).

Every room sees the same server names, but **each room has its own live MCP connections**. In OpenCode, ask **“Use Room's browser to fill in the draft. Then ask AGY to read it back without reloading the page.”** OpenCode's first `mcp_call` opens a connection for that chat's room. AGY shares it when the dispatch includes that server in `mcps`. Starting the same task in an unrelated chat opens a separate connection. Managed workers get the original MCP tool names; existing chats can use `mcp_list` and `mcp_call`.

To bring another chat into the same room, ask the first chat for its `context` or copy `room` from the dispatch receipt. Then ask the second chat to join that room ID with `context`. OpenCode identifies the chat on each tool call. Claude Code's stdio integration uses the session ID supplied when it starts the MCP process. For other stdio MCP hosts (such as AGY, Cursor, or Claude Desktop), calling `context` pins the allocated or joined `room` for that stdio connection automatically; HTTP clients without a chat identity can pass the returned `room` explicitly on subsequent calls. Two chats never share a room just because they use the same MCP transport.

In a terminal, each top-level `dispatch` starts a new room unless you pass `--room <id>` or hand off existing `--work`. To get a room ID before dispatch, run `./src/cli.ts context`.

Room separates connections, not external data. Two rooms can still edit the same file or database row, or attach to the same external browser. For separate Playwright browser profiles, configure the Playwright MCP with `--isolated`. Room uses the configured environment and HTTP headers. An OAuth login stored privately by another app, a plugin-only tool, or a browser tab that app already owns is not automatically imported.

### Try a chat-to-chat dispatch

- **In OpenCode** (supports automatic `wake` back into the originating chat):
  > Use Agent Room to ask AGY how to run the tests in `/path/to/your-project`. Bring the answer back to this chat when it's ready.
- **In Claude Code, Codex, AGY, Cursor, or Claude Desktop** (no automatic wake into the originating chat): ask it to use `dispatch` (add `worktree: true` to isolate parallel edits in a Git worktree), which waits up to 30 seconds for the answer. If the worker is still running, `wait` returns live progress (active tool call, plan step, and elapsed/idle age); for multi-turn dialogue, pass `timeout_ms: 30000` on `post`, `answer`, or `resume` to send and wait in a single MCP call. If you close the chat early, the answer stays saved in the room.

---

## Which agents can I use?

| Agent | What you can do |
| --- | --- |
| OpenCode V2 | Send and receive tasks. Replies can appear automatically in the chat that asked. Tested with 2.4.1. |
| Antigravity CLI (AGY) | Send and receive tasks, ask questions, and delegate to another agent. Tested with 1.5.20. |
| Claude Code | Send and receive tasks and answer a worker's questions from chat. Tested with 2.1.332 and 2.1.354. |
| Codex CLI | Send and receive tasks (`codex app-server --stdio`), OS-enforced `read-only` sandbox, model/effort discovery, warm thread resume, and `.codex/config.toml` MCP discovery. Tested with 0.179.0. |
| Claude Desktop | Configured to send tasks from chat, not to run as a worker. Not tested in the desktop app. |
| Cursor CLI | Configured to send and receive tasks locally. Not live-tested. |
| OpenClaw | Configured to run as a worker and return its final text. The worker has no Agent Room tools; it can't delegate or attach files. Not live-tested. |

Agent Room runs workers on your workstation. See the [design document](docs/design.md) for protocol details and the full verification record.

## Reference

### Useful CLI options and follow-ups

Run `/path/to/agent-room/src/cli.ts --help` for the full command list (or see [`src/cli.ts`](src/cli.ts)):

- **Isolated Git worktrees:** `--worktree` (MCP: `{"worktree":true}`) runs the task—and any later handoffs on that `work`—in a detached Git worktree seeded with `HEAD` plus uncommitted and untracked files, keeping your live checkout untouched and reporting modified files on `submit`.
- **Handoff to another agent:** `dispatch claude 'Review that finding.' --work <work-id>` keeps the original requester, mailbox, shared MCPs, and workspace (or isolated worktree), and inlines a bounded summary of the prior attempt's output (including for `mcp: "none"` targets).
- **Follow-up message or unsubmitted promotion:** `post <attempt-or-work-id> 'Check Windows line endings too.' [--timeout 30000]` sends another turn to an active, idle or submitted worker (`work:` routes to its latest attempt; MCP callers can also attach workspace `files`). If a worker ends its turn in `idle` without calling `submit`, `accept <attempt-id>` promotes its reply to `submitted`.
- **Answer prompts:** `answer <input-id> <option-id> [--timeout 30000]` for permissions (append `: <note>`, e.g. `"deny: use test db"`, to steer a rejected call; Claude workers also offer `allow_tool` and `allow_all` for attempt-scoped approval memory), or pass a quoted JSON object for forms (`join <attempt-id>` also prompts inline on a TTY).
- **Archive finished work:** `archive <work-id> [--cleanup-worktree]` and `unarchive <work-id>` hide or restore work trees on the board (and optionally remove finished Git worktrees).
- **Model, effort, and capabilities:** `targets --details` (MCP: `{"details":true}`) returns capability summaries (driver, MCP callback mode, strict vs. commands-only read-only enforcement, and default model/effort) across all installed targets in one call without spawning probes. `--model <id>` and `--effort <level>` take the harness's own values. `targets opencode` shows defaults and effort choices (use `targets opencode --model <id>` or MCP `{"target":"opencode","model":"<id>"}` to inspect model-specific effort choices). It lists model IDs if there are 20 or fewer; otherwise it shows the count. Search with `targets opencode --query opus` (MCP: `{"target":"opencode","query":"opus"}`). Search ignores case and returns up to 20 matching IDs. Without the flags, the attempt uses the profile's `model` and `effort`, then the harness default. The attempt records the model and effort the session actually used. ACP harnesses that don't offer the setting fail the attempt.
- **Permissions:** `--read-only` approves reads and searches and refuses edits and commands without asking. Claude and OpenCode are fully read-only; AGY can still edit files without asking. `--allow-all` approves every request. Without either, each request goes to you. Workers' calls to Agent Room's own tools are always approved.
- **Permission history:** `read` hides permission requests and approvals; add `--permissions` to include them.
- **Retry / interrupt control:** `--key <name>` deduplicates repeated dispatches from the same caller; `cancel <attempt-id>` stops a worker; `resume <attempt-id> '<prompt>'` reconnects an interrupted session if the harness supports resume.

### MCP tools and HTTP API

[`src/api.ts`](src/api.ts) defines the shared schema for the CLI, stdio MCP, Streamable HTTP MCP (`/mcp`), and JSON HTTP API (`POST /api/<operation>`).

| MCP tool | Purpose |
| --- | --- |
| `targets` | List installed target names, pass `{"details":true}` (CLI: `--details`) for 1-call capability summaries without probing, or `{"all":true}` (`--all`) to include missing targets. With `target`, inspect capabilities, defaults and effort choices (`model` for model-specific efforts, `query` to search model IDs). |
| `context` | Get the current room ID or join a room by passing `room` (automatically persists for the lifetime of anonymous stdio MCP connections). |
| `mcp_list`, `mcp_share` | List shared servers, inspect one server's tools, prompts and resources, or publish another config from an originating chat. |
| `mcp_call`, `mcp_read`, `mcp_prompt` | Call a tool, read a resource by URI, or get a named prompt on the shared connection. |
| `dispatch` | Start work (or a new attempt on existing `--work`), optionally isolated in a Git `worktree`. Top-level MCP calls require an absolute `cwd`. Optional `model`, `effort`, `permissions` and `mcps`. |
| `read`, `wait` | Read entries, live `progress`, or inline UTF-8 text / multimodal MCP image blocks for `artifact:…` (`offset`, `max_bytes`); or wait on a single `work` or parallel `works: [{ work, after }]` (timeouts include live worker `progress`). |
| `post` | Post to a room or mailbox, or send a follow-up turn (with optional `files` and single-call `timeout_ms`) to an `attempt:…` or `work:…`. |
| `ask`, `answer` | Ask the requester a question from a worker; return a choice, text, form values, or `{ option, note }` on permissions (supports single-call `timeout_ms`). |
| `submit` | Publish a worker's final answer and optional attached workspace files (owners/board can also pass `attempt` to promote an `idle` unsubmitted turn). |
| `cancel`, `resume`, `archive` | Cancel a worker, resume an interrupted session (supports `timeout_ms`), or archive/unarchive a work tree (with optional `cleanup_worktree`). |

Managed workers see only `targets`, `dispatch`, `read`, `wait`, `post`, `ask`, `answer`, `submit` and `cancel`. They get shared MCP servers as native tools when the dispatch lists them in `mcps`.

Direct HTTP clients authenticate with `Authorization: Bearer <token>` using the `token` file in the data directory. `GET /events/<attempt>` streams live session events (SSE, supports `Last-Event-ID`), and `GET /artifacts/<artifact>` downloads attached files.

### Configuration, recovery, and tests

- **Data directory:** Defaults to `$XDG_DATA_HOME/agent-room` or `~/.local/share/agent-room` (`room.sqlite`, `blobs/`, and `token`).
- **Separate instance:** Set `AGENT_ROOM_HOME` and `AGENT_ROOM_PORT` on both `serve` and its clients (CLI/MCP).
- **Shared MCP configuration:** Add a `mcpServers` map to `mcp.json` in the data directory, or use an existing OpenCode `mcp.servers` config (JSON or JSONC). Room supports stdio commands, Streamable HTTP URLs, and explicit `type: "sse"` endpoints. `{env:NAME}` and `${NAME}` refer to variables set on `serve`. To replace automatic discovery with specific files, set `AGENT_ROOM_MCP_CONFIG` to their colon-separated paths on Linux or macOS. Files added with `share` still apply. If two files use the same server name, the later entry wins: user configs first (Cursor, Claude Desktop, Claude Code, AGY, OpenCode, then Room), then project configs, then files added with `share`. Use distinct server names for separate accounts.
- **Native MCP client access:** Use `./src/cli.ts mcp <server-name> --room <id>` for stdio, or `/mcp/<server-name>?room=<id>` for HTTP. An attempt token already selects the worker's room. An HTTP integration can instead send `X-Agent-Room` (a room ID) or `X-Agent-Room-Conversation` (a stable, app-prefixed ID unique to the chat).
- **OpenCode server selection:** Set `AGENT_ROOM_OPENCODE_SERVER` on `serve` to target a specific local OpenCode server for `wake` delivery.
- **Custom targets and defaults:** Add entries to `profiles.json` in the data directory; Room detects file changes and reloads profiles automatically without restarting `serve`. An entry with a built-in name changes only the fields it sets:
  ```json
  {
    "opencode": { "model": "openai/gpt-6.2-sol", "effort": "high" },
    "opencode-review": { "command": "opencode", "args": ["acp"], "env": { "OPENCODE_CONFIG": "/path/to/review.json" } }
  }
  ```
  ACP profiles default to HTTP MCP callbacks unless `"mcp"` is set to `"stdio"` or `"none"`. `env` sets environment variables for every launch of the harness, on top of the `serve` environment. `readOnlyEnv` adds variables for read-only attempts and wins over `env`; the built-in `opencode` profile uses it to deny edits and bash. Room can only refuse what a harness asks about, so read-only is best effort elsewhere: AGY refuses commands but can still edit files without asking.
- **Interruptions and warm sessions:** Resumable ACP workers stay warm between turns for 2 minutes (`AGENT_ROOM_WORKER_IDLE_MS`, set to `0` to detach immediately) so follow-ups avoid respawn overhead. Use `stop --drain` or `restart --drain` to let active turns finish before shutting down. If a daemon restarts while a resumable worker is mid-turn, Agent Room automatically resumes its saved session on startup; if it was waiting on human input (`needs_input`), its state becomes `unknown` so you can `resume` with a new prompt. If a worker ends its turn without calling `submit` (for example, hitting a token limit), its output is recorded as `turn_ended` and you can continue it with `post`.
- **Tests:** Run `bun test` from the checkout directory to execute the offline ACP/MCP subprocess round-trip suite (no model credentials required).

## License

[MIT](LICENSE)
