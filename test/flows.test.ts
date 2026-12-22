import { test, onTestFinished } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, mkdir, rm, readFile, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Entry, Operation, Receipt } from "../src/api.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
const STRIP_PROMPT_RE = /\n\n(Your Agent Room assignment is |work:[0-9a-f-]{36} \()/;

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  return port;
}

async function startFlowRoom(customProfiles: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "agent-room-flows-"));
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
  for (const key of ["AGENT_ROOM_MCP_CONFIG", "AGENT_ROOM_TOKEN", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_SESSION_ID"]) {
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

  async function call(op: Operation, body: object, status = 200, bearer = token) {
    const res = await fetch(`${origin}/api/${op}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }

  async function readSseChunk(path: string, bearer = token) {
    const res = await fetch(`${origin}${path}`, { headers: { Authorization: `Bearer ${bearer}` } });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    let text = "";
    // Give already-flushed trace rows a brief window to arrive in the stream.
    for (let i = 0; i < 3; i++) {
      const step = await Promise.race([reader.read(), Bun.sleep(40).then(() => null)]);
      if (!step || step.done) break;
      text += new TextDecoder().decode(step.value);
    }
    await reader.cancel();
    return text.split("\n\n").filter(Boolean).map(block => ({
      event: block.split("\n").find(l => l.startsWith("event: "))?.slice(7),
      data: JSON.parse(block.split("\n").find(l => l.startsWith("data: "))!.slice(6)),
    }));
  }

  return { origin, port, home, cwd, root, env, token, boardToken, call, readSseChunk };
}

test("/board/link cwd handoff, /board payload (mcps, sharedMcps, archived), /api/archive, and GET / CSP", async () => {
  const { origin, cwd, root, token, boardToken, call } = await startFlowRoom();
  const realCwd = await realpath(cwd);
  const linkDir = join(root, "repo-symlink");
  await symlink(cwd, linkDir);
  const plainFile = join(root, "not-a-dir.txt");
  await writeFile(plainFile, "file");

  // GET / includes img-src 'self' blob: for artifact image previews.
  const indexRes = await fetch(`${origin}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get("content-security-policy") ?? "", /img-src 'self' blob:/);

  // 1. Explicit valid body.cwd (including symlink) resolves via realpathSync.
  const fromSymlink = await (await fetch(`${origin}/board/link`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: linkDir }),
  })).json() as { url: string };
  assert.equal(fromSymlink.url, `${origin}/?cwd=${encodeURIComponent(realCwd)}`);

  // 2. Empty body or {} falls back to x-agent-room-cwd header.
  for (const body of [undefined, "{}"]) {
    const fromHeader = await (await fetch(`${origin}/board/link`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "x-agent-room-cwd": linkDir,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body,
    })).json() as { url: string };
    assert.equal(fromHeader.url, `${origin}/?cwd=${encodeURIComponent(realCwd)}`);
  }

  // 3. Relative path, missing directory, or regular file falls back to bare origin/.
  for (const bad of ["relative/path", join(root, "missing"), plainFile]) {
    const res = await (await fetch(`${origin}/board/link`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "x-agent-room-cwd": realCwd,
      },
      body: JSON.stringify({ cwd: bad }),
    })).json() as { url: string };
    assert.equal(res.url, `${origin}/`);
  }

  // Project-local MCP discovery via GET /board?cwd=<dir> and attempt.mcps array parsing.
  await writeFile(join(cwd, ".mcp.json"), JSON.stringify({
    mcpServers: {
      proj_notes: { command: process.execPath, args: [join(import.meta.dir, "fixture-mcp.ts")] },
    },
  }));
  const dispatched = await call("dispatch", {
    target: "fixture",
    goal: "Report pid",
    cwd,
    mcps: ["proj_notes"],
  });
  assert.equal(dispatched.entry.kind, "submitted");

  const boardNoCwd = await (await fetch(`${origin}/board`, {
    headers: { Authorization: `Bearer ${boardToken}` },
  })).json() as { attempts: Array<{ id: string; work: string; mcps: string[] }>; pending: unknown[]; sharedMcps: string[]; archived: string[] };
  assert.deepEqual(boardNoCwd.sharedMcps, []);
  assert.deepEqual(boardNoCwd.archived, []);
  const row = boardNoCwd.attempts.find(a => a.id === dispatched.attempt);
  assert.ok(row);
  assert.deepEqual(row.mcps, ["proj_notes"]);

  const boardWithCwd = await (await fetch(`${origin}/board?cwd=${encodeURIComponent(linkDir)}`, {
    headers: { Authorization: `Bearer ${boardToken}` },
  })).json() as { sharedMcps: string[] };
  assert.deepEqual(boardWithCwd.sharedMcps, ["proj_notes"]);

  // Archiving & unarchiving works via both owner token and boardToken, emits board change, and rejects unknown work.
  await call("archive", { work: "work:missing" }, 404);
  const archivedRes = await call("archive", { work: dispatched.work }, 200, boardToken);
  assert.deepEqual(archivedRes, { work: dispatched.work, archived: true });

  const afterArchive = await (await fetch(`${origin}/board`, {
    headers: { Authorization: `Bearer ${boardToken}` },
  })).json() as { archived: string[] };
  assert.deepEqual(afterArchive.archived, [dispatched.work]);

  const unarchivedRes = await call("archive", { work: dispatched.work, archived: false }, 200, token);
  assert.deepEqual(unarchivedRes, { work: dispatched.work, archived: false });
  const afterUnarchive = await (await fetch(`${origin}/board`, {
    headers: { Authorization: `Bearer ${boardToken}` },
  })).json() as { archived: string[] };
  assert.deepEqual(afterUnarchive.archived, []);
}, 30000);

