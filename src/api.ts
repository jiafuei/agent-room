import { z } from "zod";

// This contract is shared by the CLI, the two MCP transports and the daemon.
const id = z.string().min(1);
const room = id.optional().describe("Room ID. Reuse the returned ID when your client has no chat identity.");
const attachments = z.array(z.string()).default([]).describe("Files relative to the worker workspace to attach by value.");
export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const inputs = {
  targets: z.object({
    all: z.boolean().optional().describe("List all configured targets with installation status and capability summaries."),
    details: z.boolean().optional().describe("Return capability summaries (driver, MCP support, strict vs commands-only read-only, default model/effort) for installed targets in one call without spawning probes."),
    target: id.optional().describe("Target profile to inspect."),
    model: id.optional().describe("Inspect effort choices for this model ID instead of the default model. Requires target."),
    query: id.optional().describe("Case-insensitive substring of a model ID. Requires target."),
    full: z.boolean().optional().describe("Return the complete model list instead of a summary."),
    refresh: z.boolean().optional().describe("Bypass cached target model/effort discovery."),
  }),
  context: z.object({ room }),
  mcp_list: z.object({ server: id.optional(), room }),
  mcp_share: z.object({ file: id.describe("Absolute path to a workstation MCP configuration file.") }),
  mcp_call: z.object({ room, server: id, name: id, arguments: z.record(z.string(), z.unknown()).optional() }),
  mcp_read: z.object({ room, server: id, uri: id }),
  mcp_prompt: z.object({ room, server: id, name: id, arguments: z.record(z.string(), z.string()).optional() }),
  dispatch: z.object({
    target: id, goal: id,
    cwd: id.optional().describe("Absolute project directory. Required for the first dispatch; workers and handoffs reuse the requester's."),
    worktree: z.boolean().optional().describe("Run this work in an isolated Git worktree seeded with HEAD and uncommitted/untracked files from cwd. Inherited by handoffs on the same work."),
    model: id.optional().describe("Harness model ID. Defaults to the target profile's model, then the harness default. targets with a target lists valid values."),
    effort: id.optional().describe("Harness reasoning effort, for example low, medium or high. Effort choices can vary by model; use targets with target and model to check valid values."),
    permissions: z.enum(["ask", "read_only", "allow_all"]).optional().describe("ask sends permission requests to the requester; read_only refuses edits and commands; allow_all approves everything. Inherited from the requester."),
    mcps: z.array(id).optional().describe("Shared MCP servers to connect to the worker. Inherited from the requester."),
    room, work: id.optional(), parent: id.optional(),
    reply_to: id.optional(), delivery: z.enum(["inbox", "wake"]).optional(),
    request_key: id.optional().describe("Reuse this key when retrying the same dispatch."),
    timeout_ms: z.number().int().nonnegative().max(2147483647).default(30000)
      .describe("Wait this long for the first question or result, as wait does. 0 returns the receipt at once. Wake delivery never waits."),
  }),
  read: z.object({
    address: id.optional(),
    after: z.number().int().nonnegative().default(0),
    permissions: z.boolean().default(false).describe("Include permission requests and approvals."),
    offset: z.number().int().nonnegative().default(0).describe("Byte offset when reading an artifact's inline text content."),
    max_bytes: z.number().int().min(1).max(1048576).default(65536).describe("Max inline bytes to read from an artifact."),
  }),
  wait: z.object({
    work: id.optional().describe("Single work ID to wait on."),
    after: z.number().int().nonnegative().default(0),
    works: z.array(z.object({ work: id, after: z.number().int().nonnegative().default(0) })).min(1).optional()
      .describe("Multiple works to wait on concurrently; returns when any produces a notice or all settle."),
    timeout_ms: z.number().int().nonnegative().max(2147483647).default(30000),
  }),
  post: z.object({
    to: id.describe("Target attempt ID, work ID (routes to its latest attempt), room ID, or mailbox ID."),
    text: id,
    files: attachments,
    timeout_ms: z.number().int().nonnegative().max(2147483647).default(0)
      .describe("When posting a follow-up turn to an attempt or work, optionally wait this long (ms) for the worker's next question or result (e.g. 30000). 0 returns immediately."),
  }),
  submit: z.object({
    text: id, files: attachments,
    attempt: id.optional().describe("Owner/board only: promote an idle unsubmitted attempt to submitted."),
  }),
  ask: z.object({ question: id, choices: z.array(z.string()).optional() }),
  answer: z.object({
    interaction: id,
    answer: z.unknown().optional().describe("Form values or a short answer. For a permission, pass {option: <optionId>}, or omit it to show the user a form."),
    timeout_ms: z.number().int().nonnegative().max(2147483647).default(0)
      .describe("Optionally wait this long (ms) after answering for the worker's next question or result (e.g. 30000). 0 returns immediately."),
  }),
  cancel: z.object({ attempt: id }),
  resume: z.object({
    attempt: id,
    text: id.describe("The next prompt to send to the saved harness session."),
    timeout_ms: z.number().int().nonnegative().max(2147483647).default(0)
      .describe("Optionally wait this long (ms) after resuming for the worker's next question or result (e.g. 30000). 0 returns immediately."),
  }),
  archive: z.object({
    work: id,
    archived: z.boolean().default(true),
    cleanup_worktree: z.boolean().optional().describe("Remove the isolated Git worktree directory when archiving finished work."),
  }),
};
export type Operation = keyof typeof inputs;
export type Input<K extends Operation> = z.infer<(typeof inputs)[K]>;
export const descriptions: Record<Operation, string> = {
  targets: "List installed target names. Set details for capability summaries in one call without probing, or all to include missing targets. Name a target for launch details, capabilities, defaults and effort values; pass model to inspect effort values for a specific model, or query to find model IDs.",
  context: "Get this chat's room ID, or pass a room ID to join it. Clients without a chat identity must pass the returned room on subsequent calls.",
  mcp_list: "List shared MCP servers, or give a server name to discover its tools, prompts, resources and URI templates.",
  mcp_share: "Publish all servers from another local MCP configuration to every connected agent. Use from the originating chat.",
  mcp_call: "Call a tool on this room's MCP connection. Agents in the same room share its live state.",
  mcp_read: "Read a resource from a shared MCP server by URI.",
  mcp_prompt: "Get a prompt from a shared MCP server by name.",
  dispatch: "Delegate work to another harness (prefer this over invoking its CLI directly) and wait for its first question or result. Set worktree to isolate file edits in a Git worktree. If the worker is still busy at the timeout, continue with wait from the returned cursor. A worker can delegate again. Specify an absolute cwd when calling from outside a managed worker.",
  read: "Read work, attempt, mailbox, room or artifact by address (returns inline UTF-8 text or MCP image blocks for artifacts, and live progress for work/attempt). Without an address, list recent work.",
  wait: "Wait for a question, result, failure or unsubmitted answer (returns live worker progress on timeout). Continue from the returned cursor. A timeout does not stop the worker.",
  post: "Post to a room or mailbox, or send a follow-up turn to a managed attempt or work (routing to its latest attempt), including one that already submitted. Set timeout_ms to wait for the next reply in one call.",
  submit: "Finish your assigned attempt. Publish the answer and optional files to the requester's mailbox.",
  ask: "Ask the requester a question from a managed worker. Wait for its answer. For long questions use the native harness question tool where available.",
  answer: "Answer an outstanding worker question or permission request. Pass a form's field values as an object, or {option: <optionId>} for a permission. Set timeout_ms to wait for the next reply in one call.",
  cancel: "Stop a managed attempt and preserve its published work.",
  resume: "Reconnect an interrupted worker to its saved harness conversation and send a new prompt. Does not retry the old prompt. Set timeout_ms to wait for the next reply in one call.",
  archive: "Archive or unarchive a work tree on the board, optionally cleaning up its isolated Git worktree.",
};

