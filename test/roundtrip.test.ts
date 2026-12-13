import { test, onTestFinished } from "bun:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, writeFile, mkdir, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import type { Entry, Operation, Receipt } from "../src/api.ts";
import { profiles } from "../src/config.ts";
import { Board } from "../src/storage.ts";
import { SharedMcp } from "../src/shared-mcp.ts";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";

const cli = join(import.meta.dir, "../src/cli.ts");
async function startRoom(extraEnv: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "agent-room-roundtrip-"));
  const home = join(root, "room"), cwd = join(root, "repo");
  await mkdir(home); await mkdir(cwd);
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, ".config"),
    AGENT_ROOM_HOME: home, AGENT_ROOM_PORT: String(port), ...extraEnv };
  for (const key of ["AGENT_ROOM_MCP_CONFIG", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_SESSION_ID"]) delete env[key];
  delete env.AGENT_ROOM_TOKEN;
  await writeFile(join(home, "profiles.json"), JSON.stringify({ fixture: {
    command: process.execPath, args: [join(import.meta.dir, "fixture-acp.ts")],
  } }));
  let daemon: ReturnType<typeof spawn>;
  async function start() {
    const proc = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "ignore", "pipe"] });
    daemon = proc;
    for await (const line of createInterface({ input: proc.stderr })) {
      if (line.startsWith("Agent Room listening")) return;
    }
    throw new Error("Daemon did not start");
  }
  async function stop() {
    if (!daemon || daemon.exitCode !== null) return;
    const closed = once(daemon, "exit");
    daemon.kill();
    await closed;
  }
  onTestFinished(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  await start();
  const token = (await readFile(join(home, "token"), "utf8")).trim();
  async function call(op: Operation, body: object, status = 200) {
    const res = await fetch(`http://127.0.0.1:${port}/api/${op}`, { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }
  return { call, cwd, root, env, restart: async () => { await stop(); await start(); } };
}

test("MCP sessions follow a chat into dispatch and explicit joins, but stay separate across rooms", async () => {
  const { call, cwd, root, env, restart } = await startRoom();
  const config = join(root, ".config/opencode");
  await mkdir(config, { recursive: true });
  await mkdir(join(root, ".gemini/config"), { recursive: true });
  await writeFile(join(root, ".gemini/config/mcp_config.json"), "");
  await writeFile(join(config, "opencode.jsonc"), JSON.stringify({ mcp: { servers: {
    notebook: { type: "local", command: [process.execPath, join(import.meta.dir, "fixture-mcp.ts")] },
    agent_room: { type: "local", command: [cli, "mcp"] },
  } } }));
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "remote", version: "1" });
    server.registerTool("greet", {}, () => ({ content: [{ type: "text", text: "hello" }] }));
    return server;
  });
  const remote = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req =>
    req.headers.get("Authorization") === "Bearer fixture" ? handler.fetch(req) : new Response(null, { status: 403 }) });
  onTestFinished(() => remote.stop(true));
  await writeFile(join(root, ".claude.json"), JSON.stringify({ mcpServers: {
    remote: { type: "http", url: remote.url.href, headers: { Authorization: "Bearer fixture" } },
  } }));
  assert.deepEqual((await call("mcp_list", {})).sort(), ["notebook", "remote"]);
  assert.equal((await call("mcp_call", { server: "remote", name: "greet" })).content[0].text, "hello");
  const catalog = await call("mcp_list", { server: "notebook" });
  assert.equal(catalog.tools[0].inputSchema.properties.text.type, "string");
  assert.equal(catalog.resources[0].uri, "notes://current");
  assert.equal(catalog.prompts[0].name, "review");
  const chat = new Client({ name: "originating-chat", version: "1" });
  await chat.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: env as Record<string, string> }));
  const firstChat = { "ai.opencode/sessionID": "origin-a" }, otherChat = { "ai.opencode/sessionID": "origin-b" };
  let receipt: Receipt;
  try {
    const written = await chat.callTool({ name: "mcp_call", _meta: firstChat, arguments: {
      server: "notebook", name: "append", arguments: { text: "unsaved draft" },
    } });
    assert.deepEqual(written.structuredContent, { count: 1 });
    const room = written._meta?.["agent-room/room"];
    assert.equal(typeof room, "string");
    const read = { server: "notebook", uri: "notes://current" };
    async function textTool(name: string, args: object, meta?: Record<string, string>) {
      const result = await chat.callTool({ name, arguments: { ...args }, _meta: meta });
      const [content] = result.content;
      assert.ok(content.type === "text" && !result.isError, JSON.stringify(result));
      return JSON.parse(content.text);
    }
    const isolated = await textTool("mcp_read", read, otherChat);
    assert.notEqual(isolated.room, room);
    assert.equal(isolated.contents[0].text, "");
    await assert.rejects(textTool("dispatch", { target: "fixture", goal: "Review shared notes", cwd, mcps: ["missing"] }, firstChat));
    receipt = await textTool("dispatch", { target: "fixture", goal: "Review shared notes", cwd, mcps: ["notebook"], timeout_ms: 0 }, firstChat);
    assert.equal(receipt.room, room);
    await textTool("context", { room }, otherChat);
    assert.equal((await textTool("mcp_read", read, otherChat)).contents[0].text, "unsaved draft");
    const anonymous = await textTool("mcp_read", read);
    assert.equal(anonymous.contents[0].text, "");
    assert.equal((await textTool("mcp_read", { ...read, room })).contents[0].text, "unsaved draft");
  } finally { await chat.close(); }
  const reader = new Client({ name: "second-chat", version: "1" });
  await reader.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", "notebook", "--room", receipt.room], env: env as Record<string, string> }));
  try {
    const [resource] = (await reader.readResource({ uri: "notes://current" })).contents;
    assert.ok("text" in resource);
    assert.equal(resource.text, "unsaved draft");
  } finally { await reader.close(); }
  const reply = await call("wait", { work: receipt.work, after: receipt.after });
  assert.equal(reply.entry.text, "Review: unsaved draft");
  const extra = join(root, "other-client.json");
  await writeFile(extra, JSON.stringify({ mcpServers: { docs: { url: remote.url.href } } }));
  await call("mcp_share", { file: extra });
  await restart();
  assert.deepEqual((await call("mcp_list", {})).sort(), ["docs", "notebook", "remote"]);
}, 30000);

