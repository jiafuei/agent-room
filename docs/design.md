# Agent Room: dispatch work across coding harnesses

**Design and roadmap · 2026-11-30.** The workstation implementation and its supported commands are documented in the [README](../README.md). The caller can be an ordinary chat that was already open before Agent Room started. That last requirement drives the design.

## Decision

Build **one standalone TypeScript application**. `agent-room serve` runs the daemon; other `agent-room` commands connect to it. The daemon owns the board, starts workers, and keeps their sessions available after a caller disconnects. Run it on Bun, store work and messages in SQLite, and use Git and local files for code and artifacts. Drive an installed harness directly through ACP or its native CLI or API.

The first interaction is a round trip. Two OpenCode chats are open in the same checkout. From chat A, ask AGY to investigate a failing test that has not been committed. AGY asks which input to use, gets an answer in A, and sends its finding back to A. Nothing appears in B. If A closes during the investigation, its mailbox still receives the finding. Once this works, AGY can use the same operations to ask Claude Code for a second opinion.

**Dependency boundary.** This repository supplies the daemon, CLI, MCP frontend, session driver, and native integrations. The user installs only Agent Room, its runtime, and the harnesses they want to use; Git is needed for Git-backed workspaces. No separate session host, orchestration service, message broker, community CLI wrapper, or hosted account for the bridge is required. The stack recommendation assumes official ACP and MCP SDKs are acceptable as in-process wire-protocol libraries. Neither library owns session state, schedules work, or defines the storage format.

## How the protocols fit

| Interface | Which side speaks it? | What it buys us |
| --- | --- | --- |
| **MCP** (Model Context Protocol) | OpenCode, AGY, Claude, Cursor, or another caller → room tools | One integration per client, rather than one per pair. Dispatch, read, reply, publish results. Use ordinary tool calls as the baseline. |
| **ACP** (Agent Client Protocol) | Agent Room daemon → local agent subprocess | Start a session in a workspace, send a turn, stream output, answer requests, cancel. Additional operations such as resume or fork depend on the agent. |
| **Room HTTP API** | `agent-room` CLI → daemon | Read state and follow live session events over Server-Sent Events (SSE). Send inputs back by HTTP. Multiple viewers share the same session and pending questions. |
| **AHP** (Agent Host Protocol), optional | A compatible editor → Agent Room | If a specific editor needs AHP, implement that protocol on the daemon over the same session state. Dispatch, live viewing, and reconnect work independently of AHP. |
| **Native API or plugin** | Room ↔ a specific harness | Address an existing native chat, wake it, or steer a cloud run. Advertise only the operations established for that integration. |
| **A2A** (Agent2Agent), later | One independently operated service → another | Publish an Agent Card and exchange tasks, status, and artifacts across room owners. Useful when the remote party offers a service rather than access to its harness. |

```text
 Existing chat ── MCP tools ────────────┐
 agent-room CLI ── HTTP + SSE ──────────┼──► agent-room serve ──► SQLite + artifacts
 Managed worker ── MCP callback ────────┘          │
                                                  ├── ACP over stdio ──► AGY, OpenCode, Cursor CLI
                                                  ├── native CLI ──────► Claude Code
                                                  └── native API ──────► existing chat or cloud run
```

Configure one MCP server named `agent_room`. The local default is `agent-room mcp` over stdio. It can list the room tools before the daemon starts and connects on a tool call. If the daemon is down, the call reports how to start `agent-room serve`; the next call can reuse the same frontend. This lets a previously configured chat stay open across daemon restarts. A chat that has never loaded the MCP configuration still needs its harness's normal add or reload operation. Clients with a reachable daemon can use Streamable HTTP directly.

The message board and a swarm solve different problems. The board records what was asked, what was found, and who should hear back. A swarm is one way to decide what to do next. A human, a lead model, or a deterministic workflow can all use the same board. None needs to sit on the path of an ordinary direct message.