test("multi-work wait supports race, duplicate-cursor min, already-ready, all-settled, timeout, and single-work compatibility", async () => {
  const { cwd, call } = await startFlowRoom();

  // Validation errors.
  await call("wait", {}, 400);
  await call("wait", { works: [] }, 400);

  // Single-work mode preserves exact return shape (no cursors/states fields).
  const single: Receipt = await call("dispatch", { target: "fixture", goal: "Report pid", cwd, timeout_ms: 0 });
  const singleWait = await call("wait", { work: single.work, after: single.after });
  assert.equal(singleWait.work, single.work);
  assert.equal(singleWait.entry.kind, "submitted");
  assert.equal("cursors" in singleWait, false);
  assert.equal("states" in singleWait, false);

  // Unknown work inside works fails with 404 even when the first work already has a notice.
  await call("wait", { works: [{ work: single.work, after: 0 }, { work: "work:does-not-exist", after: 0 }] }, 404);

  // Parallel fan-out race: slow task + fast task.
  const slow: Receipt = await call("dispatch", { target: "fixture", goal: "Slow task", cwd, timeout_ms: 0 });
  const fast: Receipt = await call("dispatch", { target: "fixture", goal: "Report pid", cwd, timeout_ms: 0 });

  // Also test duplicate work IDs in works: minimum `after` wins so fast's notice is not missed.
  const firstNotice = await call("wait", {
    works: [
      { work: slow.work, after: slow.after },
      { work: fast.work, after: 999999 },
      { work: fast.work, after: fast.after },
    ],
  });
  assert.equal(firstNotice.work, fast.work);
  assert.equal(firstNotice.entry.kind, "submitted");
  assert.equal(firstNotice.cursors[fast.work], firstNotice.after);
  assert.equal(typeof firstNotice.cursors[slow.work], "number");

  // Continuing with returned cursors catches slow's completion next.
  const secondNotice = await call("wait", {
    works: [
      { work: slow.work, after: firstNotice.cursors[slow.work] },
      { work: fast.work, after: firstNotice.cursors[fast.work] },
    ],
  });
  assert.equal(secondNotice.work, slow.work);
  assert.equal(secondNotice.entry.kind, "submitted");
  assert.equal(secondNotice.entry.text, "Slow done");

  // All-settled when cursors are already past all notices.
  const settled = await call("wait", {
    works: [
      { work: slow.work, after: secondNotice.cursors[slow.work] },
      { work: fast.work, after: secondNotice.cursors[fast.work] },
    ],
  });
  assert.equal(settled.work, slow.work);
  assert.equal(settled.state, "submitted");
  assert.equal(settled.entry, undefined);
  assert.deepEqual(settled.states, { [slow.work]: "submitted", [fast.work]: "submitted" });
  assert.deepEqual(settled.cursors, secondNotice.cursors);

  // Already-ready notice returns immediately.
  const replay = await call("wait", {
    works: [
      { work: slow.work, after: settled.cursors[slow.work] },
      { work: fast.work, after: 0 },
    ],
  });
  assert.equal(replay.work, fast.work);
  assert.equal(replay.entry.kind, "submitted");

  // Timeout while watching a long-running task + a settled task returns { timeout: true, states, cursors }.
  const hanging: Receipt = await call("dispatch", { target: "fixture", goal: "Hang until killed", cwd, timeout_ms: 0 });
  const timedOut = await call("wait", {
    works: [
      { work: hanging.work, after: hanging.after },
      { work: fast.work, after: settled.cursors[fast.work] },
    ],
    timeout_ms: 80,
  });
  assert.equal(timedOut.timeout, true);
  assert.equal(timedOut.states[fast.work], "submitted");
  assert.ok(["queued", "running"].includes(timedOut.states[hanging.work]));
  assert.equal(typeof timedOut.cursors[hanging.work], "number");
  await call("cancel", { attempt: hanging.attempt });
}, 30000);