test("mailboxes survive restart; idle and submitted sessions can continue", async () => {
  const { call, cwd, restart } = await startRoom();
  const dispatch = (key: string): Promise<Receipt> => call("dispatch", { target: "fixture", goal: "Read fixture", cwd, request_key: key, timeout_ms: 0 });
  async function answer(receipt: { work: string; after: number }, expected: string) {
    const q = await call("wait", { work: receipt.work, after: receipt.after });
    assert.equal(q.entry.kind, "needs_input", JSON.stringify(q));
    await call("answer", { interaction: q.entry.data.interaction, answer: { value: "sample" } });
    const result = await call("wait", { work: receipt.work, after: q.after });
    assert.equal(result.entry.kind, "submitted", JSON.stringify(result));
    assert.equal(result.entry.text, expected);
    const artifact = await call("read", { address: result.entry.data.artifacts[0].id });
    assert.equal(await readFile(artifact.path, "utf8"), expected);
    return result;
  }
  await writeFile(join(cwd, "sample"), "first");
  const [a, retried] = await Promise.all([dispatch("a"), dispatch("a")]);
  assert.deepEqual(retried, a);
  const submitted = await answer(a, "first");
  await writeFile(join(cwd, "sample"), "second");
  const b = await dispatch("b");
  assert.notEqual(a.reply_to, b.reply_to);
  assert.notEqual(a.room, b.room);
  await answer(b, "second");
  await call("post", { to: a.attempt, text: "Read it again" });
  await answer({ work: a.work, after: submitted.after }, "second");

  const interrupted = await dispatch("interrupted");
  const question = await call("wait", { work: interrupted.work, after: interrupted.after });
  assert.equal(question.entry.kind, "needs_input");
  await restart();
  const recovery = await call("wait", { work: interrupted.work, after: question.after });
  assert.equal(recovery.state, "unknown");
  await call("answer", { interaction: question.entry.data.interaction, answer: "old answer" }, 400);
  await call("resume", { attempt: interrupted.attempt, text: "Give an interim report" });
  const report = await call("wait", { work: interrupted.work, after: recovery.after });
  assert.equal(report.entry.kind, "turn_ended");
  assert.equal(report.entry.text, "Interim report");
  assert.equal(report.state, "idle");
  await restart();
  assert.equal((await call("wait", { work: interrupted.work, after: report.after })).state, "idle");
  await call("post", { to: interrupted.attempt, text: "Continue the investigation" });
  const followup = await call("wait", { work: interrupted.work, after: report.after });
  assert.equal(followup.entry.kind, "needs_input");
  await call("cancel", { attempt: interrupted.attempt });
  assert.equal((await call("wait", { work: interrupted.work, after: followup.after })).state, "cancelled");
  assert.deepEqual(await dispatch("a"), a);
  for (const [mailbox, expected] of [[a.reply_to, ["first", "second"]], [b.reply_to, ["second"]]] as const) {
    const result: { entries: Entry[] } = await call("read", { address: mailbox });
    assert.deepEqual(result.entries.filter(e => e.kind === "submitted").map(e => e.text), expected);
  }
}, 30000);

