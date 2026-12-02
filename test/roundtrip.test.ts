import { test, onTestFinished } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, mkdir, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import type { Entry, Operation, Receipt } from "../src/api.ts";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";

const cli = join(import.meta.dir, "../src/cli.ts");
async function startRoom() {
  const root = await mkdtemp(join(tmpdir(), "agent-room-roundtrip-"));
  const home = join(root, "room"), cwd = join(root, "repo");
  await mkdir(home); await mkdir(cwd);
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, ".config"),
    AGENT_ROOM_HOME: home, AGENT_ROOM_PORT: String(port) };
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