test("inline handoff context works for both MCP and mcp:none workers while keeping user goal clean at top", async () => {
  const probeWorker = join(tmpdir(), `agent-room-handoff-worker-${process.pid}-${Date.now()}.ts`);
  await writeFile(probeWorker, `
    import { createInterface } from "node:readline";
    function send(msg: object) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
    let room: { url: string; headers: { name: string; value: string }[] } | undefined;
    async function submit(text: string, files: string[] = []) {
      const res = await fetch(room!.url, {
        method: "POST",
        headers: { Authorization: room!.headers[0]!.value, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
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
        room = params.mcpServers?.[0];
        send({ id, result: { sessionId: "handoff-sess" } });
      }
      if (method === "session/prompt") {
        const prompt: string = params.prompt[0].text;
        if (prompt.startsWith("Seed long report\\n")) {
          await submit("A".repeat(2200), ["findings.md"]);
        } else if (room) {
          await submit(JSON.stringify({ prompt, hasMcp: true }));
        } else {
          send({ method: "session/update", params: { sessionId: params.sessionId, update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: JSON.stringify({ prompt, hasMcp: false }) },
          } } });
        }
        send({ id, result: { stopReason: "end_turn" } });
      }
    });
  `);
  onTestFinished(() => rm(probeWorker, { force: true }));

  const { cwd, call } = await startFlowRoom({
    "mcp-worker": { command: process.execPath, args: [probeWorker], mcp: "http" },
    "nomcp-worker": { command: process.execPath, args: [probeWorker], mcp: "none" },
  });
  await writeFile(join(cwd, "findings.md"), "# Findings\nRoot cause identified.");

  const first = await call("dispatch", { target: "mcp-worker", goal: "Seed long report", cwd });
  assert.equal(first.entry.kind, "submitted");
  const artifactId: string = first.entry.data.artifacts[0].id;

  // Handoff #1 to standard MCP worker.
  const second = await call("dispatch", {
    target: "mcp-worker",
    goal: "Verify patch on MCP worker",
    work: first.work,
  });
  assert.equal(second.entry.kind, "submitted");
  const mcpPayload = JSON.parse(second.entry.text) as { prompt: string; hasMcp: boolean };
  assert.equal(mcpPayload.hasMcp, true);
  const mcpCut = mcpPayload.prompt.search(STRIP_PROMPT_RE);
  assert.ok(mcpCut > 0, mcpPayload.prompt);
  assert.equal(mcpPayload.prompt.slice(0, mcpCut), "Verify patch on MCP worker");
  const mcpRest = mcpPayload.prompt.slice(mcpCut);
  assert.match(mcpRest, /Read work:[0-9a-f-]+ with read/);
  assert.match(mcpRest, /mcp-worker \(submitted\)/);
  assert.ok(mcpRest.includes(`${"A".repeat(2000)}… [truncated]`), "Expected 2,000-char truncated summary");
  assert.ok(!mcpRest.includes("A".repeat(2001)));
  assert.ok(mcpRest.includes(`findings.md (${artifactId})`));

  // Handoff to mcp: "none" worker on a second seeded work tree (verifies truncation + artifacts + omitted read tool hint).
  const firstNoMcp = await call("dispatch", { target: "mcp-worker", goal: "Seed long report\nfor nomcp", cwd });
  assert.equal(firstNoMcp.entry.kind, "submitted");
  const noMcpArtifactId: string = firstNoMcp.entry.data.artifacts[0].id;
  const third = await call("dispatch", {
    target: "nomcp-worker",
    goal: "Summarize without MCP tools",
    work: firstNoMcp.work,
  });
  assert.equal(third.entry.kind, "turn_ended");
  const noMcpPayload = JSON.parse(third.entry.text) as { prompt: string; hasMcp: boolean };
  assert.equal(noMcpPayload.hasMcp, false);
  const noMcpCut = noMcpPayload.prompt.search(STRIP_PROMPT_RE);
  assert.ok(noMcpCut > 0, noMcpPayload.prompt);
  assert.equal(noMcpPayload.prompt.slice(0, noMcpCut), "Summarize without MCP tools");
  const noMcpRest = noMcpPayload.prompt.slice(noMcpCut);
  assert.ok(!noMcpRest.includes("with read"), `mcp:none prompt must omit read tool hint: ${noMcpRest}`);
  assert.ok(!noMcpRest.includes("agent_room tools"));
  assert.match(noMcpRest, /mcp-worker \(submitted\)/);
  assert.ok(noMcpRest.includes(`${"A".repeat(2000)}… [truncated]`));
  assert.ok(noMcpRest.includes(`findings.md (${noMcpArtifactId})`));
}, 30000);