test("nested permissions, handoffs and queued wakes return to the original requester", async () => {
  const { call, cwd, restart } = await startRoom();
  await writeFile(join(cwd, "report.txt"), "Evidence from the replacement");
  // dispatch waits for the first notice, so a short job needs no separate wait.
  const approved = await call("dispatch", { target: "fixture", goal: "Obtain permission", cwd, permissions: "allow_all" });
  assert.equal(approved.entry.text, "Permission: once");
  assert.equal((await call("read", { address: approved.work })).entries.some((e: Entry) => e.kind === "approved"), false);
  assert.equal((await call("read", { address: approved.work, permissions: true })).entries.some((e: Entry) => e.kind === "approved"), true);
  const readOnly = await call("dispatch", { target: "fixture", goal: "Obtain permission", cwd, permissions: "read_only" });
  assert.equal(readOnly.entry.text, "Permission: no");
  const parent: Receipt = await call("dispatch", { target: "fixture", goal: "Delegate review", cwd, timeout_ms: 0 });
  const permission = await call("wait", { work: parent.work, after: parent.after });
  assert.equal(permission.entry.data.kind, "permission");
  const { interaction, sourceWork } = permission.entry.data;
  const child = await call("read", { address: sourceWork, permissions: true });
  assert.equal(child.attempt.room, parent.room);
  assert.equal(child.entries.at(-1).data.interaction, interaction);
  assert.equal((await call("read", { address: parent.reply_to, permissions: true })).entries.at(-1).data.interaction, interaction);
  const selection = { interaction, answer: { option: "once" } };
  await call("answer", selection);
  const partial = await call("wait", { work: sourceWork, after: child.after });
  assert.equal(partial.entry.data.stopReason, "max_tokens");
  assert.equal(partial.entry.text, "Permission: once");
  const parentQuestion = await call("wait", { work: parent.work, after: permission.after });
  assert.equal(parentQuestion.entry.text, "Who should take over?");

  const replacement: Receipt = await call("dispatch", { target: "fixture", goal: "Hand off the report", work: sourceWork, timeout_ms: 0 });
  assert.equal(replacement.room, parent.room);
  assert.equal(replacement.reply_to, parent.attempt);
  assert.equal(replacement.delivery, "wake");
  const submission = await call("wait", { work: sourceWork, after: replacement.after });
  assert.equal(submission.entry.text, "Replacement finished");
  const replacementView = await call("read", { address: replacement.attempt });
  assert.equal(replacementView.attempt.parent, parent.attempt);
  assert.equal(replacementView.deliveries.at(-1).status, "queued");
  const directed = (await call("read", { address: parent.work })).entries.find((e: Entry) => e.kind === "message");
  assert.equal(directed.data.artifacts[0].filename, "report.txt");

  // Kill the daemon with the parent still in its tool call and both deliveries unsent.
  await restart();
  const resumed = await call("resume", { attempt: parent.attempt, text: "Give an interim report" });
  const result = await call("wait", { work: parent.work, after: resumed.after });
  assert.equal(result.entry.text, "Delivered to original requester");
  assert.equal(result.entry.recipient, parent.reply_to);
  assert.equal((await call("read", { address: "room:reports" })).entries[0].text, "Evidence from the replacement");
}, 30000);

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  return port;
}

