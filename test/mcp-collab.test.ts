import { test, onTestFinished } from "bun:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile, mkdir, rm, readFile, realpath, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Database } from "bun:sqlite";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { AttemptProgress, Entry, Operation, Receipt } from "../src/api.ts";
import { Board } from "../src/storage.ts";

const execFileAsync = promisify(execFile);
const cli = join(import.meta.dir, "../src/cli.ts");

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  return port;
}

async function startCollabRoom(customProfiles: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "agent-room-collab-"));
  const home = join(root, "room"), cwd = join(root, "repo");
  await mkdir(home);
  await mkdir(cwd);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, ".config"),
    AGENT_ROOM_HOME: home,
    AGENT_ROOM_PORT: String(port),
  };
  for (const key of [
    "AGENT_ROOM_MCP_CONFIG",
    "AGENT_ROOM_TOKEN",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_SESSION_ID",
  ]) {
    delete env[key];
  }
  await writeFile(join(home, "profiles.json"), JSON.stringify({
    fixture: { command: process.execPath, args: [join(import.meta.dir, "fixture-acp.ts")] },
    ...customProfiles,
  }));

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
  onTestFinished(async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  });
  await start();

  const token = (await readFile(join(home, "token"), "utf8")).trim();
  const boardToken = (await readFile(join(home, "board-token"), "utf8")).trim();

  async function call(
    op: Operation,
    body: object,
    status = 200,
    bearer = token,
    extraHeaders: Record<string, string> = {},
  ) {
    const res = await fetch(`${origin}/api/${op}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }

  return {
    origin,
    port,
    home,
    cwd,
    root,
    env,
    token,
    boardToken,
    call,
    restart: async () => { await stop(); await start(); },
  };
}

test("post({ to: 'work:...', files, timeout_ms }), answer(..., timeout_ms), and resume(..., timeout_ms) complete round-trips in 1 call", async () => {
  const collabWorker = join(tmpdir(), `agent-room-collab-roundtrip-${process.pid}-${Date.now()}.ts`);
  await writeFile(collabWorker, `
    import { createInterface } from "node:readline";
    import { readFile } from "node:fs/promises";
    function send(msg: object) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
    let room: { url: string; headers: { name: string; value: string }[] };
    async function tool(name: string, args: object) {
      const res = await fetch(room.url, {
        method: "POST",
        headers: { Authorization: room.headers[0]!.value, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const raw = await res.text();
      const pkt = res.headers.get("content-type")?.startsWith("text/event-stream")
        ? raw.split("\\n").find(l => l.startsWith("data:"))!.slice(5) : raw;
      const msg = JSON.parse(pkt);
      if (msg.error || msg.result?.isError) throw new Error(JSON.stringify(msg));
      return JSON.parse(msg.result.content[0].text);
    }
    const rl = createInterface({ input: process.stdin });
    rl.on("line", async line => {
      const { method, params, id } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } } });
      }
      if (method === "session/new" || method === "session/resume") {
        [room] = params.mcpServers;
        send({ id, result: method === "session/new" ? { sessionId: "collab-sess-1" } : {} });
      }
      if (method === "session/prompt") {
        const prompt: string = params.prompt[0].text;
        if (prompt.startsWith("Initial submit\\n")) {
          await tool("submit", { text: "v1-done" });
        } else if (prompt.startsWith("Handoff submit\\n")) {
          await tool("submit", { text: "v2-handoff-done" });
        } else if (prompt.startsWith("Inspect caller attachment\\n\\nAttached files: ")) {
          const [art] = JSON.parse(prompt.split("Attached files: ")[1]!);
          const readArt = await tool("read", { address: art.id });
          await tool("submit", { text: "Got attachment: " + readArt.text });
        } else if (prompt.startsWith("Ask question then submit\\n")) {
          const ans = await tool("ask", { question: "Pick target env", choices: ["staging", "prod"] });
          await tool("submit", { text: "Deployed to " + ans.value });
        } else if (prompt === "Resume after crash") {
          await tool("submit", { text: "Recovered and submitted" });
        }
        send({ id, result: { stopReason: "end_turn" } });
      }
    });
  `);
  onTestFinished(() => rm(collabWorker, { force: true }));

  const { origin, cwd, root, env, token, boardToken, call, restart } = await startCollabRoom({
    "collab-worker": { command: process.execPath, args: [collabWorker], mcp: "http" },
  });

  // 1. Dispatch initial work, then hand off to a 2nd attempt on the same work so `latest(work)` is attempt #2.
  const first = await call("dispatch", { target: "collab-worker", goal: "Initial submit", cwd });
  assert.equal(first.entry.kind, "submitted");
  const second = await call("dispatch", { target: "collab-worker", goal: "Handoff submit", work: first.work });
  assert.equal(second.entry.kind, "submitted");
  assert.notEqual(second.attempt, first.attempt);

  // Originating caller file outside worker cwd (via x-agent-room-cwd) attaches cleanly, while boardToken is rejected (403).
  const callerDir = join(root, "origin-caller");
  await mkdir(callerDir);
  await writeFile(join(callerDir, "spec.txt"), "cross-harness payload");

  const boardAttachErr = await call(
    "post",
    { to: first.work, text: "Board file attempt", files: ["spec.txt"] },
    403,
    boardToken,
    { "x-agent-room-cwd": callerDir },
  );
  assert.match(boardAttachErr.error, /Board connections cannot attach/);

  // Escape outside callerDir is rejected cleanly with 400.
  await writeFile(join(root, "outside.txt"), "secret");
  await call(
    "post",
    { to: first.work, text: "Escape attempt", files: ["../outside.txt"] },
    400,
    token,
    { "x-agent-room-cwd": callerDir },
  );

  // Single-call post({ to: "work:...", files, timeout_ms }) reopens latest submitted attempt, attaches caller file, and returns waited submission!
  const postFollowup = await call(
    "post",
    { to: first.work, text: "Inspect caller attachment", files: ["spec.txt"], timeout_ms: 10000 },
    200,
    token,
    { "x-agent-room-cwd": callerDir },
  );
  assert.equal(postFollowup.state, "submitted");
  assert.equal(postFollowup.entry.kind, "submitted");
  assert.equal(postFollowup.entry.attempt, second.attempt);
  assert.equal(postFollowup.entry.text, "Got attachment: cross-harness payload");
  assert.equal(postFollowup.after, postFollowup.entry.cursor);
  assert.ok(postFollowup.after > postFollowup.cursor, "Expected waited `after` cursor to advance past posted message cursor");

  // Both read(work) and read(latestAttempt) include the follow-up message entry!
  const workRead = await call("read", { address: first.work });
  const attemptRead = await call("read", { address: second.attempt });
  assert.ok(workRead.entries.some((e: Entry) => e.kind === "message" && e.text === "Inspect caller attachment"));
  assert.ok(attemptRead.entries.some((e: Entry) => e.kind === "message" && e.text === "Inspect caller attachment"));

  // Also verify fallback to target.cwd when caller has no x-agent-room-cwd header, and timeout_ms: 0 immediate return.
  await writeFile(join(cwd, "from-target.txt"), "repo-relative");
  const immediatePost = await call("post", {
    to: first.work,
    text: "Inspect caller attachment",
    files: ["from-target.txt"],
    timeout_ms: 0,
  });
  assert.equal(immediatePost.kind, "message");
  assert.equal(immediatePost.after, immediatePost.cursor);
  assert.equal("entry" in immediatePost, false);
  const afterImmediate = await call("wait", { work: first.work, after: immediatePost.after });
  assert.equal(afterImmediate.entry.text, "Got attachment: repo-relative");

  // 2. Single-call answer(..., timeout_ms) waits for the worker's next result in 1 call.
  const asking = await call("dispatch", { target: "collab-worker", goal: "Ask question then submit", cwd });
  assert.equal(asking.entry.kind, "needs_input");
  const answered = await call("answer", {
    interaction: asking.entry.data.interaction,
    answer: { value: "prod" },
    timeout_ms: 10000,
  });
  assert.equal(answered.state, "submitted");
  assert.equal(answered.entry.kind, "submitted");
  assert.equal(answered.entry.text, "Deployed to prod");
  assert.equal(answered.after, answered.entry.cursor);

  // Also verify MCP elicitation branch forwards timeout_ms in makeMcp!
  const permRun: Receipt = await call("dispatch", { target: "fixture", goal: "Obtain permission", cwd, timeout_ms: 0 });
  const permWait = await call("wait", { work: permRun.work, after: permRun.after });
  assert.equal(permWait.entry.kind, "needs_input");

  const elicitClient = new Client({ name: "elicit-chat", version: "1" }, { capabilities: { elicitation: { form: {} } } });
  elicitClient.setRequestHandler("elicitation/create", async () => ({
    action: "accept" as const,
    content: { option: "once" },
  }));
  await elicitClient.connect(new StdioClientTransport({
    command: process.execPath,
    args: [cli, "mcp"],
    env: env as Record<string, string>,
  }));
  try {
    const mcpAnswered = await elicitClient.callTool({
      name: "answer",
      arguments: { interaction: permWait.entry.data.interaction, timeout_ms: 10000 },
    });
    assert.ok(!mcpAnswered.isError, JSON.stringify(mcpAnswered));
    const payload = JSON.parse((mcpAnswered.content[0] as { type: "text"; text: string }).text);
    assert.equal(payload.entry.kind, "turn_ended");
    assert.equal(payload.entry.text, "Permission: once");
    assert.match(payload.hint, /Worker ended its turn without calling submit/);
  } finally {
    await elicitClient.close();
  }

  // 3. Single-call resume(..., timeout_ms) reconnects interrupted attempt and returns result in 1 call.
  const interrupted = await call("dispatch", { target: "collab-worker", goal: "Ask question then submit", cwd });
  assert.equal(interrupted.entry.kind, "needs_input");
  await restart();
  const resumed = await call("resume", {
    attempt: interrupted.attempt,
    text: "Resume after crash",
    timeout_ms: 10000,
  });
  assert.equal(resumed.work, interrupted.work);
  assert.equal(resumed.attempt, interrupted.attempt);
  assert.equal(resumed.state, "submitted");
  assert.equal(resumed.entry.kind, "submitted");
  assert.equal(resumed.entry.text, "Recovered and submitted");
  assert.equal(resumed.after, resumed.entry.cursor);
}, 30000);

test("read({ address: 'artifact:...', offset, max_bytes }) handles inline UTF-8 boundary slicing, binary detection, and MCP multimodal image blocks", async () => {
  const artifactWorker = join(tmpdir(), `agent-room-artifact-worker-${process.pid}-${Date.now()}.ts`);
  await writeFile(artifactWorker, `
    import { createInterface } from "node:readline";
    function send(msg: object) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
    let room: { url: string; headers: { name: string; value: string }[] };
    const rl = createInterface({ input: process.stdin });
    rl.on("line", async line => {
      const { method, params, id } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      if (method === "session/new") {
        [room] = params.mcpServers;
        send({ id, result: { sessionId: "art-sess" } });
      }
      if (method === "session/prompt") {
        const res = await fetch(room.url, {
          method: "POST",
          headers: { Authorization: room.headers[0]!.value, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "submit", arguments: { text: "attached", files: ["utf8.txt", "empty.txt", "nul.bin", "invalid.bin", "pixel.png"] } },
          }),
        });
        const raw = await res.text();
        const pkt = res.headers.get("content-type")?.startsWith("text/event-stream")
          ? raw.split("\\n").find(l => l.startsWith("data:"))!.slice(5) : raw;
        const msg = JSON.parse(pkt);
        if (msg.error || msg.result?.isError) throw new Error(JSON.stringify(msg));
        send({ id, result: { stopReason: "end_turn" } });
      }
    });
  `);
  onTestFinished(() => rm(artifactWorker, { force: true }));

  const { origin, cwd, token, call } = await startCollabRoom({
    "art-worker": { command: process.execPath, args: [artifactWorker], mcp: "http" },
  });

  // Multi-byte UTF-8 string containing ASCII (1B), 'é' (2B), '€' / '日' (3B), and '🚀' (4B).
  const fullUtf8 = "Hié€日本語🚀End!";
  await writeFile(join(cwd, "utf8.txt"), fullUtf8, "utf8");
  await writeFile(join(cwd, "empty.txt"), "", "utf8");
  await writeFile(join(cwd, "nul.bin"), Buffer.from([0x41, 0x42, 0x00, 0x43]));
  await writeFile(join(cwd, "invalid.bin"), Buffer.from([0x41, 0xff, 0xfe, 0x42]));
  await writeFile(join(cwd, "pixel.png"), TINY_PNG);

  const submitted = await call("dispatch", { target: "art-worker", goal: "Publish test artifacts", cwd });
  assert.equal(submitted.entry.kind, "submitted");
  const artifacts = submitted.entry.data.artifacts as Array<{ id: string; filename: string; size: number }>;
  const byName = (name: string) => {
    const found = artifacts.find(a => a.filename === name);
    assert.ok(found, `Missing artifact ${name}`);
    return found;
  };

  // 1. Empty 0-byte file decodes as valid UTF-8 empty text.
  const emptyRes = await call("read", { address: byName("empty.txt").id });
  assert.equal(emptyRes.mime, "text/plain; charset=utf-8");
  assert.equal(emptyRes.text, "");
  assert.equal(emptyRes.offset, 0);
  assert.equal(emptyRes.bytes_read, 0);
  assert.equal(emptyRes.truncated, false);
  assert.equal("next_offset" in emptyRes, false);
  assert.equal("binary" in emptyRes, false);

  // 2. Multi-byte UTF-8 boundary slicing: step with max_bytes = 5 (guaranteed to split 2B/3B/4B codepoints mid-sequence)
  // and verify every chunk is valid UTF-8 and concatenates back to the exact original string!
  const utf8Id = byName("utf8.txt").id;
  let cursorOffset = 0;
  let reconstructed = "";
  let chunks = 0;
  for (;;) {
    const page = await call("read", { address: utf8Id, offset: cursorOffset, max_bytes: 5 });
    assert.equal(page.binary, undefined, `False binary classification at offset ${cursorOffset}: ${JSON.stringify(page)}`);
    assert.equal(page.offset, cursorOffset);
    assert.ok(page.bytes_read > 0 && page.bytes_read <= 5);
    reconstructed += page.text;
    chunks++;
    if (!page.truncated) {
      assert.equal("next_offset" in page, false);
      break;
    }
    assert.equal(page.next_offset, cursorOffset + page.bytes_read);
    cursorOffset = page.next_offset;
  }
  assert.ok(chunks >= 4);
  assert.equal(reconstructed, fullUtf8);

  // 3. Binary detection for NUL-containing files and invalid UTF-8 sequences.
  for (const binName of ["nul.bin", "invalid.bin"]) {
    const binRes = await call("read", { address: byName(binName).id });
    assert.equal(binRes.binary, true);
    assert.equal("text" in binRes, false);
    assert.equal(binRes.mime, "application/octet-stream");
  }

  // 4. Image artifact: HTTP /api/read returns lean JSON `{ binary: true, mime: "image/png" }`,
  // while MCP Client over /mcp receives native `{ type: "image", data, mimeType: "image/png" }` content block!
  const pngMeta = byName("pixel.png");
  const httpImg = await call("read", { address: pngMeta.id });
  assert.equal(httpImg.mime, "image/png");
  assert.equal(httpImg.binary, true);
  assert.equal("text" in httpImg, false);
  assert.equal(httpImg.download, `/artifacts/${pngMeta.id}`);

  const mcpClient = new Client({ name: "img-reader", version: "1" });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  try {
    const mcpImg = await mcpClient.callTool({ name: "read", arguments: { address: pngMeta.id } });
    assert.ok(!mcpImg.isError);
    assert.equal(mcpImg.content.length, 2);
    assert.equal(mcpImg.content[0]!.type, "text");
    const parsedMeta = JSON.parse((mcpImg.content[0] as { type: "text"; text: string }).text);
    assert.equal(parsedMeta.mime, "image/png");
    assert.equal(parsedMeta.binary, true);

    const imageBlock = mcpImg.content[1] as { type: "image"; data: string; mimeType: string };
    assert.equal(imageBlock.type, "image");
    assert.equal(imageBlock.mimeType, "image/png");
    assert.deepEqual(Buffer.from(imageBlock.data, "base64"), TINY_PNG);

    // Non-zero offset on an image skips the inline base64 image block.
    const offsetImg = await mcpClient.callTool({ name: "read", arguments: { address: pngMeta.id, offset: 4 } });
    assert.equal(offsetImg.content.length, 1);
  } finally {
    await mcpClient.close();
  }
}, 30000);

test("progress snapshots populate on single/multi-work wait timeouts and read(work/attempt), and wait includes turn_ended hint", async () => {
  const progressWorker = join(tmpdir(), `agent-room-progress-worker-${process.pid}-${Date.now()}.ts`);
  await writeFile(progressWorker, `
    import { createInterface } from "node:readline";
    function send(msg: object) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
    let cancelTurn: (() => void) | undefined;
    const rl = createInterface({ input: process.stdin });
    rl.on("line", async line => {
      const { method, params, id } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      if (method === "session/new") send({ id, result: { sessionId: "prog-sess" } });
      if (method === "session/cancel") { cancelTurn?.(); cancelTurn = undefined; }
      if (method === "session/prompt") {
        const prompt: string = params.prompt[0].text;
        const sid = params.sessionId;
        if (prompt.startsWith("Unfinished reply\\n")) {
          send({ method: "session/update", params: { sessionId: sid, update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Draft reply without submit" },
          } } });
          send({ id, result: { stopReason: "end_turn" } });
          return;
        }
        if (prompt.startsWith("Thought-only busy\\n")) {
          send({ method: "session/update", params: { sessionId: sid, update: {
            sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Analyzing dependency graph deeply" },
          } } });
          await new Promise<void>(resolve => { cancelTurn = resolve; setTimeout(resolve, 15000); });
          send({ id, result: { stopReason: "cancelled" } });
          return;
        }
        // Rich progress: plan + multiple tools (with same-ID status update) + streamed text.
        send({ method: "session/update", params: { sessionId: sid, update: {
          sessionUpdate: "plan",
          entries: [
            { content: "Inspect schema", priority: "high", status: "completed" },
            { content: "Run integration tests", priority: "high", status: "in_progress" },
            { content: "Summarize report", priority: "medium", status: "pending" },
          ],
        } } });
        send({ method: "session/update", params: { sessionId: sid, update: {
          sessionUpdate: "tool_call", toolCallId: "t-read", name: "read_file", title: "Read src/api.ts", status: "completed",
        } } });
        send({ method: "session/update", params: { sessionId: sid, update: {
          sessionUpdate: "tool_call", toolCallId: "t-bash", name: "bash", title: "bun test", status: "in_progress",
        } } });
        send({ method: "session/update", params: { sessionId: sid, update: {
          sessionUpdate: "tool_call_update", toolCallId: "t-bash", status: "completed",
        } } });
        send({ method: "session/update", params: { sessionId: sid, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All 42 assertions green so far..." },
        } } });
        await new Promise<void>(resolve => { cancelTurn = resolve; setTimeout(resolve, 15000); });
        send({ id, result: { stopReason: "cancelled" } });
      }
    });
  `);
  onTestFinished(() => rm(progressWorker, { force: true }));

  const { cwd, call } = await startCollabRoom({
    "prog-worker": { command: process.execPath, args: [progressWorker], mcp: "http" },
  });

  // 1. turn_ended hint on single-work wait and multi-work wait.
  const idleDispatch = await call("dispatch", { target: "prog-worker", goal: "Unfinished reply", cwd });
  assert.equal(idleDispatch.entry.kind, "turn_ended");
  assert.equal(idleDispatch.state, "idle");
  assert.match(idleDispatch.hint, /Worker ended its turn without calling submit/);
  const multiIdleWait = await call("wait", { works: [{ work: idleDispatch.work, after: 0 }] });
  assert.equal(multiIdleWait.entry.kind, "turn_ended");
  assert.match(multiIdleWait.hint, /call submit\(\{ attempt, text \}\) to finalize/);

  // 2. Rich live progress on single-work wait timeout + read(work) + read(attempt).
  const rich: Receipt = await call("dispatch", { target: "prog-worker", goal: "Rich progress run", cwd, timeout_ms: 0 });
  const thoughtOnly: Receipt = await call("dispatch", { target: "prog-worker", goal: "Thought-only busy", cwd, timeout_ms: 0 });

  // Wait until rich worker has emitted its text chunk so assertions are 100% deterministic.
  for (let i = 0; i < 60; i++) {
    const view = await call("read", { address: rich.work }) as { progress: AttemptProgress };
    const thoughtView = await call("read", { address: thoughtOnly.work }) as { progress: AttemptProgress };
    if (view.progress.last_output?.includes("All 42 assertions") && thoughtView.progress.last_output?.includes("Analyzing dependency")) break;
    await Bun.sleep(25);
  }

  const singleTimedOut = await call("wait", { work: rich.work, after: rich.after, timeout_ms: 50 });
  assert.equal(singleTimedOut.timeout, true);
  const p = singleTimedOut.progress as AttemptProgress;
  assert.equal(p.attempt, rich.attempt);
  assert.equal(p.target, "prog-worker");
  assert.equal(p.state, "running");
  assert.equal(typeof p.elapsed_ms, "number");
  assert.equal(typeof p.idle_ms, "number");
  assert.equal(p.tool_calls, 2, "Updates sharing toolCallId 't-bash' must be counted once");
  assert.deepEqual(p.last_tool, { name: "bash", title: "bun test", status: "completed" });
  assert.deepEqual(p.plan, { completed: 1, total: 3, current: "Run integration tests" });
  assert.equal(p.last_output, "All 42 assertions green so far...");

  const readAttempt = await call("read", { address: rich.attempt });
  assert.deepEqual(readAttempt.progress.plan, { completed: 1, total: 3, current: "Run integration tests" });
  assert.deepEqual(readAttempt.progress.last_tool, { name: "bash", title: "bun test", status: "completed" });

  // 3. Multi-work wait timeout returns progress map for every watched work (including thought-fallback last_output).
  const multiTimedOut = await call("wait", {
    works: [
      { work: rich.work, after: rich.after },
      { work: thoughtOnly.work, after: thoughtOnly.after },
    ],
    timeout_ms: 50,
  });
  assert.equal(multiTimedOut.timeout, true);
  assert.equal(multiTimedOut.progress[rich.work].tool_calls, 2);
  assert.equal(multiTimedOut.progress[thoughtOnly.work].last_output, "Analyzing dependency graph deeply");

  await call("cancel", { attempt: rich.attempt });
  await call("cancel", { attempt: thoughtOnly.attempt });
}, 30000);

test("targets({ details: true }), targets({ all: true }), targets({ target }), and targets({}) preserve backward compatibility without spawning probes", async () => {
  const probeCounterFile = join(tmpdir(), `agent-room-probe-count-${process.pid}-${Date.now()}.txt`);
  const countedTarget = join(tmpdir(), `agent-room-counted-acp-${process.pid}-${Date.now()}.ts`);
  await writeFile(countedTarget, `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    appendFileSync(${JSON.stringify(probeCounterFile)}, "spawn\\n");
    function send(msg: object) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
    const rl = createInterface({ input: process.stdin });
    rl.on("line", line => {
      const { method, id } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === "session/new") send({ id, result: {
        sessionId: "probe-1",
        configOptions: [
          { id: "m", category: "model", type: "select", currentValue: "counted-default-m", options: [{ value: "counted-default-m" }] },
          { id: "e", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low" }, { value: "medium" }] },
        ],
      } });
    });
  `);
  onTestFinished(async () => {
    await rm(countedTarget, { force: true });
    await rm(probeCounterFile, { force: true });
  });

  const { call } = await startCollabRoom({
    "counted-acp": { command: process.execPath, args: [countedTarget], mcp: "http" },
    "strict-acp": { command: process.execPath, args: [countedTarget], mcp: "stdio", readOnlyEnv: { STRICT_RO: "1" }, model: "pinned-m", effort: "high" },
    "nomcp-acp": { command: process.execPath, args: [countedTarget], mcp: "none" },
    "missing-cli": { command: "definitely-not-installed-agent-room-binary-xyz", mcp: "http" },
  });

  // 1. Default `targets({})` returns `string[]` of installed names only.
  const names = await call("targets", {}) as string[];
  assert.ok(Array.isArray(names));
  assert.equal(typeof names[0], "string");
  assert.ok(names.includes("counted-acp"));
  assert.ok(!names.includes("missing-cli"));

  // 2. `targets({ details: true })` returns capability summaries for installed targets WITHOUT spawning any probe!
  const detailsBeforeProbe = await call("targets", { details: true }) as Array<Record<string, unknown>>;
  assert.equal(existsSync(probeCounterFile), false, "targets({ details: true }) must NOT spawn probe subprocesses");
  assert.ok(detailsBeforeProbe.every(t => t.installed === true));
  const countedBefore = detailsBeforeProbe.find(t => t.name === "counted-acp")!;
  assert.deepEqual(countedBefore, {
    name: "counted-acp",
    installed: true,
    driver: "acp",
    mcp: "http",
    canDelegate: true,
    readOnly: "commands_only",
    defaultModel: null,
    defaultEffort: null,
  });
  const strictSummary = detailsBeforeProbe.find(t => t.name === "strict-acp")!;
  assert.equal(strictSummary.readOnly, "strict");
  assert.equal(strictSummary.mcp, "stdio");
  assert.equal(strictSummary.defaultModel, "pinned-m");
  assert.equal(strictSummary.defaultEffort, "high");
  const noMcpSummary = detailsBeforeProbe.find(t => t.name === "nomcp-acp")!;
  assert.equal(noMcpSummary.canDelegate, false);

  // 3. `targets({ target: "counted-acp" })` probes once, returns `capabilities`, and populates `describeCache` for subsequent `peekDescribe`!
  const singleTarget = await call("targets", { target: "counted-acp" });
  assert.deepEqual(singleTarget.capabilities, {
    driver: "acp",
    mcp: "http",
    canDelegate: true,
    readOnly: "commands_only",
  });
  assert.equal((await readFile(probeCounterFile, "utf8")).trim().split("\n").length, 1);

  const detailsAfterProbe = await call("targets", { details: true }) as Array<Record<string, unknown>>;
  assert.equal((await readFile(probeCounterFile, "utf8")).trim().split("\n").length, 1, "peekDescribe must reuse cache without spawning");
  const countedAfter = detailsAfterProbe.find(t => t.name === "counted-acp")!;
  assert.equal(countedAfter.defaultModel, "counted-default-m");
  assert.equal(countedAfter.defaultEffort, "medium");

  // 4. `targets({ all: true })` returns capability summaries for ALL profiles including uninstalled ones.
  const allTargets = await call("targets", { all: true }) as Array<Record<string, unknown>>;
  const missingEntry = allTargets.find(t => t.name === "missing-cli")!;
  assert.ok(missingEntry);
  assert.equal(missingEntry.installed, false);
  assert.equal(missingEntry.canDelegate, true);
  const claudeEntry = allTargets.find(t => t.name === "claude")!;
  assert.equal(claudeEntry.driver, "claude");
  assert.equal(claudeEntry.readOnly, "strict");
}, 30000);

test("dispatch({ worktree: true }) isolates edits, mirrors uncommitted + untracked state, inherits across handoffs, reports workspace on submit, and cleans up on archive", async () => {
  const wtWorker = join(tmpdir(), `agent-room-wt-worker-${process.pid}-${Date.now()}.ts`);
  await writeFile(wtWorker, `
    import { createInterface } from "node:readline";
    import { existsSync } from "node:fs";
    import { readFile, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    function send(msg: object) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
    let room: { url: string; headers: { name: string; value: string }[] };
    let workerCwd: string;
    let cancelTurn: (() => void) | undefined;
    async function submit(text: string, files: string[] = []) {
      const res = await fetch(room.url, {
        method: "POST",
        headers: { Authorization: room.headers[0]!.value, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit", arguments: { text, files } } }),
      });
      const raw = await res.text();
      const pkt = res.headers.get("content-type")?.startsWith("text/event-stream")
        ? raw.split("\\n").find(l => l.startsWith("data:"))!.slice(5) : raw;
      const msg = JSON.parse(pkt);
      if (msg.error || msg.result?.isError) throw new Error(JSON.stringify(msg));
    }
    const rl = createInterface({ input: process.stdin });
    rl.on("line", async line => {
      const { method, params, id } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      if (method === "session/new") {
        [room] = params.mcpServers;
        workerCwd = params.cwd;
        send({ id, result: { sessionId: "wt-sess" } });
      }
      if (method === "session/cancel") { cancelTurn?.(); cancelTurn = undefined; }
      if (method === "session/prompt") {
        const prompt: string = params.prompt[0].text;
        if (prompt.startsWith("Hold worktree active\\n")) {
          await new Promise<void>(resolve => { cancelTurn = resolve; setTimeout(resolve, 15000); });
          send({ id, result: { stopReason: "cancelled" } });
          return;
        }
        if (prompt.startsWith("Phase 1 edit\\n")) {
          const tracked = await readFile(join(workerCwd, "../tracked.txt"), "utf8");
          const staged = await readFile(join(workerCwd, "../staged.txt"), "utf8");
          const untracked = await readFile(join(workerCwd, "local-draft.txt"), "utf8");
          const hasDeleted = existsSync(join(workerCwd, "../deleted.txt"));
          const hasIgnored = existsSync(join(workerCwd, "../ignored.log"));
          const hasEscaped = existsSync(join(workerCwd, "../escaped-link.txt"));
          await writeFile(join(workerCwd, "../tracked.txt"), tracked + "\\nworker-1-edit");
          await writeFile(join(workerCwd, "created-by-w1.txt"), "from-phase-1");
          await submit(JSON.stringify({ workerCwd, tracked, staged, untracked, hasDeleted, hasIgnored, hasEscaped }));
        } else if (prompt.startsWith("Phase 2 handoff\\n")) {
          const tracked = await readFile(join(workerCwd, "../tracked.txt"), "utf8");
          const fromW1 = await readFile(join(workerCwd, "created-by-w1.txt"), "utf8");
          await writeFile(join(workerCwd, "created-by-w2.txt"), "from-phase-2");
          await submit(JSON.stringify({ workerCwd, tracked, fromW1 }), ["created-by-w2.txt"]);
        }
        send({ id, result: { stopReason: "end_turn" } });
      }
    });
  `);
  onTestFinished(() => rm(wtWorker, { force: true }));

  const { origin, cwd, root, boardToken, call } = await startCollabRoom({
    "wt-worker": { command: process.execPath, args: [wtWorker], mcp: "http" },
  });

  // 1. Non-git directory and 0-commit git repository fail cleanly with 400.
  const nonGitErr = await call("dispatch", { target: "wt-worker", goal: "Phase 1 edit", cwd, worktree: true }, 400);
  assert.match(nonGitErr.error, /requires a Git repository with at least one commit/);

  await execFileAsync("git", ["-C", cwd, "init"]);
  await execFileAsync("git", ["-C", cwd, "config", "user.email", "test@example.com"]);
  await execFileAsync("git", ["-C", cwd, "config", "user.name", "Test"]);
  const emptyGitErr = await call("dispatch", { target: "wt-worker", goal: "Phase 1 edit", cwd, worktree: true }, 400);
  assert.match(emptyGitErr.error, /requires a Git repository with at least one commit/);

  // 2. Seed initial commit + dirty working tree:
  //    - unstaged edit on tracked.txt
  //    - staged new file staged.txt
  //    - unstaged deletion of deleted.txt
  //    - untracked file in subdirectory pkg/local-draft.txt
  //    - gitignored file ignored.log (must NOT be copied)
  //    - untracked symlink escaping repo root (must NOT be copied)
  const subDir = join(cwd, "pkg");
  await mkdir(subDir);
  await writeFile(join(cwd, ".gitignore"), "ignored.log\n");
  await writeFile(join(cwd, "tracked.txt"), "committed-base");
  await writeFile(join(cwd, "deleted.txt"), "to-be-deleted");
  await writeFile(join(subDir, "keep.txt"), "keep");
  await execFileAsync("git", ["-C", cwd, "add", "."]);
  await execFileAsync("git", ["-C", cwd, "commit", "-m", "initial"]);

  // Dirty edits after HEAD:
  await writeFile(join(cwd, "tracked.txt"), "committed-base\nlocal-uncommitted");
  await writeFile(join(cwd, "staged.txt"), "staged-content");
  await execFileAsync("git", ["-C", cwd, "add", "staged.txt"]);
  await unlink(join(cwd, "deleted.txt"));
  await writeFile(join(subDir, "local-draft.txt"), "untracked-draft");
  await writeFile(join(cwd, "ignored.log"), "should-not-copy");
  const secretOutside = join(root, "outside-secret.txt");
  await writeFile(secretOutside, "top-secret");
  await symlink(secretOutside, join(cwd, "escaped-link.txt"));

  const realSubDir = await realpath(subDir);

  // Also test that `worktree: true` on a handoff of a non-worktree work is rejected with 400.
  const plainWork = await call("dispatch", { target: "fixture", goal: "Report pid", cwd: realSubDir });
  const lateWtErr = await call("dispatch", {
    target: "wt-worker",
    goal: "Phase 2 handoff",
    work: plainWork.work,
    worktree: true,
  }, 400);
  assert.match(lateWtErr.error, /worktree must be set on the initial dispatch/);

  // 3. Dispatch Phase 1 from subdirectory `pkg` with `worktree: true`.
  const phase1 = await call("dispatch", {
    target: "wt-worker",
    goal: "Phase 1 edit",
    cwd: realSubDir,
    worktree: true,
  });
  assert.equal(phase1.entry.kind, "submitted");
  assert.ok(phase1.worktree);
  assert.equal(phase1.worktree.source_cwd, realSubDir);
  assert.notEqual(phase1.worktree.cwd, realSubDir);
  assert.ok(phase1.worktree.cwd.endsWith("/pkg"), `Expected subdirectory prefix preserved: ${phase1.worktree.cwd}`);

  const p1Report = JSON.parse(phase1.entry.text);
  assert.equal(p1Report.workerCwd, phase1.worktree.cwd);
  assert.equal(p1Report.tracked, "committed-base\nlocal-uncommitted");
  assert.equal(p1Report.staged, "staged-content");
  assert.equal(p1Report.untracked, "untracked-draft");
  assert.equal(p1Report.hasDeleted, false);
  assert.equal(p1Report.hasIgnored, false);
  assert.equal(p1Report.hasEscaped, false);

  // Live source repository was NOT modified by Phase 1 worker!
  assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "committed-base\nlocal-uncommitted");
  assert.equal(existsSync(join(subDir, "created-by-w1.txt")), false);

  // 4. Handoff Phase 2 on the same work automatically inherits the isolated worktree & source_cwd!
  const phase2 = await call("dispatch", {
    target: "wt-worker",
    goal: "Phase 2 handoff",
    work: phase1.work,
  });
  assert.equal(phase2.entry.kind, "submitted");
  assert.deepEqual(phase2.worktree, phase1.worktree);
  const p2Report = JSON.parse(phase2.entry.text);
  assert.equal(p2Report.workerCwd, phase1.worktree.cwd);
  assert.equal(p2Report.tracked, "committed-base\nlocal-uncommitted\nworker-1-edit");
  assert.equal(p2Report.fromW1, "from-phase-1");

  // Submission entry carries `data.workspace` summary with modified files and diff_stat!
  const ws = phase2.entry.data.workspace;
  assert.ok(ws);
  assert.equal(ws.isolated, true);
  assert.equal(ws.cwd, phase1.worktree.cwd);
  assert.equal(ws.source_cwd, realSubDir);
  assert.ok(ws.modified.includes("tracked.txt"), JSON.stringify(ws));
  assert.ok(ws.modified.includes("pkg/created-by-w1.txt"), JSON.stringify(ws));
  assert.ok(ws.modified.includes("pkg/created-by-w2.txt"), JSON.stringify(ws));
  assert.match(ws.diff_stat, /tracked\.txt/);

  // GET /board exposes `source_cwd` on isolated attempts.
  const boardPayload = await (await fetch(`${origin}/board`, {
    headers: { Authorization: `Bearer ${boardToken}` },
  })).json() as { attempts: Array<{ id: string; cwd: string; source_cwd: string | null }> };
  const boardAttempt = boardPayload.attempts.find(a => a.id === phase2.attempt)!;
  assert.equal(boardAttempt.source_cwd, realSubDir);
  assert.equal(boardAttempt.cwd, phase1.worktree.cwd);

  // 5. `archive({ work, cleanup_worktree: true })` blocks while active, and removes the worktree once finished!
  const activeWt: Receipt = await call("dispatch", {
    target: "wt-worker",
    goal: "Hold worktree active",
    cwd: realSubDir,
    worktree: true,
    timeout_ms: 0,
  });
  await call("archive", { work: activeWt.work, cleanup_worktree: true }, 400);
  await call("cancel", { attempt: activeWt.attempt });
  const cleanedActive = await call("archive", { work: activeWt.work, cleanup_worktree: true });
  assert.equal(cleanedActive.worktree_cleaned, true);
  assert.equal(existsSync(activeWt.worktree!.cwd), false);

  assert.equal(existsSync(phase1.worktree.cwd), true);
  const archivedPhase2 = await call("archive", { work: phase1.work, cleanup_worktree: true });
  assert.deepEqual(archivedPhase2, { work: phase1.work, archived: true, worktree_cleaned: true });
  assert.equal(existsSync(phase1.worktree.cwd), false);

  const { stdout: wtList } = await execFileAsync("git", ["-C", cwd, "worktree", "list"]);
  assert.equal(wtList.trim().split("\n").length, 1, `Expected all detached worktrees pruned, got:\n${wtList}`);
}, 30000);

test("attempt-scoped permission memory (allow_tool & allow_all) auto-approves subsequent Claude tool calls without leaking across attempts, and Board migrates legacy attempts table", async () => {
  // 1. Verify SQLite migration adds `source_cwd` to a pre-existing `attempts` table created without it.
  const legacyDir = await mkdtemp(join(tmpdir(), "agent-room-legacy-db-"));
  onTestFinished(() => rm(legacyDir, { recursive: true, force: true }));
  const rawDb = new Database(join(legacyDir, "room.sqlite"), { create: true });
  rawDb.exec(`
    CREATE TABLE attempts (
      id TEXT PRIMARY KEY, work TEXT NOT NULL, room TEXT NOT NULL, target TEXT NOT NULL,
      goal TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT, effort TEXT,
      permissions TEXT NOT NULL, mcps TEXT NOT NULL, resumable INTEGER NOT NULL DEFAULT 0,
      parent TEXT, mailbox TEXT NOT NULL, delivery TEXT NOT NULL, opencode TEXT,
      session TEXT, state TEXT NOT NULL, caller TEXT NOT NULL, request_key TEXT NOT NULL,
      receipt TEXT NOT NULL, UNIQUE(caller,request_key)
    );
    INSERT INTO attempts VALUES(
      'attempt:leg-1','work:leg-1','room:leg-1','claude','goal','/tmp/repo',NULL,NULL,
      'ask','[]',1,NULL,'local','inbox',NULL,'sess-1','idle','local','rk-1','{}'
    );
  `);
  rawDb.close();
  const migratedBoard = new Board(legacyDir);
  try {
    const leg = migratedBoard.attempt("attempt:leg-1");
    assert.equal(leg.source_cwd, null);
    assert.equal(leg.cwd, "/tmp/repo");
  } finally {
    migratedBoard.close();
  }

  // 2. Managed Claude worker exercising allow (once), allow_tool (Bash), and allow_all across multiple tool calls.
  const claudePermScript = join(tmpdir(), `agent-room-claude-mem-${process.pid}-${Date.now()}.ts`);
  await writeFile(claudePermScript, `
    import { createInterface } from "node:readline";
    for await (const _ of createInterface({ input: process.stdin })) break;
    const mcpIdx = process.argv.indexOf("--mcp-config");
    const mcpCfg = JSON.parse(process.argv[mcpIdx + 1]!);
    const url: string = mcpCfg.mcpServers.agent_room.url;
    const token = process.env.AGENT_ROOM_TOKEN!;

    async function askPerm(toolName: string, detail: string) {
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "permission_prompt", arguments: { tool_name: toolName, input: { detail } } },
        }),
      });
      const raw = await res.text();
      const pkt = res.headers.get("content-type")?.startsWith("text/event-stream")
        ? raw.split("\\n").find(l => l.startsWith("data:"))!.slice(5) : raw;
      return JSON.parse(JSON.parse(pkt).result.content[0].text);
    }

    const emit = (obj: unknown) => console.log(JSON.stringify(obj));
    emit({ type: "system", subtype: "init", session_id: "claude-mem-sess", model: "sonnet" });

    // Call 1: Bash -> user answers "allow" (once)
    const r1 = await askPerm("Bash", "cmd-1");
    // Call 2: Bash -> must still prompt! User answers "allow_tool" (Always allow Bash)
    const r2 = await askPerm("Bash", "cmd-2");
    // Call 3: Bash -> auto-approved by allow_tool without prompting!
    const r3 = await askPerm("Bash", "cmd-3");
    // Call 4: Write -> different tool, must prompt! User answers "allow_all"
    const r4 = await askPerm("Write", "file-1");
    // Call 5: Edit -> brand-new tool, auto-approved by allow_all without prompting!
    const r5 = await askPerm("Edit", "file-2");

    const summary = JSON.stringify([r1, r2, r3, r4, r5]);
    emit({ type: "assistant", message: { content: [{ type: "text", text: summary }] } });
    emit({ type: "result", subtype: "success", stop_reason: "end_turn", result: summary });
  `);
  onTestFinished(() => rm(claudePermScript, { force: true }));

  const { cwd, call } = await startCollabRoom({
    "claude-mem": { driver: "claude", command: process.execPath, args: [claudePermScript] },
  });

  const run1: Receipt = await call("dispatch", {
    target: "claude-mem",
    goal: "Run multi-tool sequence",
    cwd,
    permissions: "ask",
    timeout_ms: 0,
  });

  // Prompt #1: Bash cmd-1 -> verify all 4 options exist, choose `allow` (once).
  const p1 = await call("wait", { work: run1.work, after: run1.after });
  assert.equal(p1.entry.kind, "needs_input");
  assert.deepEqual(
    (p1.entry.data.options as Array<{ optionId: string; kind: string }>).map(o => [o.optionId, o.kind]),
    [
      ["allow", "allow_once"],
      ["allow_tool", "allow_always"],
      ["allow_all", "allow_always"],
      ["deny", "reject_once"],
    ],
  );

  // Answer p1 with `allow` (once) + timeout_ms -> should immediately hit Prompt #2 (Bash cmd-2)!
  const p2 = await call("answer", {
    interaction: p1.entry.data.interaction,
    answer: { option: "allow" },
    timeout_ms: 10000,
  });
  assert.equal(p2.entry.kind, "needs_input");
  assert.match(p2.entry.text, /Bash.*"cmd-2"/);

  // Answer p2 with `allow_tool` + timeout_ms -> Bash cmd-3 auto-approves silently, landing directly on Prompt #3 (Write file-1)!
  const p4 = await call("answer", {
    interaction: p2.entry.data.interaction,
    answer: { option: "allow_tool" },
    timeout_ms: 10000,
  });
  assert.equal(p4.entry.kind, "needs_input");
  assert.match(p4.entry.text, /Write.*"file-1"/);

  // Answer p4 with `allow_all` + timeout_ms -> Edit file-2 auto-approves silently, finishing the turn!
  const done1 = await call("answer", {
    interaction: p4.entry.data.interaction,
    answer: { option: "allow_all" },
    timeout_ms: 10000,
  });
  assert.equal(done1.entry.kind, "turn_ended");
  assert.deepEqual(JSON.parse(done1.entry.text), [
    { behavior: "allow" },
    { behavior: "allow" },
    { behavior: "allow" },
    { behavior: "allow" },
    { behavior: "allow" },
  ]);

  // Verify 2 silent auto-approvals were logged on the attempt (`permissions: true`).
  const history1 = await call("read", { address: run1.work, permissions: true });
  const autoApproved = history1.entries.filter((e: Entry) => e.kind === "approved");
  assert.equal(autoApproved.length, 2);

  // Dispatching a SECOND separate attempt must NOT inherit the first attempt's permission memory!
  const run2: Receipt = await call("dispatch", {
    target: "claude-mem",
    goal: "Fresh attempt must prompt again",
    cwd,
    permissions: "ask",
    timeout_ms: 0,
  });
  const run2Prompt = await call("wait", { work: run2.work, after: run2.after });
  assert.equal(run2Prompt.entry.kind, "needs_input");
  assert.match(run2Prompt.entry.text, /Bash.*"cmd-1"/);
  await call("cancel", { attempt: run2.attempt });
}, 30000);

test("Codex app-server driver supports model/effort discovery, MCP isolation, approvals, warm resume, and TOML MCP config discovery", async () => {
  const { call, cwd, root, env } = await startCollabRoom();
  const home = env.AGENT_ROOM_HOME!;

  // 1. Codex .codex/config.toml MCP discovery (skips agent_room, respects enabled=false).
  const codexDir = join(cwd, ".codex");
  await mkdir(codexDir, { recursive: true });
  await writeFile(join(codexDir, "config.toml"), `