### Shared MCP connections

The daemon is also an MCP client. The catalog is workstation-wide. Live connections are keyed by room and server name. Each worker's attempt token selects the room for its `/mcp/<name>` endpoints or stdio proxies. An originating chat can reach the same connections with `mcp_call`, `mcp_read`, and `mcp_prompt`. Listing server names does not open a connection or allocate a room.

A chat gets a room when it first uses a server or dispatches. `context` can also allocate or explicitly select a room. SQLite remembers the selection for a known conversation (OpenCode session metadata, Claude Code stdio session environment, or a caller-supplied conversation header). An anonymous call gets a new room unless it supplies one. The room is visible in the reply so the agent can pass it on its next call. Native proxy clients must identify a room or conversation at handshake because their tool schemas belong to the upstream. The owner credential and transport are not conversation IDs.

Children, handoffs, and resumed attempts use the stored attempt room, including older records assigned to `room:main`. A worker cannot override that room. Closing a chat or refreshing an unchanged definition leaves its connection open. Replacing a server definition closes its connections in every room. Stopping the daemon drops all live connections; the room IDs survive. Connections can still point to the same external state, such as a database or browser opened elsewhere.

Room shares configured credentials by making the upstream request itself. A harness's private OAuth store and plugin tools need an integration with that harness. The proxy advertises tools, resources, prompts, and completions according to the upstream capabilities. It does not relay upstream requests for sampling, roots, or elicitation, or stream resource-change subscriptions.

## Technology choices