test("idle -> submitted promotion works for owner and boardToken, blocks non-idle/files/cross-worker, and hides attempt from worker MCP schema", async () => {
  const idleWorker = join(tmpdir(), `agent-room-idle-worker-${process.pid}-${Date.now()}.ts`);
  await writeFile(idleWorker, `
    import { createInterface } from "node:readline";
    function send(msg: object) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
    let room: { url: string; headers: { name: string; value: string }[] };
    async function mcpRpc(method: string, params: object = {}) {
      const res = await fetch(room.url, {
        method: "POST",
        headers: { Authorization: room.headers[0]!.value, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const raw = await res.text();
      const pkt = res.headers.get("content-type")?.startsWith("text/event-stream")
        ? raw.split("\\n").find(l => l.startsWith("data:"))!.slice(5) : raw;
      return JSON.parse(pkt).result;
    }
    const rl = createInterface({ input: process.stdin });
    rl.on("line", async line => {
      const { method, params, id } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      if (method === "session/new") {
        room = params.mcpServers[0];
        send({ id, result: { sessionId: "idle-sess" } });
      }
      if (method === "session/prompt") {
        const prompt: string = params.prompt[0].text;
        const token = room.headers[0]!.value.replace(/^Bearer /, "");
        const origin = new URL(room.url).origin;
        const tools = await mcpRpc("tools/list");
        const toolNames = tools.tools.map((t: { name: string }) => t.name);
        const submitTool = tools.tools.find((t: { name: string }) => t.name === "submit")!;
        const hasAttemptProp = Boolean((submitTool.inputSchema.properties as Record<string, unknown> | undefined)?.attempt);
        const hasArchiveTool = toolNames.includes("archive");

        // Also check worker API isolation for archive and cross-attempt submit.
        const archiveStatus = (await fetch(origin + "/api/archive", {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ work: "work:any" }),
        })).status;
        const crossSubmitStatus = (await fetch(origin + "/api/submit", {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ attempt: "attempt:someone-else", text: "hijack" }),
        })).status;

        const report = JSON.stringify({ hasAttemptProp, hasArchiveTool, archiveStatus, crossSubmitStatus, goal: prompt.split("\\n")[0] });
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: report },
        } } });
        send({ id, result: { stopReason: "end_turn" } });
      }
    });
  `);
  onTestFinished(() => rm(idleWorker, { force: true }));

  const { origin, cwd, token, boardToken, call } = await startFlowRoom({
    "idle-worker": { command: process.execPath, args: [idleWorker], mcp: "http" },
  });

  // Owner MCP schema DOES expose archive and submit.attempt.
  const ownerClient = new Client({ name: "owner-check", version: "1" });
  await ownerClient.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  try {
    const ownerTools = await ownerClient.listTools();
    assert.ok(ownerTools.tools.some(t => t.name === "archive"));
    const ownerSubmit = ownerTools.tools.find(t => t.name === "submit")!;
    assert.ok((ownerSubmit.inputSchema.properties as Record<string, unknown>)?.attempt);
  } finally {
    await ownerClient.close();
  }

  // Worker ends turn without calling submit -> state is "idle".
  const first = await call("dispatch", { target: "idle-worker", goal: "Produce unsubmitted answer", cwd });
  assert.equal(first.entry.kind, "turn_ended");
  assert.equal(first.state, "idle");
  const check = JSON.parse(first.entry.text);
  assert.deepEqual(check, {
    hasAttemptProp: false,
    hasArchiveTool: false,
    archiveStatus: 403,
    crossSubmitStatus: 403,
    goal: "Produce unsubmitted answer",
  });

  // Guard checks on /api/submit from non-worker callers.
  const noAttemptErr = await call("submit", { text: "missing attempt" }, 400);
  assert.match(noAttemptErr.error, /Only a worker's bound room connection/);
  await call("submit", { attempt: first.attempt, text: "with files", files: ["nope.txt"] }, 400);

  const running: Receipt = await call("dispatch", { target: "fixture", goal: "Hang until killed", cwd, timeout_ms: 0 });
  await call("submit", { attempt: running.attempt, text: "too early" }, 400);
  await call("cancel", { attempt: running.attempt });
  await call("submit", { attempt: running.attempt, text: "already cancelled" }, 400);

  // Promote idle attempt via boardToken!
  const promoted = await call("submit", { attempt: first.attempt, text: "Accepted final answer" }, 200, boardToken);
  assert.equal(promoted.kind, "submitted");
  assert.equal(promoted.text, "Accepted final answer");

  const view = await call("read", { address: first.attempt });
  assert.equal(view.attempt.state, "submitted");
  const mailbox = await call("read", { address: first.reply_to });
  assert.ok(mailbox.entries.some((e: Entry) => e.kind === "submitted" && e.text === "Accepted final answer"));

  // Promoting an already-submitted attempt fails cleanly because it is no longer idle.
  await call("submit", { attempt: first.attempt, text: "duplicate promote" }, 400, token);
}, 30000);

test("Claude permission rejection note, enriched tool trace detail (Claude & ACP), and safe /artifacts/:id headers", async () => {
  const claudeScript = join(tmpdir(), `agent-room-claude-flow-${process.pid}-${Date.now()}.ts`);
  const acpTraceScript = join(tmpdir(), `agent-room-acp-trace-${process.pid}-${Date.now()}.ts`);

  await writeFile(claudeScript, `
    import { createInterface } from "node:readline";
    let prompt = "";
    for await (const line of createInterface({ input: process.stdin })) { prompt += line; break; }
    const mcpIdx = process.argv.indexOf("--mcp-config");
    const mcpCfg = JSON.parse(process.argv[mcpIdx + 1]!);
    const url: string = mcpCfg.mcpServers.agent_room.url;
    const token = process.env.AGENT_ROOM_TOKEN!;

    async function askPerm(toolName: string, command: string) {
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "permission_prompt", arguments: { tool_name: toolName, input: { command } } },
        }),
      });
      const raw = await res.text();
      const pkt = res.headers.get("content-type")?.startsWith("text/event-stream")
        ? raw.split("\\n").find(l => l.startsWith("data:"))!.slice(5) : raw;
      return JSON.parse(JSON.parse(pkt).result.content[0].text);
    }

    const emit = (obj: unknown) => console.log(JSON.stringify(obj));
    emit({ type: "system", subtype: "init", session_id: "claude-flow-1", model: "sonnet" });
    const firstPerm = await askPerm("Bash", "rm -rf build");
    const secondPerm = await askPerm("Bash", "git push --force");
    const hugeInput = { command: "echo " + "x".repeat(1500) };
    emit({ type: "assistant", message: { content: [
      { type: "tool_use", id: "ct1", name: "Bash", input: hugeInput },
    ] } });
    emit({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "ct1", is_error: true, content: [{ type: "text", text: "ERR: " + "y".repeat(1500) }] },
    ] } });
    const summary = JSON.stringify({ firstPerm, secondPerm });
    emit({ type: "assistant", message: { content: [{ type: "text", text: summary }] } });
    emit({ type: "result", subtype: "success", stop_reason: "end_turn", result: summary });
  `);

  await writeFile(acpTraceScript, `
    import { createInterface } from "node:readline";
    function send(msg: object) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n"); }
    let room: { url: string; headers: { name: string; value: string }[] };
    async function submit(text: string, files: string[]) {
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
        room = params.mcpServers[0];
        send({ id, result: { sessionId: "acp-trace-sess" } });
      }
      if (method === "session/prompt") {
        const update1 = {
          sessionUpdate: "tool_call",
          toolCallId: "at1",
          name: "edit_file",
          kind: "edit",
          title: "Editing app.ts",
          status: "in_progress",
          rawInput: { path: "src/app.ts", flag: true },
        };
        // Duplicate notification must be deduplicated.
        send({ method: "session/update", params: { sessionId: params.sessionId, update: update1 } });
        send({ method: "session/update", params: { sessionId: params.sessionId, update: update1 } });
        // Update with diff + long output gets traced with capped detail.
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "at1",
          status: "completed",
          content: [
            { type: "diff", path: "src/app.ts", oldText: "const a = 1;", newText: "const a = 2;" },
            { type: "content", content: { type: "text", text: "Z".repeat(1400) } },
          ],
        } } });
        await submit("Artifacts ready", ["pic.png", "photo.JPG", "anim.webp", "clip.gif", "notes.md", "page.html", "patch.diff", "data.bin"]);
        send({ id, result: { stopReason: "end_turn" } });
      }
    });
  `);

  onTestFinished(async () => {
    await rm(claudeScript, { force: true });
    await rm(acpTraceScript, { force: true });
  });

  const { origin, cwd, token, call, readSseChunk } = await startFlowRoom({
    "claude-perm": { driver: "claude", command: process.execPath, args: [claudeScript] },
    "acp-trace": { command: process.execPath, args: [acpTraceScript], mcp: "http" },
  });

  // 1. Test Claude permission rejection without note and with steering note.
  const claudeReceipt: Receipt = await call("dispatch", {
    target: "claude-perm",
    goal: "Run commands",
    cwd,
    permissions: "ask",
    timeout_ms: 0,
  });
  const perm1 = await call("wait", { work: claudeReceipt.work, after: claudeReceipt.after });
  assert.equal(perm1.entry.kind, "needs_input");
  await call("answer", { interaction: perm1.entry.data.interaction, answer: { option: "deny", note: "   " } });

  const perm2 = await call("wait", { work: claudeReceipt.work, after: perm1.after });
  assert.equal(perm2.entry.kind, "needs_input");
  await call("answer", {
    interaction: perm2.entry.data.interaction,
    answer: { option: "deny", note: "  Use clean dist/ target instead  " },
  });

  const claudeEnd = await call("wait", { work: claudeReceipt.work, after: perm2.after });
  assert.equal(claudeEnd.entry.kind, "turn_ended");
  assert.deepEqual(JSON.parse(claudeEnd.entry.text), {
    firstPerm: { behavior: "deny", message: "Declined by user" },
    secondPerm: { behavior: "deny", message: "Declined by user: Use clean dist/ target instead" },
  });

  const claudeTraces = (await readSseChunk(`/events/${encodeURIComponent(claudeReceipt.attempt)}`)).filter(e => e.event === "tool");
  const claudeStart = claudeTraces.find(e => e.data.id === "ct1" && e.data.status === "in_progress");
  assert.ok(claudeStart?.data.detail);
  assert.ok(claudeStart.data.detail.length <= 1200);
  assert.ok(claudeStart.data.detail.includes('"command"'));
  const claudeFail = claudeTraces.find(e => e.data.id === "ct1" && e.data.status === "failed");
  assert.ok(claudeFail?.data.detail);
  assert.ok(claudeFail.data.detail.length <= 1200);
  assert.ok(claudeFail.data.detail.startsWith("ERR: yyy"));

  // 2. Test ACP tool trace detail + deduplication + safe artifact preview headers.
  const files: Array<[string, string, string]> = [
    ["pic.png", "PNGDATA", "image/png"],
    ["photo.JPG", "JPGDATA", "image/jpeg"],
    ["anim.webp", "WEBPDATA", "image/webp"],
    ["clip.gif", "GIFDATA", "image/gif"],
    ["notes.md", "# Title", "text/plain; charset=utf-8"],
    ["page.html", "<script>alert(1)</script>", "text/plain; charset=utf-8"],
    ["patch.diff", "--- a\n+++ b", "text/plain; charset=utf-8"],
    ["data.bin", "\x00\x01\x02", "application/octet-stream"],
  ];
  for (const [name, content] of files) await writeFile(join(cwd, name), content);

  const acpRun = await call("dispatch", { target: "acp-trace", goal: "Trace and attach", cwd });
  assert.equal(acpRun.entry.kind, "submitted");

  const acpTools = (await readSseChunk(`/events/${encodeURIComponent(acpRun.attempt)}`)).filter(e => e.event === "tool");
  assert.equal(acpTools.length, 2, `Expected deduplicated initial tool_call + 1 update, got: ${JSON.stringify(acpTools)}`);
  assert.equal(acpTools[0]!.data.id, "at1");
  assert.equal(acpTools[0]!.data.name, "edit_file");
  assert.equal(acpTools[0]!.data.kind, "edit");
  assert.ok(acpTools[0]!.data.detail.includes('"src/app.ts"'));
  assert.equal(acpTools[1]!.data.status, "completed");
  assert.ok(acpTools[1]!.data.detail.includes("+++ src/app.ts"));
  assert.ok(acpTools[1]!.data.detail.length <= 1200);

  const artifacts = acpRun.entry.data.artifacts as Array<{ id: string; filename: string }>;
  for (const [filename, expectedBody, expectedMime] of files) {
    const meta = artifacts.find(a => a.filename === filename);
    assert.ok(meta, `Missing artifact ${filename}`);
    const res = await fetch(`${origin}/artifacts/${encodeURIComponent(meta.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), expectedMime, `Wrong MIME for ${filename}`);
    assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await res.text(), expectedBody);
  }
}, 30000);