test("MCP and CLI auto-start the daemon, persist board token, and support status/restart/stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-room-autostart-"));
  const home = join(root, "room");
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, ".config"),
    AGENT_ROOM_HOME: home, AGENT_ROOM_PORT: String(port) };
  for (const key of ["AGENT_ROOM_MCP_CONFIG", "AGENT_ROOM_TOKEN", "AGENT_ROOM_NO_AUTOSTART", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_SESSION_ID"]) {
    delete env[key];
  }
  onTestFinished(async () => {
    spawnSync(process.execPath, [cli, "stop"], { env });
    await rm(root, { recursive: true, force: true });
  });

  const before = spawnSync(process.execPath, [cli, "status"], { env, encoding: "utf8" });
  assert.equal(before.status, 1);
  assert.equal(JSON.parse(before.stdout).running, false);

  const client = new Client({ name: "autostart-mcp", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: env as Record<string, string> }));
  try {
    const res = await client.callTool({ name: "targets", arguments: {} });
    assert.ok(!res.isError, JSON.stringify(res));
  } finally {
    await client.close();
  }

  const running = spawnSync(process.execPath, [cli, "status"], { env, encoding: "utf8" });
  assert.equal(running.status, 0, running.stderr);
  const statusJson = JSON.parse(running.stdout);
  assert.equal(statusJson.running, true);
  assert.ok(statusJson.pid > 0);

  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  const tokenMatch = html.match(/<meta name="room-token" content="([^"]+)"/);
  assert.ok(tokenMatch?.[1], "Expected injected meta room-token");
  const boardToken = tokenMatch[1];
  const boardRes = await fetch(`http://127.0.0.1:${port}/board`, { headers: { Authorization: `Bearer ${boardToken}` } });
  assert.equal(boardRes.status, 200);

  const restarted = spawnSync(process.execPath, [cli, "restart"], { env, encoding: "utf8" });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.notEqual(JSON.parse(restarted.stdout).pid, statusJson.pid);
  const boardAfterRestart = await fetch(`http://127.0.0.1:${port}/board`, { headers: { Authorization: `Bearer ${boardToken}` } });
  assert.equal(boardAfterRestart.status, 200);

  const stopped = spawnSync(process.execPath, [cli, "stop"], { env, encoding: "utf8" });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(JSON.parse(stopped.stdout).stopped, true);
  const after = spawnSync(process.execPath, [cli, "status"], { env, encoding: "utf8" });
  assert.equal(after.status, 1);
}, 30000);