| Component | Choice | Reason |
| --- | --- | --- |
| Runtime and packaging | TypeScript, ESM, Bun, `bun.lock` | Ship the TypeScript source in one package with one executable, `agent-room`. Bun runs it directly and supplies the HTTP server, SQLite, and test runner. |
| Local worker driver | `node:child_process` and the official ACP TypeScript SDK (`@agentclientprotocol/sdk`) | The daemon owns the child process and is its ACP client. A profile specifies the installed executable and arguments. OpenCode and AGY share the same driver. |
| Client interfaces | `Bun.serve`, the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`), and the room CLI | Pass `/mcp` requests directly to the SDK’s Fetch handler; serve the JSON API and live event streams from the same listener. Support the 2026-07-28 revision and the earlier handshake used by 2025-11-25 clients. |
| Room storage | `bun:sqlite`, WAL mode | Task creation, the initial board entry and a pending launch fit in one local transaction. The SQLite schema is compatible with rooms created by the Node implementation. |
| Code and evidence | Git revisions and worktrees; files addressed by SHA-256 for patches, logs, images and other blobs | A receiver can reproduce a result without the original chat. SQLite stores the manifest and references; blobs stay out of prompts until requested. |
| User interface | Existing harnesses, CLI, and local browser board | `agent-room inbox` reads replies, `agent-room join <attempt>` follows session events, and `agent-room answer` answers a pending question. `agent-room board` opens access to the same assignments, questions, and files in a browser. |

TypeScript still fits a standalone build: the first integration work is adapting protocol messages, streaming child output, and writing a native OpenCode integration, all of which can use the same types and runtime. Go or Rust would be attractive if distribution as a single native binary became more important than sharing that code. SQLite can handle the workstation's queue and inbox without a separate service.

### How the daemon hosts a session

1. Save the attempt, target profile, and workspace. For an ACP profile, start the installed executable with one child per active session. Connect its stdin and stdout to the ACP client; keep stderr separate. Negotiate capabilities with `initialize`, including `elicitation.form` when the driver can render forms. Follow the profile's advertised authentication flow when required. Surface `auth_required` and the sign-in method if the user needs to log in.
2. Give the attempt a callback credential before `session/new`. Supply the absolute `cwd` and an `mcpServers` entry named `agent_room`. Use a bearer header for HTTP MCP or pass the credential in the environment of the first-party stdio frontend. Keep the same name used by the user's installation so a harness with name-based overrides replaces that entry. Probe each profile with both configurations present: the callback must actually arrive with the attempt credential. A shared installation credential and a model-supplied attempt ID do not establish worker identity.
3. Save the returned ACP `sessionId` before `session/prompt`. The daemon alone writes prompts to this session and queues follow-ups until the current turn finishes. Handle `session/update`, stop reasons, and pending interactions. Keep `session/request_permission` option IDs and labels intact. For `elicitation/create`, preserve the requested form and map its answer, decline, or cancellation back to the agent. Profile-specific blocking calls, such as Cursor's plan question, use the same interaction records with their own response formats.
4. `agent-room join` reads the session snapshot and its event cursor, then follows events after that cursor. The daemon stores ordered session events in SQLite and serves them over SSE, so an event between the snapshot and subscription is still delivered. Viewers send replies, option selections, and cancellation to the daemon through HTTP. A second viewer attaches to the same process; closing either viewer just disconnects the stream.

For comparison, [Kandev](https://kandev.ai/docs/automation-and-mcp) documents the distinction between external and task-scoped tools, and [Agent Relay](https://github.com/AgentWorkforce/relay) distinguishes message storage from live delivery. These are useful design references; Agent Room implements both distinctions in its own process.

## What gets an address

| Record | Meaning | Example |
| --- | --- | --- |
| Room | The shared conversation and index of work. | `room:parser` |
| Work | A requested outcome, its requester, return mailbox and working directory. Stable across retries and handoffs. | `work:42`, “Explain the CRLF failure.” |
| Attempt | One assignment of that work to a target. Records the runner, workspace, execution state, and any backend binding. | `attempt:61`, AGY on workstation |
| Session binding | The runner and the backend identifiers needed to reach a conversation. Can span multiple turns. | Local runner, AGY profile, workspace, and ACP session ID; or Cursor cloud agent and run IDs |
| Entry | An attributed message, question, finding, decision or submission. May reply to an entry, refer to work and cite artifacts. | `entry:93`, “Only CRLF input fails,” with a test log |
| Interaction | A question or permission request tied to a live worker request. Persists who may answer, the form or choices, and whether it is still pending. | `input:8`, “Which failing fixture should I use?” |
| Artifact | An immutable result or checkpoint with a producer, media type, revision and retrievable contents or locator. | A patch against commit `a17…` |
| Mailbox and delivery | A durable recipient plus an optional binding for immediate delivery into a native chat. | `mailbox:17` → an enrolled OpenCode conversation |

The IDs here are illustrative and opaque to clients. A session is an address for a conversation; a **target profile** such as `agy@workstation` is an address for starting one. Dispatch to the profile for fresh context. Reply to a binding for continuity. Never guess the target from “most recent session in this directory.”

Use a short SQLite transaction per room mutation. Store work, attempts, entries, artifact metadata, mailboxes, and pending launches and deliveries as rows. Give entries a monotonic room cursor so `read(after: …)` resumes after disconnect. Write blobs to a temporary file and rename them into their content-addressed location before publishing the manifest. Keep session events separate from board entries: a viewer may need a tool trace, while a requester needs the submitted finding and its evidence. Batch adjacent text chunks rather than writing a row per token.

## The caller’s contract

The tools below belong to Agent Room. The CLI exposes the same operations and prints stable IDs usable in the next command.

| Tool | Effect |
| --- | --- |
| `targets` | List installed target names, or all configured names and executable availability with `all: true`. Inspect a named profile for its command and settings. |
| `dispatch` | With a goal, create work and its first attempt. With a parent work ID, create child work. With an existing work ID, start a new attempt on that same work (handoff or retry). Commit a durable receipt before running the agent, then wait for the first notice like `wait` (up to `timeout_ms`; 0 or wake delivery returns the receipt at once). |
| `read` | Read a task, room timeline or mailbox after a cursor. Entries contain artifact references; read an artifact by ID to fetch its contents or a download link. |
| `wait` | `wait(work, after, timeout_ms)` returns the next actionable entry after the cursor and the new cursor. These entries include a pending question, a submitted result, an unsubmitted final message, failure, cancellation, or an unknown outcome. A bounded timeout returns the current status and cursor. |
| `answer` | `answer(interaction, answer)` resolves a pending question using its declared fields or option IDs. For permission requests, present the original choices to the user through MCP elicitation or the CLI. The daemon forwards the selected answer to the waiting worker. |
| `post` | Send a message to a room or mailbox, or queue a follow-up prompt to a managed attempt. Workers can attach files from their checkout. |
| `ask` | Ask the requester a question from a managed worker and return its answer into the worker's existing tool call. |
| `submit` | Publish an attempt’s result, including artifacts and unresolved questions, and enqueue the reply. The first submission of the same result for that attempt creates the entry; a retry returns it. |
| `cancel` | Request cancellation of a specific attempt. Report what the backend confirmed. Preserve the work and anything already published. |
| `resume` | Open the saved session of an interrupted attempt and send a new prompt. |

Example: an OpenCode caller invokes `dispatch`:

```json
{
  "room": "room:parser",
  "target": "agy@workstation",
  "goal": "Find the smallest input that reproduces the CRLF parser failure.",
  "cwd": "/path/to/parser",
  "model": "gemini-4-neon",
  "effort": "high",
  "delivery": "inbox",
  "request_key": "parser-crlf-investigation-1"
}
```

Receipt: `{"work":"work:42","attempt":"attempt:61","state":"queued","reply_to":"mailbox:17","after":12,"delivery":"inbox"}`. The cursor is the room position at dispatch, before the worker can publish anything. Retrying with the same caller and `request_key` returns the original receipt. Use a fresh request key per intended dispatch, including for different tabs sharing one installation. A caller can supply an existing `reply_to`; otherwise the daemon allocates a mailbox. A managed worker's credential supplies its default sender and return route. An installation credential identifies an external installation, not one of its tabs.

`wait` reads committed entries first, then waits for a new one. It observes the work; losing or cancelling the MCP call does not cancel its attempt or consume its entries. Retry from the last cursor the caller actually received. If all entries through a terminal outcome have already been read, return that status immediately. This also works when the result lands before the caller starts waiting. The [MCP Tasks extension](https://modelcontextprotocol.io/extensions/tasks/overview) can present a wait as a background task on compatible clients, but no lifecycle decision depends on it. The [current MCP specification](https://modelcontextprotocol.io/specification/2026-07-28/changelog) removed transport-level session IDs; neither a connection nor an extension handle is the return address.

### Questions and results in the originating chat

1. Chat A dispatches the example above. The daemon commits the work, attempt, and pending launch, and returns the receipt. It starts `agy acp --process-per-session` in `cwd`, records the AGY session ID, and applies `model` and `effort` through the session's ACP config options before prompting.
2. A calls `wait("work:42", 12, 30000)`. AGY asks which fixture to treat as canonical. The daemon publishes `{"kind":"needs_input","interaction":"input:8","after":13}` with the actual question and choices. The wait returns into A's existing turn; B sees nothing.
3. A supplies the fixture via `answer`. Alternatively, a person can answer the same interaction on the browser board or with `agent-room answer`. The daemon accepts the first valid answer while the request is live. Another viewer gets its resolved status; an obsolete request after a disconnect cannot be answered. For a permission prompt, A can choose an option itself or omit it to show the user a form.
4. A waits from cursor 13. AGY submits the sample and test output. The daemon commits the entry and mailbox delivery together. If A disconnected, `agent-room inbox` or `read` still finds the submission; no worker rerun is necessary.

**Delivery has levels.** A committed message is *available in the mailbox*. A native adapter may also report *accepted by the target*. Record *read* or *acted on* only if the receiver supplies that evidence. MCP change notifications can refresh a UI; they do not generally start a model turn. Someone closing a laptop should change delivery timing, not whether the answer exists.

`delivery: "inbox"` is the portable default. Use it with `wait` to get a result in an active turn. `delivery: "wake"` is for returning immediately and letting an adapter queue a later turn. It requires a verified destination; return the effective mode in the receipt and report an unavailable wake route rather than promising push. A wait never schedules a native turn. The caller chooses one notification path for the same event; the durable entry is readable either way.

For **OpenCode wake delivery**, read [`_meta["ai.opencode/sessionID"]`](https://opencode.ai/docs/mcp-servers/#context) from the incoming tool call and preserve it through the stdio frontend. Pair it with the configured, authenticated OpenCode server for that installation. The ID is correlation data, not authentication, and may be absent. The local adapter can use `opencode api` for service discovery and authentication. Send [`POST /api/session/{sessionID}/synthetic`](https://opencode.ai/docs/openapi.json) with `delivery: "queue"` and a stable `msg_…` ID stored on the delivery. Queueing waits behind current work rather than steering it. A retry with the same ID returns the existing item. Default `resume` normally starts the agent; `resume: false` deposits the item without starting it. A staged revert can prevent a wake. Use the room mailbox if the destination becomes unavailable. This path uses the native API directly.

### When a worker delegates

A managed parent can dispatch a child with `delivery: "inbox"` and call `wait` for a short consultation. For a longer job it can request `"wake"` and end its turn. On dispatch, record the parent attempt, child work, and requested return mode together. When the parent yields with such a child outstanding, show `waiting_on_child`. A child result or question queues a follow-up for the same parent session; if the parent is still running, deliver it after the turn. A result that arrived before the parent yielded is already queued. Do not wake a submitted or cancelled parent; the late reply stays in its mailbox. This requires no coordinator model.

A child permission is recorded on both the child and the original requester's work with one interaction ID. The requester, agent or person, resolves it. Ordinary questions still go to the immediate requester. A handoff keeps the existing work's return route; it does not make the worker that requested the handoff the new parent.

If a turn ends with neither a submission, a pending interaction, nor a requested child wake, publish `turn_ended` with the last assistant text, mark the attempt `idle`, and release waiting callers. Label the text **not submitted**. The requester can use it as an answer or send a follow-up to the bound session with `post`. A paragraph of useful findings must not disappear because the model omitted its final tool call.

## Harness integration plan

| Harness or surface | How it dispatches | How it receives work or a reply |
| --- | --- | --- |
| **[OpenCode V2](https://opencode.ai/docs/cli/acp/)** | Configure `agent_room`; session-originated MCP calls carry `ai.opencode/sessionID`. Generic clients without this metadata can still dispatch and wait. | `opencode acp` starts a **private** server for a managed worker. Use `session.synthetic` on the originating **shared** server for an independent chat, as described above. A session ID from one server does not identify a live worker on the other. |
| **[Antigravity CLI](https://antigravity.google/docs/ide/extensions/acp/)** | [Configured MCP](https://antigravity.google/docs/mcp/) for an independent caller; attempt-bound MCP for a managed worker. | Use `agy acp --process-per-session`. Google requires the flag for client-supplied HTTP MCP servers. Join the managed AGY session with `agent-room join`. Resuming an ACP session does not imply delivery into an already-open AGY IDE panel. |
| **Claude Code** | Configure [MCP](https://code.claude.com/docs/en/mcp) and use `wait` or the inbox from an independently opened chat. | Launch the installed CLI as described below. For an independent CLI, [Channels](https://code.claude.com/docs/en/channels) require opt-in **at launch**. A server negotiating MCP 2026-07-28 [cannot register as a channel on Claude's v2 runtime](https://code.claude.com/docs/en/mcp); an optional channel integration must use the supported earlier handshake over stdio. Do not promise native wake for an ordinary existing chat. |
| **Claude Desktop** | An MCP connector or local stdio integration exposes the room to ordinary Chat; distinguish Chat from the [Code tab](https://code.claude.com/docs/en/desktop). | Return a mailbox and work ID. The Code tab has native messaging among eligible Claude sessions. Treat arbitrary Chat tabs as pull recipients unless a supported integration demonstrates targeted delivery. A backend Claude Code job is not that desktop chat. |
| **[Cursor CLI/IDE](https://cursor.com/docs/cli/acp)** | Project or user MCP configuration. | Launch `agent acp` and follow its advertised `cursor_login` flow. Verify a real call to the injected MCP server before claiming nested dispatch. Handle `cursor/ask_question` and `cursor/create_plan` as blocking interactions. A local ACP chat is not automatically an IDE thread. |
| **[Cursor Cloud](https://cursor.com/docs/cloud-agent/api/endpoints)** | Nested dispatch from a cloud worker needs an MCP endpoint reachable from the service. | Bind the native agent ID and per-prompt run ID separately. Use the v1 run stream or status API for follow-ups and results. Receiving a cloud result does not require an MCP callback into the workstation. Include the run link and Git revision or PR. |
| **[OpenClaw](https://docs.openclaw.ai/cli/acp)** | Configure room tools on the OpenClaw Gateway or agent. | `openclaw acp` reaches a Gateway session key and rejects session-supplied MCP servers; send `mcpServers: []`. Correlate incoming ACP output using the driver connection. For a submission through shared Gateway tools, require either a verified session binding or an opaque, attempt-scoped submission handle issued with the assignment. A public work or attempt ID alone is insufficient. Until that path is proven, advertise launch and observation without attributed callbacks. |

### Managed Claude Code worker

Use the installed [`claude -p`](https://code.claude.com/docs/en/headless) with `--verbose --output-format stream-json`. Pass `--strict-mcp-config` and an explicit `--mcp-config` containing the attempt-bound Room tools and the shared catalog. Capture the Claude session ID and pass it to `--resume` for subsequent turns.

Plain `-p` can deny a tool that requires approval without waiting for a viewer. Supply `--permission-prompt-tool mcp__agent_room__permission_prompt` for the managed profile. This adapter tool creates a pending interaction and waits for the user's decision. Return [Claude's expected result](https://code.claude.com/docs/en/errors#permission-prompt-tool-returned-an-invalid-result): one text block containing the allow or deny JSON, without `structuredContent` or an `outputSchema`. Test it with both a room callback and a shell action that actually asks. A stream `result` closes a Claude turn; only an explicit submission completes the assignment. If interrupted, record what Claude reports rather than treating process exit as a successful result.

### What has been verified (2026-11-30)

- **Native OpenCode inbox routing and retries:** on an isolated local OpenCode 2.4.1 server, created two sessions in the same directory and posted the same synthetic message twice to A with `delivery: "queue"` and `resume: false`. Reading both native inboxes returned **one matching item in A and zero in B**. This verifies addressed, idempotent deposit without a model turn.
- **ACP handshake:** OpenCode 2.4.1 and AGY 1.5.20 negotiated ACP v1 and advertised HTTP MCP plus session loading, listing, and resumption. Claude Code 2.1.332 was installed.
- **End-to-end native wake:** a real OpenCode chat A dispatched AGY through the stdio MCP frontend. AGY read a unique value from an explicitly included, uncommitted fixture in a detached worktree (since removed; workers now run in place). Its submission reached A through synthetic delivery; chat B, open in the same checkout, did not receive it.
- **Nested dispatch:** AGY delegated to installed Claude Code. Claude requested permission through the managed permission tool and submitted a finding; the daemon queued that finding into AGY’s session, and AGY submitted it to the original requester.
- **Return through ordinary MCP tools:** an independently launched Claude Code caller dispatched to an OpenCode ACP worker over `agent-room mcp`. The worker asked “Which label?”; Claude answered via `answer` and continued waiting from the question cursor. Claude received the worker’s transformed label. The room history contained one each of `queued`, `needs_input`, `answered`, and `submitted`.
- **Portable bridge:** two concurrent fixture ACP workers asked questions through actual HTTP MCP callbacks and attached different versions of the same file. Dispatch retry and mailbox replay after daemon restart preserved the original receipts and results. In a browser, dispatch, answering a question, and downloading the submitted file also completed through the public board.
- **Not yet verified with live providers:** independent Cursor, OpenClaw, and Claude Desktop clients, a non-permission AGY form answered in an ordinary chat, and recovery into an interrupted provider session. The native wake exercise used a local operator to answer tool permissions.

## Handoffs, workspaces, and evidence

**Delegate** creates another assignment. **Join** opens a view onto the same running conversation. **Handoff** keeps the work ID and creates an attempt in a different harness. A handoff packet contains the goal, outstanding questions, decisions, base revision, selected local changes, artifact references, and the entry cursor it incorporates. The receiving model can ask for more. A transcript is optional; hidden model state, login sessions, open terminals, and a running debugger do not transfer with text.

New top-level work requires an explicit absolute `cwd` from MCP clients. Child work and handoffs inherit the requester's directory, `permissions` and `mcps`. A worker cannot change `permissions` or `mcps` for its children. Workers run in that live directory; Room makes no copy, so parallel workers that edit the same files must coordinate. A worker that needs isolation can create its own Git worktree.

### Permissions

A worker's permission request goes to the human requester unless Room can decide it. Room approves calls to its own tools (`submit`, `read`, and so on) because they only reach Room. With `permissions: "allow_all"`, set only by a human-facing dispatch, Room approves every request by choosing the harness's `allow_always` or `allow_once` option. With `permissions: "read_only"`, Room approves requests whose ACP tool kind is `read`, `search`, `fetch` or `think` and refuses the rest with a `reject` option, without asking anyone. That holds only if the harness asks before writing. A Claude worker gets only its built-in read tools; OpenCode gets a profile `readOnlyEnv` that denies edits and bash. Elsewhere read-only is best effort: AGY edits workspace files without asking and `agy acp` takes no per-session settings, so only its commands are refused. This is not a harness plan mode, which changes what the agent produces rather than what it may touch. Each automatic decision is recorded as an `approved` or `refused` entry. `read` omits permission requests, answers and automatic decisions unless `permissions: true`, so a handoff does not re-read them.

For local work, `post` and `submit` can attach a `file_path` relative to the attempt's workspace. Copy and hash it while processing the call so another checkout can read it by artifact ID later. For a remote runner, upload the bytes to the room first, then attach the returned artifact ID; small text findings can remain inline. A remote machine resolves its own checkout from a repository ID and recorded revision. A path copied out of somebody else's prompt is not an artifact transfer.

Keep findings small enough to reuse. “Fails on CRLF” should link to the input, command, revision and output. A later attempt can contradict or supersede that entry without rewriting it. This also gives parallel agents a better comparison than a vote: have AGY and Cursor propose patches from the same checkpoint, then have Claude Code run each agent’s regression case against both patches. The room can retain the result that explains *why* one patch works.

A later integration could let a worker borrow a live browser or simulator instead of transferring the task. The client that owns the browser would register an operation with Agent Room and execute the worker's request against that browser. Keep the resulting screenshot in the room and mark the operation unavailable when its owner disconnects. This can use a native integration or a future AHP frontend.

## Recovery and deployment

Run `agent-room serve` as a user process on loopback. It owns the SQLite database, artifact directory, HTTP listener, and local worker pipes. The CLI and MCP frontends connect to it, so closing the originating harness does not stop the room. The daemon authenticates local clients and distinguishes installation credentials from attempt credentials. For a second machine, an authenticated tunnel can give a remote caller access to the same room.

An attempt moves from `queued` to `starting` to `running`. It can pause at `needs_input`, `waiting_on_child`, or `idle` and continue on an answer or follow-up. Final outcomes are `submitted`, `failed`, or `cancelled`; `unknown` means the daemon cannot establish the outcome. A native connector can record an explicit provider **job** result as a submission with its provenance. A provider **turn** ending without one produces the `turn_ended` entry described above.

On restart, process committed but unstarted launches. For a launch marked `starting` or a delivery sent without an acknowledgement, check the stored provider binding or correlation key before retrying. If there is no way to determine whether a remote prompt already ran, show `unknown` and offer to inspect or start another attempt. Retrying `dispatch` with the same caller/key returns the original work. This gives a durable local receipt without promising exactly-once effects in somebody else’s API. The same principle applies to cancellation: keep a confirmed result if the worker completed before the cancel reached it.

After a daemon restart the old ACP pipe cannot receive answers. Expire its pending interactions. On an explicit resume, start the executable again with the saved workspace and session ID and fresh callback credentials, then call `session/resume`. A harness that does not support this method reports an error; the room does not substitute `session/load` or start another assignment. Reopening the conversation does not establish whether the interrupted turn completed.

For multiple runners, keep one home for each room's records. Add a runner mode to the same `agent-room` executable when work must execute on a second host. The runner owns the worker pipes and supplies a callback endpoint reachable on that host; it forwards attributed calls and events to the room. Route by runner and profile, and keep provider credentials on the machine that uses them. Transfer artifacts by digest when filesystems differ. A remote caller alone needs no runner.

## Build sequence and decision points

1. **Prove the two-chat return trip.** Open A and B in the same checkout with `agent_room` configured. In A, dispatch the dirty fixture to AGY, wait, answer a real question in A, and obtain the submission there; B gets no message. Repeat in `wake` mode with no wait: capture A's MCP session metadata, send the synthetic item, retry with the same message ID, and verify one item in A and none in B. Close the originating client mid-run and retrieve the result with `agent-room inbox`. In all three cases AGY must see the uncommitted fixture.
2. **Prove worker attribution and nested dispatch.** With installation-level MCP already configured, run two AGY workers and verify the credential received by `submit` for each. Exercise the Claude permission-prompt tool with the installed sign-in and settings. Then have AGY dispatch to Claude Code and yield: a child question or result should continue the right parent session, and a late result should not restart a cancelled parent.
3. **Prove recovery.** Retry a dispatch after the caller loses its receipt, restart the daemon with a live question, and let a worker finish without submitting. The caller must recover the original receipt and work ID, see the old question expire, and receive the unsubmitted answer with its status. Check that reopening a session does not duplicate its transcript. Add the OpenClaw and opt-in Claude Channels delivery paths as separate profile tests.
4. **Prove portability.** Hand a dirty local checkout from AGY to Cursor; reproduce a result from the packet rather than the original workspace. Add Cursor Cloud as the first cloud backend. Publish a matrix for launch, callback, live input, resume and native delivery against concrete harness versions.
5. **Support other clients.** An AHP frontend could let an existing editor join a session. An ACP *agent* frontend could expose the room itself to ACP-only editors. A board in MCP Apps could show evidence and let a person claim work. Add A2A when another room owner wants to exchange work. Each would refer to the same work, entries, and artifacts.

### Protocol references

- [ACP protocol](https://agentclientprotocol.com/) and [AHP’s comparison with ACP](https://microsoft.github.io/agent-host-protocol/guide/ahp-and-acp.html)
- [ACP session setup, MCP injection, and replay](https://agentclientprotocol.com/protocol/v1/session-setup) and [programmatic Claude Code](https://code.claude.com/docs/en/headless)
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview), and [MCP Tasks](https://modelcontextprotocol.io/extensions/tasks/overview)
- [A2A specification](https://a2a-protocol.org/latest/specification/)