export type State = "queued" | "running" | "needs_input" | "waiting_on_child" | "idle" | "submitted" | "failed" | "cancelled" | "unknown";
export const finished = (state: State) => ["submitted", "failed", "cancelled", "unknown"].includes(state);
export interface Receipt {
  work: string; attempt: string; room: string; reply_to: string; after: number;
  state: "queued"; delivery: "inbox" | "wake"; request_key: string;
  worktree?: { cwd: string; source_cwd: string };
}
export interface Artifact {
  id: string; filename: string; digest: string; size: number;
}
export interface Attempt {
  id: string; work: string; room: string; target: string; goal: string; cwd: string;
  source_cwd: string | null;
  parent: string | null; mailbox: string; delivery: "wake" | "inbox"; session: string | null;
  opencode: string | null; state: State; model: string | null; effort: string | null;
  permissions: "ask" | "read_only" | "allow_all"; mcps: string[]; resumable: boolean;
}
export interface AttemptProgress {
  attempt: string; target: string; model: string | null; effort: string | null; state: State;
  elapsed_ms: number | null; idle_ms: number | null; tool_calls: number;
  last_tool?: { name?: string; title?: string; status?: string };
  plan?: { completed: number; total: number; current?: string };
  last_output?: string;
}
export interface Caller {
  attempt?: Attempt;
  openCodeSession?: string;
  conversation?: string;
  room?: string;
  cwd?: string;
  isBoard?: boolean;
}
export interface Entry {
  cursor: number; work: string; attempt: string; room: string; recipient: string;
  kind: string; text: string; data: Record<string, unknown> & { artifacts?: Artifact[] }; time: string;
}
export type JsonAnswer = Record<string, unknown>;
export interface WorkerHost {
  attempt: Attempt;
  mcpUrl: string;
  token: string;
  bindSession(id: string): void;
  // Records the model and effort the harness session actually uses.
  settings(model: string | null, effort: string | null): void;
  disconnected(): void;
  trace(kind: string, data: unknown): void;
  ask(kind: string, question: string, schema: Record<string, unknown>, signal: AbortSignal): Promise<JsonAnswer>;
}
export interface Worker {
  canDetach: boolean;
  keepWarm?: boolean;
  turn(text: string): Promise<{ text: string; stopReason: string }>;
  close?(): Promise<void>;
}