[mcp_servers.agent_room]
command = "/path/to/agent-room"
args = ["mcp"]

[mcp_servers.codex_notes]
command = "${process.execPath.replaceAll("\\", "\\\\")}"
args = ["${join(import.meta.dir, "fixture-mcp.ts").replaceAll("\\", "\\\\")}"]

[mcp_servers.disabled_srv]
command = "nope"
enabled = false
`);
  const token = (await readFile(join(home, "token"), "utf8")).trim();
  const mcpListRes = await fetch(`http://127.0.0.1:${env.AGENT_ROOM_PORT}/api/mcp_list`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "x-agent-room-cwd": cwd },
    body: JSON.stringify({}),
  });
  assert.deepEqual(await mcpListRes.json(), ["codex_notes"]);

  // 2. Deterministic fake Codex app-server exercising initialize, model/list, config/read, thread/start, approvals, and MCP submit.
  const fakeCodex = join(root, "fake-codex.ts");
  await writeFile(fakeCodex, `
    import { createInterface } from "node:readline";
    import { Client } from "@modelcontextprotocol/client";
    import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

    const rl = createInterface({ input: process.stdin });
    const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\\n");
    let mcpCfg: any = {};
    let approvalWaiter: ((d: any) => void) | undefined;

    rl.on("line", async line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id === "appr-1" && msg.result) {
        approvalWaiter?.(msg.result.decision);
        return;
      }
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex" } });
      } else if (msg.method === "model/list") {
        send({ jsonrpc: "2.0", id: msg.id, result: {
          data: [
            { id: "gpt-6.3-astra", model: "gpt-6.3-astra", isDefault: true, defaultReasoningEffort: "high",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
            { id: "gpt-6.2-sol", model: "gpt-6.2-sol", isDefault: false, defaultReasoningEffort: "low",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
          ],
          nextCursor: null,
        } });
      } else if (msg.method === "config/read") {
        send({ jsonrpc: "2.0", id: msg.id, result: { config: { model: "gpt-6.3-astra", model_reasoning_effort: "high", mcp_servers: { leaked: { command: "bad" }, agent_room: { command: "old-cli", args: ["mcp"] } } } } });
      } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
        mcpCfg = msg.params.config?.mcp_servers ?? {};
        send({ jsonrpc: "2.0", id: msg.id, result: {
          thread: { id: msg.params.threadId ?? "codex-thread-1" },
          model: msg.params.model ?? "gpt-6.3-astra",
          reasoningEffort: "high",
        } });
      } else if (msg.method === "turn/start") {
        const prompt = msg.params.input[0].text as string;
        const turnId = "turn-" + Date.now();
        send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
        if (mcpCfg.leaked?.enabled !== false) throw new Error("Expected ungranted MCP server to be disabled");
        if ("http_headers" in (mcpCfg.agent_room ?? {})) throw new Error("Must not emit null http_headers");
        if (prompt.startsWith("Ask approval")) {
          const decision = await new Promise<string>(resolve => {
            approvalWaiter = resolve;
            send({ jsonrpc: "2.0", id: "appr-1", method: "item/commandExecution/requestApproval", params: {
              kind: "command", threadId: "codex-thread-1", turnId, itemId: "cmd-1", startedAtMs: Date.now(), command: "echo approved",
            } });
          });
          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "codex-thread-1", turnId, itemId: "m1", delta: "Decision: " + decision } });
        } else {
          const ar = mcpCfg.agent_room;
          const client = new Client({ name: "fake-codex-worker", version: "1" });
          await client.connect(new StdioClientTransport({ command: ar.command, args: ar.args, env: { ...process.env, ...ar.env } }));
          await client.callTool({ name: "submit", arguments: { text: "codex-pid:" + process.pid + ":" + (msg.params.effort ?? "default") } });
          await client.close();
        }
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "codex-thread-1", turn: { id: turnId, status: "completed", error: null, items: [] } } });
      }
    });
  `);

  await writeFile(join(home, "profiles.json"), JSON.stringify({
    fixture: { command: process.execPath, args: [join(import.meta.dir, "fixture-acp.ts")] },
    "fake-codex": { driver: "codex", command: process.execPath, args: [fakeCodex], mcp: "stdio" },
  }));

  const desc = await call("targets", { target: "fake-codex" });
  assert.equal(desc.capabilities.driver, "codex");
  assert.equal(desc.capabilities.readOnly, "strict");
  assert.equal(desc.available.model.default, "gpt-6.3-astra");
  assert.deepEqual(desc.available.effort.values, ["low", "medium", "high"]);

  // Warm Codex session reuse + MCP submit
  const first = await call("dispatch", { target: "fake-codex", goal: "Submit pid", cwd, effort: "medium" });
  assert.equal(first.entry.kind, "submitted");
  assert.match(first.entry.text, /^codex-pid:\d+:medium$/);

  const follow = await call("post", { to: first.work, text: "Submit pid again", timeout_ms: 5000 });
  assert.equal(follow.entry.kind, "submitted");
  assert.equal(follow.entry.text, first.entry.text);

  // Command approval callback over Codex app-server
  const appr: Receipt = await call("dispatch", { target: "fake-codex", goal: "Ask approval", cwd, permissions: "ask", timeout_ms: 0 });
  const pending = await call("wait", { work: appr.work, after: appr.after });
  assert.equal(pending.entry.kind, "needs_input");
  assert.match(pending.entry.text, /echo approved/);
  const resolved = await call("answer", { interaction: pending.entry.data.interaction, answer: { option: "accept" }, timeout_ms: 5000 });
  assert.equal(resolved.entry.kind, "turn_ended");
  assert.equal(resolved.entry.text, "Decision: accept");
}, 30000);