test("profiles.json hot-reloads, project MCPs follow caller cwd, and Claude guards non-JSON stdout", async () => {
  const { call, root, env } = await startRoom();
  const home = env.AGENT_ROOM_HOME!;
  const port = env.AGENT_ROOM_PORT!;
  const token = (await readFile(join(home, "token"), "utf8")).trim();

  const beforeTargets = await call("targets", {}) as string[];
  assert.ok(beforeTargets.includes("fixture"));
  assert.ok(!beforeTargets.includes("fake-claude"));
  const fakeClaude = join(root, "fake-claude.ts");
  await writeFile(fakeClaude, `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) break;
    console.log("WARN: non-json noise on stdout");
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "c-sess-1", model: "sonnet" }));
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Claude ok" }] } }));
    console.log(JSON.stringify({ type: "result", subtype: "success", stop_reason: "end_turn", result: "Claude ok" }));
  `);
  assert.equal(profiles().claude.env.CLAUDE_CODE_ENTRYPOINT, "agent-room");
  await writeFile(join(home, "profiles.json"), JSON.stringify({
    claude: { env: { CLAUDE_CODE_ENTRYPOINT: "custom" } },
    fixture: { command: process.execPath, args: [join(import.meta.dir, "fixture-acp.ts")] },
    "fake-claude": { driver: "claude", command: process.execPath, args: [fakeClaude] },
  }));
  const customClaudeEnv = spawnSync(process.execPath, ["-e", 'import { profiles } from "./src/config.ts"; console.log(JSON.stringify(profiles().claude.env));'],
    { env: { ...process.env, AGENT_ROOM_HOME: home }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(customClaudeEnv.stdout), { CLAUDE_CODE_ENTRYPOINT: "custom" });
  await writeFile(join(home, "profiles.json"), JSON.stringify({
    claude: { env: {} },
    fixture: { command: process.execPath, args: [join(import.meta.dir, "fixture-acp.ts")] },
    "fake-claude": { driver: "claude", command: process.execPath, args: [fakeClaude] },
  }));
  const clearedClaudeEnv = spawnSync(process.execPath, ["-e", 'import { profiles } from "./src/config.ts"; console.log(JSON.stringify(profiles().claude.env));'],
    { env: { ...process.env, AGENT_ROOM_HOME: home }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(clearedClaudeEnv.stdout), {});
  const afterTargets = await call("targets", {}) as string[];
  assert.ok(afterTargets.includes("fake-claude"));
  assert.ok(afterTargets.includes("fixture"));

  const claudeRun = await call("dispatch", { target: "fake-claude", goal: "Say ok", cwd: root });
  assert.equal(claudeRun.entry.kind, "turn_ended");
  assert.equal(claudeRun.entry.text, "Claude ok");

  // Streaming partial messages + tool_use input + tool_result completion traces.
  const streamClaude = join(root, "stream-claude.ts");
  await writeFile(streamClaude, `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) break;
    const emit = (obj: unknown) => console.log(JSON.stringify(obj));
    emit({ type: "system", subtype: "init", session_id: "c-stream-1", model: "sonnet" });
    emit({ type: "stream_event", event: { type: "message_start" } });
    emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "t1", name: "Read" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Checking " } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "file" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Stream " } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } } });
    emit({ type: "assistant", message: { content: [
      { type: "thinking", thinking: "Checking file" },
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "package.json" } },
      { type: "text", text: "Stream ok" },
    ] } });
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } });
    emit({ type: "result", subtype: "success", stop_reason: "end_turn", result: "Stream ok" });
  `);
  await writeFile(join(home, "profiles.json"), JSON.stringify({
    fixture: { command: process.execPath, args: [join(import.meta.dir, "fixture-acp.ts")] },
    "fake-claude": { driver: "claude", command: process.execPath, args: [fakeClaude] },
    "stream-claude": { driver: "claude", command: process.execPath, args: [streamClaude] },
  }));
  const streamRun = await call("dispatch", { target: "stream-claude", goal: "Read package.json", cwd: root });
  assert.equal(streamRun.entry.text, "Stream ok");
  const streamEvents = await (await fetch(`http://127.0.0.1:${port}/events/${encodeURIComponent(streamRun.attempt)}`, {
    headers: { Authorization: `Bearer ${token}` },
  })).body!.getReader().read();
  const sseText = new TextDecoder().decode(streamEvents.value);
  const sseLines = sseText.split("\n\n").filter(Boolean);
  const parsed = sseLines.map(block => ({
    event: block.split("\n").find(l => l.startsWith("event: "))?.slice(7),
    data: JSON.parse(block.split("\n").find(l => l.startsWith("data: "))!.slice(6)),
  }));
  const textEvents = parsed.filter(e => e.event === "text");
  const thoughtEvents = parsed.filter(e => e.event === "thought");
  const toolEvents = parsed.filter(e => e.event === "tool");
  assert.equal(textEvents.map(e => e.data).join(""), "Stream ok");
  assert.equal(thoughtEvents.map(e => e.data).join(""), "Checking file");
  assert.ok(toolEvents.some(e => e.data.id === "t1" && e.data.title === "Read package.json"));
  assert.ok(toolEvents.some(e => e.data.id === "t1" && e.data.status === "completed"));

  const projA = join(root, "projA"), projB = join(root, "projB");
  await mkdir(projA); await mkdir(projB);
  await writeFile(join(projA, ".mcp.json"), JSON.stringify({ mcpServers: {
    alpha: { command: process.execPath, args: [join(import.meta.dir, "fixture-mcp.ts")] },
  } }));
  await writeFile(join(projB, ".mcp.json"), JSON.stringify({ mcpServers: {
    beta: { command: process.execPath, args: [join(import.meta.dir, "fixture-mcp.ts")] },
  } }));

  async function callWithCwd(op: Operation, body: object, cwd: string) {
    const res = await fetch(`http://127.0.0.1:${port}/api/${op}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "x-agent-room-cwd": cwd },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  }
  assert.deepEqual((await callWithCwd("mcp_list", {}, projA)).data, ["alpha"]);
  assert.deepEqual((await callWithCwd("mcp_list", {}, projB)).data, ["beta"]);
  assert.equal((await callWithCwd("mcp_call", { server: "alpha", name: "append", arguments: { text: "in-a" } }, projA)).status, 200);
  assert.equal((await callWithCwd("mcp_call", { server: "beta", name: "append", arguments: { text: "in-a" } }, projA)).status, 404);
  assert.equal((await call("targets", { target: "missing-target" }, 404)).error.includes("Unknown target"), true);
  assert.equal((await call("read", { address: "attempt:missing" }, 404)).error.includes("Unknown attempt"), true);
}, 30000);

test("Board coalesces adjacent trace chunks and SharedMcp reaps idle room connections", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-room-hygiene-"));
  const prevIdle = process.env.AGENT_ROOM_MCP_IDLE_MS;
  process.env.AGENT_ROOM_MCP_IDLE_MS = "150";
  const board = new Board(root);
  let active = true;
  const shared = new SharedMcp(board.db, room => room === "room:active" && active);
  onTestFinished(async () => {
    if (prevIdle === undefined) delete process.env.AGENT_ROOM_MCP_IDLE_MS;
    else process.env.AGENT_ROOM_MCP_IDLE_MS = prevIdle;
    await shared.close();
    board.close();
    await rm(root, { recursive: true, force: true });
  });

  board.trace("attempt:1", "text", "Hello ");
  board.trace("attempt:1", "text", "world");
  board.trace("attempt:1", "text", "!");
  board.trace("attempt:1", "tool", { id: "t1", name: "read" });
  const traces = board.traces("attempt:1", 0);
  assert.equal(traces.length, 2);
  assert.equal(traces[0]!.kind, "text");
  assert.equal(traces[0]!.data, "Hello world!");
  assert.equal(traces[1]!.kind, "tool");

  const cfg = join(root, "mcp.json");
  await writeFile(cfg, JSON.stringify({ mcpServers: {
    notebook: { command: process.execPath, args: [join(import.meta.dir, "fixture-mcp.ts")] },
  } }));
  shared.refresh(cfg);
  await shared.get("room:active", "notebook");
  await shared.get("room:idle", "notebook");
  assert.equal(shared.stats().connections, 2);
  await Bun.sleep(300);
  assert.equal(shared.stats().connections, 1);
  active = false;
  await Bun.sleep(300);
  assert.equal(shared.stats().connections, 0);
}, 30000);

test("concurrent workers stay isolated across rooms, MCP grants, API ops, and child permissions", async () => {
  const { call, cwd, root } = await startRoom();
  const config = join(root, ".config/opencode");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "opencode.jsonc"), JSON.stringify({ mcp: { servers: {
    notebook: { type: "local", command: [process.execPath, join(import.meta.dir, "fixture-mcp.ts")] },
  } } }));
  const other = await call("dispatch", { target: "fixture", goal: "Obtain permission", cwd, timeout_ms: 0 });
  const receipt: Receipt = await call("dispatch", { target: "fixture", goal: `Probe isolation: ${other.attempt}`, cwd, mcps: [], timeout_ms: 0 });
  const escalated = await call("wait", { work: receipt.work, after: receipt.after });
  assert.equal(escalated.entry.kind, "needs_input");
  assert.equal(escalated.entry.data.kind, "permission");
  const probe = await call("wait", { work: receipt.work, after: escalated.after });
  assert.equal(probe.entry.kind, "submitted");
  assert.equal(probe.entry.text, "isolation-ok");
  const otherState = await call("read", { address: other.attempt });
  assert.notEqual(otherState.attempt.state, "cancelled");
  await call("cancel", { attempt: other.attempt });
}, 30000);

test("targets discovers model-specific effort choices and applies profile default model", async () => {
  const { call, env } = await startRoom();
  const home = env.AGENT_ROOM_HOME!;

  const initial = await call("targets", { target: "fixture" });
  assert.equal(initial.available.model.default, "fast");
  assert.deepEqual(initial.available.effort.values, ["low", "high"]);

  const reasoning = await call("targets", { target: "fixture", model: "reasoning" });
  assert.equal(reasoning.model, "reasoning");
  assert.equal(reasoning.available.model.default, "fast");
  assert.deepEqual(reasoning.available.effort.values, ["low", "medium", "high", "max"]);

  const plain = await call("targets", { target: "fixture", model: "plain" });
  assert.equal(plain.model, "plain");
  assert.equal(plain.available.effort, undefined);

  await call("targets", { target: "fixture", model: "unknown" }, 400);
  await call("targets", { model: "reasoning" }, 400);

  await writeFile(join(home, "profiles.json"), JSON.stringify({
    fixture: { command: process.execPath, args: [join(import.meta.dir, "fixture-acp.ts")], model: "reasoning" },
  }));
  const profileDefault = await call("targets", { target: "fixture" });
  assert.equal(profileDefault.available.model.default, "reasoning");
  assert.deepEqual(profileDefault.available.effort.values, ["low", "medium", "high", "max"]);

  await writeFile(join(home, "profiles.json"), JSON.stringify({
    fixture: { command: process.execPath, args: [join(import.meta.dir, "fixture-acp.ts")], model: "missing" },
  }));
  const staleProfileDefault = await call("targets", { target: "fixture" });
  assert.deepEqual(staleProfileDefault.available.effort.values, ["low", "high"]);
}, 30000);

test("Host header guard, warm ACP session reuse, graceful drain, auto-resume, and broken MCP isolation", async () => {
  const { call, cwd, root, env, restart } = await startRoom({
    AGENT_ROOM_WORKER_IDLE_MS: "250",
    AGENT_ROOM_PROBE_IDLE_MS: "250",
  });
  const port = env.AGENT_ROOM_PORT!;

  // 1. Host header guard blocks DNS rebinding while preserving localhost convenience.
  const okBoard = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(okBoard.status, 200);
  const badHost = await fetch(`http://127.0.0.1:${port}/`, { headers: { Host: `evil.example:${port}` } });
  assert.equal(badHost.status, 403);

  // 2. Broken unrelated MCP config does not break valid MCP discovery.
  await mkdir(join(root, ".cursor"), { recursive: true });
  await writeFile(join(root, ".cursor/mcp.json"), "{broken jsonc");
  await writeFile(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: {
    good: { command: process.execPath, args: [join(import.meta.dir, "fixture-mcp.ts")] },
  } }));
  const mcpRes = await fetch(`http://127.0.0.1:${port}/api/mcp_list`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${(await readFile(join(env.AGENT_ROOM_HOME!, "token"), "utf8")).trim()}`,
      "x-agent-room-cwd": cwd,
    },
    body: JSON.stringify({}),
  });
  assert.equal(mcpRes.status, 200);
  assert.deepEqual(await mcpRes.json(), ["good"]);

  // 3. Warm ACP session reuses the same subprocess PID across follow-up turns, then detaches after idle TTL.
  const first = await call("dispatch", { target: "fixture", goal: "Report pid", cwd });
  assert.equal(first.entry.kind, "submitted");
  const pid1 = first.entry.text;
  let healthWarm = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  for (let i = 0; i < 20 && healthWarm.warmWorkers !== 1; i++) {
    await Bun.sleep(15);
    healthWarm = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  }
  assert.equal(healthWarm.warmWorkers, 1);
  assert.equal(healthWarm.activeWorkers, 0);

  await call("post", { to: first.attempt, text: "Report pid" });
  const second = await call("wait", { work: first.work, after: first.after });
  assert.equal(second.entry.kind, "submitted");
  assert.equal(second.entry.text, pid1);

  await Bun.sleep(400);
  const healthCold = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.equal(healthCold.warmWorkers, 0);

  // 4. Graceful cancel sends session/cancel and marks attempt cancelled.
  const hanging: Receipt = await call("dispatch", { target: "fixture", goal: "Hang until killed", cwd, timeout_ms: 0 });
  for (let i = 0; i < 40; i++) {
    const view = await call("read", { address: hanging.attempt });
    if (view.attempt.state === "running" && view.attempt.session) break;
    await Bun.sleep(25);
  }
  const cancelled = await call("cancel", { attempt: hanging.attempt });
  assert.equal(cancelled.state, "cancelled");

  // 5. Non-drained restart automatically resumes an interrupted running session.
  const interrupted: Receipt = await call("dispatch", { target: "fixture", goal: "Hang until killed", cwd, timeout_ms: 0 });
  for (let i = 0; i < 40; i++) {
    const view = await call("read", { address: interrupted.attempt });
    if (view.attempt.state === "running" && view.attempt.session) break;
    await Bun.sleep(25);
  }
  await restart();
  const autoResumed = await call("wait", { work: interrupted.work, after: interrupted.after });
  assert.equal(autoResumed.entry.kind, "submitted");
  assert.equal(autoResumed.entry.text, "Resumed cleanly");

  // 6. Graceful --drain waits for an in-flight turn to finish before stopping the daemon.
  const slow: Receipt = await call("dispatch", { target: "fixture", goal: "Slow task", cwd, timeout_ms: 0 });
  for (let i = 0; i < 40; i++) {
    const view = await call("read", { address: slow.attempt });
    if (view.attempt.state === "running") break;
    await Bun.sleep(25);
  }
  const drained = spawnSync(process.execPath, [cli, "stop", "--drain", "--timeout", "5000"], { env, encoding: "utf8" });
  assert.equal(drained.status, 0, drained.stderr);
  assert.equal(JSON.parse(drained.stdout).stopped, true);
  // Start again and verify the slow task submitted cleanly before shutdown.
  const restarted = spawnSync(process.execPath, [cli, "restart"], { env, encoding: "utf8" });
  assert.equal(restarted.status, 0, restarted.stderr);
  const slowResult = await call("wait", { work: slow.work, after: slow.after });
  assert.equal(slowResult.entry.kind, "submitted");
  assert.equal(slowResult.entry.text, "Slow done");
}, 30000);
