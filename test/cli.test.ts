import { test, expect, onTestFinished } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface as createLineReader } from "node:readline";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const cli = join(import.meta.dir, "../src/cli.ts");

interface RecordedCall {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: any;
}

interface SseChannel {
  send(event: string, data: unknown, id?: number): void;
  close(): void;
}

async function startMockDaemon() {
  const root = await mkdtemp(join(tmpdir(), "agent-room-cli-test-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  const binDir = join(root, "bin");
  const browserLog = join(root, "browser.log");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(join(home, "token"), "owner-test-token\n", { mode: 0o600 });

  for (const opener of ["xdg-open", "open"]) {
    const p = join(binDir, opener);
    await writeFile(p, `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> "${browserLog}"\n`, { mode: 0o755 });
  }

  const calls: RecordedCall[] = [];
  const sseChannels = new Map<string, Set<SseChannel>>();
  const liveInteractions = new Map<string, { kind: string; question: string; details: Record<string, unknown> }>();
  let healthResponse: Record<string, unknown> | null = null;
  let apiHandler: (op: string, body: any, req: Request) => unknown | Promise<unknown> = (op, body) => ({ ok: true, op, body });
  let onSseConnect: ((attemptId: string, ch: SseChannel) => void) | undefined;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const headers = Object.fromEntries(req.headers.entries());
      let body: any = undefined;
      if (req.method === "POST") {
        const raw = await req.text();
        body = raw ? JSON.parse(raw) : {};
      }
      calls.push({ method: req.method, path: url.pathname, search: url.search, headers, body });

      if (req.method === "GET" && url.pathname === "/health") {
        if (!healthResponse) return new Response("stopped", { status: 503 });
        return Response.json({
          ok: true,
          pid: 4242,
          port: Number(url.port),
          home,
          startedAt: "2026-12-22T00:00:00.000Z",
          activeWorkers: 1,
          warmWorkers: 2,
          draining: false,
          sharedMcps: 3,
          ...healthResponse,
        });
      }

      if (req.headers.get("authorization") !== "Bearer owner-test-token") {
        return Response.json({ error: "Agent Room credential required" }, { status: 401 });
      }

      if (url.pathname === "/board/link" && req.method === "POST") {
        const dir = body?.cwd ?? req.headers.get("x-agent-room-cwd");
        const suffix = dir ? `?cwd=${encodeURIComponent(dir)}` : "";
        return Response.json({ url: `${url.origin}/${suffix}` });
      }

      if (url.pathname === "/admin/shutdown" && req.method === "POST") {
        healthResponse = null;
        return Response.json({ ok: true });
      }

      if (url.pathname.startsWith("/events/") && req.method === "GET") {
        const attemptId = decodeURIComponent(url.pathname.slice("/events/".length));
        let channel!: SseChannel;
        const stream = new ReadableStream<string>({
          start(controller) {
            channel = {
              send(event, data, id) {
                const prefix = id !== undefined ? `id: ${id}\n` : "";
                controller.enqueue(`${prefix}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
              },
              close() {
                try { controller.close(); } catch {}
              },
            };
            let set = sseChannels.get(attemptId);
            if (!set) {
              set = new Set();
              sseChannels.set(attemptId, set);
            }
            set.add(channel);
            onSseConnect?.(attemptId, channel);
          },
          cancel() {
            sseChannels.get(attemptId)?.delete(channel);
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
      }

      if (url.pathname.startsWith("/api/") && req.method === "POST") {
        const op = url.pathname.slice("/api/".length);
        if (op === "interaction") {
          const item = liveInteractions.get(body.interaction);
          if (!item) return Response.json({ error: "Interaction is already resolved or disconnected" }, { status: 400 });
          return Response.json(item);
        }
        try {
          const out = await apiHandler(op, body, req);
          return Response.json(out);
        } catch (err) {
          const status = (err as { status?: number }).status ?? 400;
          return Response.json({ error: (err as Error).message }, { status });
        }
      }

      return Response.json({ error: "Unknown route" }, { status: 404 });
    },
  });

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    AGENT_ROOM_HOME: home,
    AGENT_ROOM_PORT: String(server.port),
    AGENT_ROOM_NO_AUTOSTART: "1",
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };
  delete env.AGENT_ROOM_TOKEN;

  onTestFinished(async () => {
    for (const set of sseChannels.values()) for (const ch of set) ch.close();
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  });

  async function runPiped(args: string[], runCwd = cwd) {
    const proc = Bun.spawn([process.execPath, cli, ...args], {
      cwd: runCwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { status, stdout, stderr };
  }

  async function spawnTty(args: string[], options: { cwd?: string; nonTtyStdin?: boolean } = {}) {
    const errFile = join(root, `stderr-${Math.random().toString(36).slice(2)}.log`);
    await writeFile(errFile, "");
    let stdout = "";
    const stdinRedirect = options.nonTtyStdin ? " </dev/null" : "";
    const script = `stty -echo 2>/dev/null || true; exec "$@"${stdinRedirect} 2>"$AR_TEST_STDERR"`;
    const proc = Bun.spawn(["bash", "-c", script, "_", process.execPath, cli, ...args], {
      cwd: options.cwd ?? cwd,
      env: { ...env, AR_TEST_STDERR: errFile },
      terminal: {
        cols: 120,
        rows: 32,
        data(_term, chunk) {
          stdout += new TextDecoder().decode(chunk);
        },
      },
    });
    const readStderr = () => (existsSync(errFile) ? readFileSync(errFile, "utf8") : "");
    async function waitForStderr(substring: string, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const cur = readStderr();
        if (cur.includes(substring)) return cur;
        if (proc.exitCode !== null) break;
        await Bun.sleep(10);
      }
      throw new Error(`Timed out waiting for stderr ${JSON.stringify(substring)}; got:\n${readStderr()}\nstdout:\n${stdout}`);
    }
    async function waitForStdout(substring: string, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (stdout.includes(substring)) return stdout;
        if (proc.exitCode !== null) break;
        await Bun.sleep(10);
      }
      throw new Error(`Timed out waiting for stdout ${JSON.stringify(substring)}; got:\n${stdout}\nstderr:\n${readStderr()}`);
    }
    async function finish() {
      const code = await proc.exited;
      proc.terminal!.close();
      return {
        code,
        stdout: stdout.replace(/\r\n/g, "\n"),
        stderr: readStderr().replace(/\r\n/g, "\n"),
      };
    }
    return {
      proc,
      write(line: string) { proc.terminal!.write(line); },
      readStderr,
      waitForStderr,
      waitForStdout,
      finish,
    };
  }

  return {
    root,
    home,
    cwd,
    port: server.port,
    browserLog,
    calls,
    liveInteractions,
    setHealth(h: Record<string, unknown> | null) { healthResponse = h; },
    setApi(fn: typeof apiHandler) { apiHandler = fn; },
    setOnSse(fn: typeof onSseConnect) { onSseConnect = fn; },
    runPiped,
    spawnTty,
  };
}

test("help lists new commands and flags, and subcommand --help prints usage", async () => {
  const { runPiped } = await startMockDaemon();
  for (const args of [["--help"], ["help"], ["dispatch", "--help"]]) {
    const res = await runPiped(args);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("agent-room wait WORK [WORK ...]");
    expect(res.stdout).toContain("agent-room accept ATTEMPT [TEXT]");
    expect(res.stdout).toContain("agent-room archive WORK");
    expect(res.stdout).toContain("--cleanup-worktree");
    expect(res.stdout).toContain("agent-room unarchive WORK");
    expect(res.stdout).toContain("--worktree");
    expect(res.stdout).toContain("--details");
    expect(res.stdout).toContain("agent-room answer INPUT JSON|CHOICE [--timeout MS]");
    expect(res.stdout).toContain("agent-room post ADDRESS MESSAGE [--timeout MS]");
    expect(res.stdout).toContain("agent-room resume ATTEMPT PROMPT [--timeout MS]");
    expect(res.stdout).toContain("--no-live");
    expect(res.stdout).toContain("--no-prompt");
    expect(res.stdout).toContain("--json");
    expect(res.stdout).toContain("agent-room board [--cwd DIR]");
  }
});

test("board forwards default or explicit --cwd, respects --json/--no-open, and opens browser only on TTY", async () => {
  const daemon = await startMockDaemon();
  daemon.setHealth({});
  const subDir = join(daemon.cwd, "nested");
  await mkdir(subDir);

  // 1. Non-TTY default cwd: prints plain URL, does not launch browser.
  const piped = await daemon.runPiped(["board"]);
  expect(piped.status).toBe(0);
  expect(piped.stdout.trim()).toBe(`http://127.0.0.1:${daemon.port}/?cwd=${encodeURIComponent(daemon.cwd)}`);
  expect(daemon.calls.at(-1)?.body).toEqual({ cwd: daemon.cwd });
  expect(existsSync(daemon.browserLog)).toBe(false);

  // 2. Explicit --cwd DIR and --json.
  const withCwdJson = await daemon.runPiped(["board", "--cwd", "nested", "--json"]);
  expect(withCwdJson.status).toBe(0);
  expect(JSON.parse(withCwdJson.stdout)).toEqual({
    url: `http://127.0.0.1:${daemon.port}/?cwd=${encodeURIComponent(resolve(subDir))}`,
  });
  expect(daemon.calls.at(-1)?.body).toEqual({ cwd: resolve(subDir) });

  // 3. TTY with --no-open does not invoke browser opener; TTY without --no-open invokes opener.
  const ttyNoOpen = await daemon.spawnTty(["board", "--no-open"]);
  expect((await ttyNoOpen.finish()).code).toBe(0);
  expect(existsSync(daemon.browserLog)).toBe(false);

  const ttyOpen = await daemon.spawnTty(["board"]);
  expect((await ttyOpen.finish()).code).toBe(0);
  for (let i = 0; i < 40 && !existsSync(daemon.browserLog); i++) await Bun.sleep(15);
  expect((await readFile(daemon.browserLog, "utf8")).trim()).toBe(
    `http://127.0.0.1:${daemon.port}/?cwd=${encodeURIComponent(daemon.cwd)}`,
  );
});

test("multi-work wait, archive/unarchive, accept, and answer with rejection note preserve wire contracts", async () => {
  const daemon = await startMockDaemon();
  daemon.setHealth({});

  daemon.setApi((op, body) => {
    if (op === "wait") {
      if (body.works) {
        return {
          work: body.works[1].work,
          after: 19,
          state: "submitted",
          entry: { cursor: 19, work: body.works[1].work, attempt: "attempt:2", room: "room:1", recipient: "local", kind: "submitted", text: "Second won", data: {}, time: "" },
          cursors: { "work:1": 7, "work:2": 19 },
        };
      }
      return { work: body.work, after: 11, state: "submitted" };
    }
    if (op === "archive") return { work: body.work, archived: body.archived };
    if (op === "read") {
      if (body.address === "attempt:empty") return { after: 1, entries: [] };
      return {
        after: 4,
        entries: [
          { cursor: 2, kind: "turn_ended", text: "Old draft", data: {} },
          { cursor: 4, kind: "turn_ended", text: "Final unsubmitted summary", data: { stopReason: "end_turn" } },
        ],
      };
    }
    if (op === "submit") return { cursor: 5, work: "work:acc", attempt: body.attempt, kind: "submitted", text: body.text };
    if (op === "answer") return { cursor: 8, kind: "answered", data: { interaction: body.interaction, answer: body.answer } };
    throw new Error(`Unexpected op ${op}`);
  });

  // Single-work wait keeps exact legacy payload shape { work, after, timeout_ms }.
  const singleWait = await daemon.runPiped(["wait", "work:1", "--after", "7", "--timeout", "1500"]);
  expect(singleWait.status).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({ work: "work:1", after: 7, timeout_ms: 1500 });
  expect(JSON.parse(singleWait.stdout)).toEqual({ work: "work:1", after: 11, state: "submitted" });

  // Multi-work wait sends { works: [{ work, after }, ...], timeout_ms }.
  const multiWait = await daemon.runPiped(["wait", "work:1", "work:2", "--after", "7", "--timeout", "2500"]);
  expect(multiWait.status).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({
    works: [{ work: "work:1", after: 7 }, { work: "work:2", after: 7 }],
    timeout_ms: 2500,
  });
  expect(JSON.parse(multiWait.stdout).cursors).toEqual({ "work:1": 7, "work:2": 19 });

  // TTY multi-work wait prints readable summary; TTY --json restores JSON.
  const ttyWait = await (await daemon.spawnTty(["wait", "work:1", "work:2"])).finish();
  expect(ttyWait.code).toBe(0);
  expect(ttyWait.stdout).toContain("[submitted] work:2 (submitted) · after 19");
  expect(ttyWait.stdout).toContain("Second won");
  expect(ttyWait.stdout).toContain("cursors: work:1=7, work:2=19");

  const ttyWaitJson = await (await daemon.spawnTty(["wait", "work:1", "--json"])).finish();
  expect(JSON.parse(ttyWaitJson.stdout)).toEqual({ work: "work:1", after: 11, state: "submitted" });

  // Archive & unarchive.
  const arch = await daemon.runPiped(["archive", "work:9"]);
  expect(arch.status).toBe(0);
  expect(daemon.calls.at(-1)?.path).toBe("/api/archive");
  expect(daemon.calls.at(-1)?.body).toEqual({ work: "work:9", archived: true });
  expect(JSON.parse(arch.stdout)).toEqual({ work: "work:9", archived: true });

  const ttyUnarch = await (await daemon.spawnTty(["unarchive", "work:9"])).finish();
  expect(ttyUnarch.code).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({ work: "work:9", archived: false });
  expect(ttyUnarch.stdout.trim()).toBe("Unarchived work:9");

  // accept without TEXT reads latest turn_ended text and submits; accept with TEXT submits directly.
  const beforeAcceptCount = daemon.calls.length;
  const acceptedAuto = await daemon.runPiped(["accept", "attempt:idle-1"]);
  expect(acceptedAuto.status).toBe(0);
  const acceptCalls = daemon.calls.slice(beforeAcceptCount);
  expect(acceptCalls.map(c => c.path)).toEqual(["/api/read", "/api/submit"]);
  expect(acceptCalls[0]?.body).toEqual({ address: "attempt:idle-1" });
  expect(acceptCalls[1]?.body).toEqual({ attempt: "attempt:idle-1", text: "Final unsubmitted summary" });

  const beforeExplicitCount = daemon.calls.length;
  const acceptedExplicit = await (await daemon.spawnTty(["accept", "attempt:idle-1", "Custom", "promoted", "answer"])).finish();
  expect(acceptedExplicit.code).toBe(0);
  expect(daemon.calls.slice(beforeExplicitCount).map(c => c.path)).toEqual(["/api/submit"]);
  expect(daemon.calls.at(-1)?.body).toEqual({ attempt: "attempt:idle-1", text: "Custom promoted answer" });
  expect(acceptedExplicit.stdout).toContain("[submitted] attempt:idle-1");
  expect(acceptedExplicit.stdout).toContain("Custom promoted answer");

  const emptyAccept = await daemon.runPiped(["accept", "attempt:empty"]);
  expect(emptyAccept.status).toBe(1);
  expect(emptyAccept.stderr).toContain("No unsubmitted turn_ended reply found");

  // answer: plain choice, rejection option with ": note", and raw JSON object.
  expect((await daemon.runPiped(["answer", "input:1", "once"])).status).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({ interaction: "input:1", answer: { option: "once", value: "once" } });

  expect((await daemon.runPiped(["answer", "input:2", "no: use test db"])).status).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({
    interaction: "input:2",
    answer: { option: "no", note: "use test db", value: "no: use test db" },
  });

  expect((await daemon.runPiped(["answer", "input:3", '{"option":"deny","note":"read-only"}'])).status).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({
    interaction: "input:3",
    answer: { option: "deny", note: "read-only" },
  });
});

test("status, stop, and logs preserve non-TTY JSON and support --json on TTY alongside readable TTY summaries", async () => {
  const daemon = await startMockDaemon();
  await writeFile(join(daemon.home, "daemon.log"), "line-1\nline-2\nline-3\n");

  // Stopped status: exit code 1, JSON on pipe or TTY --json, human summary on TTY.
  const stoppedPiped = await daemon.runPiped(["status"]);
  expect(stoppedPiped.status).toBe(1);
  expect(JSON.parse(stoppedPiped.stdout).running).toBe(false);

  const stoppedTty = await (await daemon.spawnTty(["status"])).finish();
  expect(stoppedTty.code).toBe(1);
  expect(stoppedTty.stdout).toContain("Agent Room stopped");

  // Running status: TTY summary vs TTY --json.
  daemon.setHealth({ activeWorkers: 2, warmWorkers: 1, sharedMcps: 4 });
  const runningTty = await (await daemon.spawnTty(["status"])).finish();
  expect(runningTty.code).toBe(0);
  expect(runningTty.stdout).toContain("Agent Room running (pid 4242)");
  expect(runningTty.stdout).toContain("2 active, 1 warm");

  const runningTtyJson = await (await daemon.spawnTty(["status", "--json"])).finish();
  expect(runningTtyJson.code).toBe(0);
  expect(JSON.parse(runningTtyJson.stdout)).toMatchObject({ running: true, pid: 4242, activeWorkers: 2 });

  // logs: raw lines by default, structured JSON when --json is passed.
  const rawLogs = await daemon.runPiped(["logs", "-n", "2"]);
  expect(rawLogs.status).toBe(0);
  expect(rawLogs.stdout).toBe("line-2\nline-3\n");

  const jsonLogs = await daemon.runPiped(["logs", "-n", "2", "--json"]);
  expect(jsonLogs.status).toBe(0);
  expect(JSON.parse(jsonLogs.stdout).lines).toEqual(["line-2", "line-3"]);

  // stop on TTY prints readable confirmation.
  const stoppedCmd = await (await daemon.spawnTty(["stop"])).finish();
  expect(stoppedCmd.code).toBe(0);
  expect(stoppedCmd.stdout).toContain("Stopped Agent Room (pid 4242).");
});

test("interactive TTY dispatch streams prose to stdout, status to stderr, and handles permission, question, and flat form prompts", async () => {
  const daemon = await startMockDaemon();
  daemon.setHealth({});

  const receipt = {
    work: "work:live-1",
    attempt: "attempt:live-1",
    room: "room:live-1",
    reply_to: "local",
    after: 1,
    state: "queued",
    delivery: "inbox",
    request_key: "k1",
  };
  const answers: Array<{ interaction: string; answer: unknown }> = [];
  let activeSse: SseChannel | undefined;

  daemon.setApi((op, body) => {
    if (op === "dispatch") return receipt;
    if (op === "answer") {
      answers.push(body);
      daemon.liveInteractions.delete(body.interaction);
      if (body.interaction === "input:perm-1") {
        activeSse?.send("answered", { interaction: "input:perm-1" });
        daemon.liveInteractions.set("input:q-1", {
          kind: "question",
          question: "Which target DB?",
          details: { choices: ["sqlite", "postgres"] },
        });
        activeSse?.send("needs_input", {
          interaction: "input:q-1",
          kind: "question",
          text: "Which target DB?",
          choices: ["sqlite", "postgres"],
        });
      } else if (body.interaction === "input:q-1") {
        activeSse?.send("answered", { interaction: "input:q-1" });
        const schema = {
          type: "object",
          required: ["service", "port", "tls", "env"],
          properties: {
            service: { type: "string", title: "Service name" },
            port: { type: "integer", title: "Port" },
            tls: { type: "boolean", title: "Enable TLS" },
            env: { type: "string", title: "Environment", enum: ["dev", "staging", "prod"] },
          },
        };
        daemon.liveInteractions.set("input:form-1", {
          kind: "form",
          question: "Configure deployment",
          details: { schema },
        });
        activeSse?.send("needs_input", {
          interaction: "input:form-1",
          kind: "form",
          text: "Configure deployment",
          schema,
        });
      } else if (body.interaction === "input:form-1") {
        activeSse?.send("answered", { interaction: "input:form-1" });
        activeSse?.send("text", "All done.");
        activeSse?.send("submitted", {
          text: "Checking repo...\nAll done.",
          artifacts: [{ id: "artifact:1", filename: "report.md", digest: "abc", size: 42 }],
        });
      }
      return { ok: true };
    }
    throw new Error(`Unexpected op ${op}`);
  });

  daemon.setOnSse((attemptId, ch) => {
    if (attemptId !== receipt.attempt) return;
    activeSse = ch;
    ch.send("session", { attempt: attemptId, state: "running", cwd: daemon.cwd });
    ch.send("prompt", "Audit deployment");
    ch.send("thought", "Inspecting ");
    ch.send("thought", "files");
    ch.send("tool", { id: "t1", name: "Read" });
    ch.send("plan", [{ status: "in_progress", content: "Verify config" }]);
    ch.send("text", "Checking repo...\n");
    const options = [
      { optionId: "once", name: "Allow once", kind: "allow_once" },
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ];
    daemon.liveInteractions.set("input:perm-1", {
      kind: "permission",
      question: "Run destructive migration?",
      details: { options },
    });
    ch.send("needs_input", {
      interaction: "input:perm-1",
      kind: "permission",
      text: "Run destructive migration?",
      options,
    });
  });

  const session = await daemon.spawnTty(["dispatch", "fixture", "Audit deployment"]);

  // 1. Permission prompt: select option 2 with ": use test db" rejection note.
  await session.waitForStderr('Choice [1-2] (optional ": note" when rejecting): ');
  session.write("2: use test db\n");

  // 2. Question prompt with choices: enter custom answer instead of 1..2.
  await session.waitForStderr("Choice [1-2] or custom answer: ");
  session.write("duckdb-local\n");

  // 3. Flat form prompt: string, integer, boolean, enum (by number).
  await session.waitForStderr("Service name: ");
  session.write("billing-api\n");
  await session.waitForStderr("Port: ");
  session.write("8080\n");
  await session.waitForStderr("Enable TLS [y/n]: ");
  session.write("yes\n");
  await session.waitForStderr("env [1-3]: ");
  session.write("2\n");

  const done = await session.finish();
  expect(done.code).toBe(0);

  // Verify answers sent to daemon.
  expect(answers).toEqual([
    { interaction: "input:perm-1", answer: { option: "no", note: "use test db" } },
    { interaction: "input:q-1", answer: { value: "duckdb-local" } },
    { interaction: "input:form-1", answer: { service: "billing-api", port: 8080, tls: true, env: "staging" } },
  ]);

  // Verify stdout is strictly clean prose (no Thinking, Tool, [plan], prompts, or footer).
  expect(done.stdout).toBe("Checking repo...\nAll done.\n");

  // Verify stderr received header, coalesced Thinking…, Tool, [plan], prompts, and submitted footer + artifact.
  expect(done.stderr).toContain("[attempt:live-1] fixture · work:live-1 (Ctrl-C detaches; worker continues)");
  expect(done.stderr.match(/Thinking…/g)?.length).toBe(1);
  expect(done.stderr).toContain("Tool: Read");
  expect(done.stderr).toContain("[plan] Verify config");
  expect(done.stderr).toContain("[1] Allow once (once)");
  expect(done.stderr).toContain("[2] Reject (no)");
  expect(done.stderr).toContain("[submitted] attempt:live-1 · work:live-1");
  expect(done.stderr).toContain("artifact: report.md (artifact:1)");
});

test("dispatch preserves non-TTY/--json output, supports --no-live and --no-prompt, and shows post/accept hints on turn_ended", async () => {
  const daemon = await startMockDaemon();
  daemon.setHealth({});

  const receipt = {
    work: "work:quiet-1",
    attempt: "attempt:quiet-1",
    room: "room:quiet-1",
    reply_to: "local",
    after: 2,
    state: "queued",
    delivery: "inbox",
    request_key: "k2",
  };

  // 1. Non-TTY dispatch keeps exact legacy /api/wait + merged JSON output without opening /events.
  daemon.setApi(op => {
    if (op === "dispatch") return receipt;
    if (op === "wait") {
      return {
        work: receipt.work,
        after: 5,
        state: "submitted",
        entry: { cursor: 5, kind: "submitted", text: "JSON result", data: {} },
      };
    }
    throw new Error(`Unexpected op ${op}`);
  });
  const piped = await daemon.runPiped(["dispatch", "fixture", "Run in script"]);
  expect(piped.status).toBe(0);
  expect(JSON.parse(piped.stdout)).toMatchObject({ attempt: "attempt:quiet-1", work: "work:quiet-1", after: 5, state: "submitted" });
  expect(daemon.calls.some(c => c.path.startsWith("/events/"))).toBe(false);

  // 2. TTY --no-live with turn_ended prints reply prose to stdout and post/accept recovery hints on stderr.
  daemon.calls.length = 0;
  daemon.setApi(op => {
    if (op === "dispatch") return receipt;
    if (op === "wait") {
      return {
        work: receipt.work,
        after: 6,
        state: "idle",
        entry: { cursor: 6, kind: "turn_ended", text: "Draft answer without submit", data: { stopReason: "end_turn" } },
      };
    }
    throw new Error(`Unexpected op ${op}`);
  });
  const noLive = await (await daemon.spawnTty(["dispatch", "fixture", "Draft reply", "--no-live"])).finish();
  expect(noLive.code).toBe(0);
  expect(daemon.calls.some(c => c.path.startsWith("/events/"))).toBe(false);
  expect(noLive.stdout).toBe("Draft answer without submit\n");
  expect(noLive.stderr).toContain("[turn_ended] attempt:quiet-1 · work:quiet-1 (end_turn)");
  expect(noLive.stderr).toContain("agent-room post attempt:quiet-1");
  expect(noLive.stderr).toContain("agent-room accept attempt:quiet-1");

  // 3. TTY --no-prompt stops waiting on needs_input and prints actionable answer + wait commands.
  daemon.setApi(op => {
    if (op === "dispatch") return receipt;
    if (op === "wait") {
      return {
        work: receipt.work,
        after: 9,
        state: "needs_input",
        entry: {
          cursor: 9,
          kind: "needs_input",
          text: "Approve shell?",
          data: { interaction: "input:np-1", kind: "permission", options: [{ optionId: "once", name: "Allow once" }] },
        },
      };
    }
    throw new Error(`Unexpected op ${op}`);
  });
  daemon.liveInteractions.set("input:np-1", {
    kind: "permission",
    question: "Approve shell?",
    details: { options: [{ optionId: "once", name: "Allow once" }] },
  });
  daemon.setOnSse((_id, ch) => {
    ch.send("needs_input", {
      interaction: "input:np-1",
      kind: "permission",
      text: "Approve shell?",
      options: [{ optionId: "once", name: "Allow once" }],
    });
  });
  const noPrompt = await (await daemon.spawnTty(["dispatch", "fixture", "Needs approval", "--no-prompt"])).finish();
  expect(noPrompt.code).toBe(0);
  expect(noPrompt.stderr).toContain("agent-room answer input:np-1 once");
  expect(noPrompt.stderr).toContain("agent-room wait work:quiet-1 --after 9");

  // 4. TTY stdout with non-TTY stdin (e.g. "</dev/null") also stops waiting cleanly without hanging.
  const nonTtyStdin = await (await daemon.spawnTty(["dispatch", "fixture", "Needs approval"], { nonTtyStdin: true })).finish();
  expect(nonTtyStdin.code).toBe(0);
  expect(nonTtyStdin.stderr).toContain("agent-room answer input:np-1 once");
});

test("join skips already-answered historical needs_input, prompts inline for live needs_input, and honors --no-prompt", async () => {
  const daemon = await startMockDaemon();
  daemon.setHealth({});

  const answers: unknown[] = [];
  let joinChannel: SseChannel | undefined;

  // Only input:live-form is registered in liveInteractions; input:historical-perm is already resolved (400 on /api/interaction).
  const nestedSchema = { type: "object", properties: { filter: { type: "object", properties: { env: { type: "string" } } } } };
  daemon.liveInteractions.set("input:live-form", {
    kind: "form",
    question: "Provide nested filter JSON",
    details: { schema: nestedSchema },
  });

  daemon.setApi((op, body) => {
    if (op === "answer") {
      answers.push(body);
      daemon.liveInteractions.delete(body.interaction);
      joinChannel?.send("answered", { interaction: body.interaction });
      joinChannel?.send("submitted", { text: "Joined completion" });
      return { ok: true };
    }
    throw new Error(`Unexpected op ${op}`);
  });

  daemon.setOnSse((_id, ch) => {
    joinChannel = ch;
    ch.send("session", { attempt: "attempt:j1", state: "needs_input", cwd: daemon.cwd });
    ch.send("needs_input", {
      interaction: "input:historical-perm",
      kind: "permission",
      text: "Old permission already answered",
      options: [{ optionId: "once", name: "Allow once" }],
    });
    ch.send("answered", { interaction: "input:historical-perm" });
    ch.send("needs_input", {
      interaction: "input:live-form",
      kind: "form",
      text: "Provide nested filter JSON",
      schema: nestedSchema,
    });
  });

  // 1. Interactive join skips historical permission prompt, prompts for live nested JSON form, and detaches cleanly on SIGINT.
  const joined = await daemon.spawnTty(["join", "attempt:j1"]);
  await joined.waitForStderr("JSON object: ");
  expect(joined.readStderr()).not.toContain("Old permission already answered");
  expect(joined.readStderr()).toContain("[form] Provide nested filter JSON");

  joined.write('{"filter":{"env":"prod"}}\n');
  await joined.waitForStdout("[submitted]");
  joined.proc.kill("SIGINT");
  const joinedDone = await joined.finish();
  expect(joinedDone.code).toBe(0);
  expect(answers).toEqual([{ interaction: "input:live-form", answer: { filter: { env: "prod" } } }]);
  expect(joinedDone.stdout).toContain("[permission] input:historical-perm: Old permission already answered");
  expect(joinedDone.stdout).toContain("[answered] input:live-form");

  // 2. join --no-prompt never prompts even when an interaction is live.
  daemon.liveInteractions.set("input:live-form", {
    kind: "form",
    question: "Provide nested filter JSON",
    details: { schema: nestedSchema },
  });
  const joinedNoPrompt = await daemon.spawnTty(["join", "attempt:j1", "--no-prompt"]);
  await joinedNoPrompt.waitForStdout("[form] input:live-form: Provide nested filter JSON");
  joinedNoPrompt.proc.kill("SIGINT");
  const noPromptDone = await joinedNoPrompt.finish();
  expect(noPromptDone.code).toBe(0);
  expect(noPromptDone.stderr).toBe("");
});

test("stdio MCP context pins room for anonymous hosts, switches cleanly, and isolates OpenCode/Claude sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-room-stdio-sticky-"));
  const home = join(root, "room");
  const cwd = join(root, "repo");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(join(root, ".config/opencode"), { recursive: true });
  await mkdir(join(root, ".gemini/config"), { recursive: true });
  await writeFile(join(root, ".gemini/config/mcp_config.json"), "");
  await writeFile(join(root, ".config/opencode/opencode.jsonc"), JSON.stringify({
    mcp: {
      servers: {
        notebook: { type: "local", command: [process.execPath, join(import.meta.dir, "fixture-mcp.ts")] },
      },
    },
  }));
  await writeFile(join(home, "profiles.json"), JSON.stringify({
    fixture: { command: process.execPath, args: [join(import.meta.dir, "fixture-acp.ts")] },
  }));

  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>(r => socket.close(() => r()));

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: root,
    XDG_CONFIG_HOME: join(root, ".config"),
    AGENT_ROOM_HOME: home,
    AGENT_ROOM_PORT: String(port),
  };
  for (const key of [
    "AGENT_ROOM_MCP_CONFIG",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_SESSION_ID",
    "AGENT_ROOM_TOKEN",
  ]) {
    delete env[key];
  }

  const daemon = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "ignore", "pipe"] });
  onTestFinished(async () => {
    if (daemon.exitCode === null) {
      const closed = once(daemon, "exit");
      daemon.kill();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  });
  for await (const line of createLineReader({ input: daemon.stderr })) {
    if (line.startsWith("Agent Room listening")) break;
  }

  const client = new Client({ name: "anonymous-stdio-host", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], cwd, env }));
  onTestFinished(async () => { await client.close().catch(() => {}); });

  async function callJson(name: string, args: Record<string, unknown> = {}, meta?: Record<string, string>) {
    const res = await client.callTool({ name, arguments: args, _meta: meta });
    expect(res.isError).not.toBe(true);
    const [first] = res.content;
    expect(first?.type).toBe("text");
    return JSON.parse((first as { type: "text"; text: string }).text);
  }

  // (a) Anonymous calls BEFORE context stay unpinned (each call without room gets an isolated room).
  const anonWrite = await client.callTool({
    name: "mcp_call",
    arguments: { server: "notebook", name: "append", arguments: { text: "ephemeral-before-context" } },
  });
  expect(anonWrite.isError).not.toBe(true);
  const ephemeralRoom = anonWrite._meta?.["agent-room/room"] as string;
  expect(typeof ephemeralRoom).toBe("string");

  const anonReadBefore = await callJson("mcp_read", { server: "notebook", uri: "notes://current" });
  expect(anonReadBefore.room).not.toBe(ephemeralRoom);
  expect(anonReadBefore.contents[0].text).toBe("");

  // (b) Calling context({}) or context({ room: "room:shared" }) without session identity pins joinedRoom
  //     for subsequent mcp_call / mcp_read / dispatch calls on that stdio connection.
  const autoCtx1 = await callJson("context", {});
  expect(typeof autoCtx1.room).toBe("string");
  const autoCtx2 = await callJson("context", {});
  expect(autoCtx2.room).toBe(autoCtx1.room);

  await client.callTool({
    name: "mcp_call",
    arguments: { server: "notebook", name: "append", arguments: { text: "auto-pinned" } },
  });
  const autoRead = await callJson("mcp_read", { server: "notebook", uri: "notes://current" });
  expect(autoRead.room).toBe(autoCtx1.room);
  expect(autoRead.contents[0].text).toBe("auto-pinned");

  const sharedCtx = await callJson("context", { room: "room:shared" });
  expect(sharedCtx.room).toBe("room:shared");

  await client.callTool({
    name: "mcp_call",
    arguments: { server: "notebook", name: "append", arguments: { text: "shared-note" } },
  });
  const sharedRead = await callJson("mcp_read", { server: "notebook", uri: "notes://current" });
  expect(sharedRead.room).toBe("room:shared");
  expect(sharedRead.contents[0].text).toBe("shared-note");

  const dispatched = await callJson("dispatch", {
    target: "fixture",
    goal: "Review shared notes",
    cwd,
    mcps: ["notebook"],
    timeout_ms: 0,
  });
  expect(dispatched.room).toBe("room:shared");
  const waited = await callJson("wait", { work: dispatched.work, after: dispatched.after });
  expect(waited.entry.text).toBe("Review: shared-note");

  // Passing an explicit room on a non-context call overrides joinedRoom for that call without Conflicting rooms or unpinning.
  const peekAuto = await callJson("mcp_read", { server: "notebook", uri: "notes://current", room: autoCtx1.room });
  expect(peekAuto.room).toBe(autoCtx1.room);
  expect(peekAuto.contents[0].text).toBe("auto-pinned");
  expect((await callJson("mcp_read", { server: "notebook", uri: "notes://current" })).room).toBe("room:shared");

  // (c) Calling context({ room: "room:other" }) later switches joinedRoom cleanly without Conflicting rooms.
  const otherCtx = await callJson("context", { room: "room:other" });
  expect(otherCtx.room).toBe("room:other");
  const otherInitial = await callJson("mcp_read", { server: "notebook", uri: "notes://current" });
  expect(otherInitial.room).toBe("room:other");
  expect(otherInitial.contents[0].text).toBe("");

  await client.callTool({
    name: "mcp_call",
    arguments: { server: "notebook", name: "append", arguments: { text: "other-note" } },
  });
  const otherAfterWrite = await callJson("mcp_read", { server: "notebook", uri: "notes://current" });
  expect(otherAfterWrite.room).toBe("room:other");
  expect(otherAfterWrite.contents[0].text).toBe("other-note");

  // (d) Any call carrying _meta["ai.opencode/sessionID"] completely ignores (and never mutates) joinedRoom.
  const ocMeta = { "ai.opencode/sessionID": "oc-session-42" };
  const ocRead1 = await callJson("mcp_read", { server: "notebook", uri: "notes://current" }, ocMeta);
  expect(ocRead1.room).not.toBe("room:other");
  expect(ocRead1.contents[0].text).toBe("");

  const ocJoined = await callJson("context", { room: "room:shared" }, ocMeta);
  expect(ocJoined.room).toBe("room:shared");
  const ocRead2 = await callJson("mcp_read", { server: "notebook", uri: "notes://current" }, ocMeta);
  expect(ocRead2.room).toBe("room:shared");
  expect(ocRead2.contents[0].text).toBe("shared-note");

  // Anonymous stdio state on the same connection is still pinned to room:other.
  const stillOther = await callJson("mcp_read", { server: "notebook", uri: "notes://current" });
  expect(stillOther.room).toBe("room:other");
  expect(stillOther.contents[0].text).toBe("other-note");
}, 30000);

test("CLI parity flags (--worktree, --details, --cleanup-worktree, --timeout) and TTY progress/artifact formatting", async () => {
  const daemon = await startMockDaemon();
  daemon.setHealth({});

  daemon.setApi((op, body) => {
    if (op === "dispatch") {
      return {
        work: "work:wt-1",
        attempt: "attempt:wt-1",
        room: "room:wt-1",
        reply_to: "local",
        after: 1,
        state: "queued",
        delivery: "wake",
        request_key: "k-wt",
      };
    }
    if (op === "targets") {
      if (body.target === "claude") {
        return {
          name: "claude",
          command: "claude",
          args: ["--print"],
          capabilities: { driver: "claude", mcp: "http", canDelegate: true, readOnly: "strict" },
          available: {
            model: { default: "claude-sonnet-4-6", values: ["claude-sonnet-4-6"] },
          },
        };
      }
      if (body.details) {
        return [
          {
            name: "claude",
            installed: true,
            driver: "claude",
            mcp: "http",
            canDelegate: true,
            readOnly: "strict",
            defaultModel: "claude-sonnet-4-6",
            defaultEffort: "high",
          },
          {
            name: "codex",
            installed: false,
            driver: "acp",
            mcp: "stdio",
            canDelegate: true,
            readOnly: "commands_only",
            defaultModel: null,
            defaultEffort: null,
          },
          { name: "minimal", installed: true },
        ];
      }
      return ["claude"];
    }
    if (op === "archive") {
      return { work: body.work, archived: body.archived, ...(body.cleanup_worktree ? { cleaned: true } : {}) };
    }
    if (op === "post") {
      if (body.timeout_ms === 100) {
        return {
          cursor: 10,
          after: 10,
          work: "work:p1",
          recipient: body.to,
          state: "running",
          timeout: true,
          progress: {
            attempt: "attempt:p1",
            target: "claude",
            state: "running",
            tool_calls: 3,
            last_tool: { name: "Read", title: "src/cli.ts", status: "completed" },
          },
        };
      }
      if (body.timeout_ms) {
        return {
          cursor: 10,
          after: 12,
          work: "work:p1",
          recipient: body.to,
          state: "submitted",
          entry: {
            cursor: 12,
            work: "work:p1",
            attempt: "attempt:p1",
            room: "room:1",
            recipient: "local",
            kind: "submitted",
            text: "Updated report ready",
            data: { artifacts: [{ id: "artifact:9", filename: "summary.md", digest: "d9", size: 20 }] },
            time: "",
          },
        };
      }
      return { cursor: 10, recipient: body.to };
    }
    if (op === "answer") {
      if (body.timeout_ms) {
        return {
          cursor: 15,
          after: 16,
          work: "work:a1",
          state: "needs_input",
          data: { interaction: body.interaction },
          entry: {
            cursor: 16,
            work: "work:a1",
            attempt: "attempt:a1",
            room: "room:1",
            recipient: "local",
            kind: "needs_input",
            text: "Confirm deploy?",
            data: { interaction: "input:next-1", kind: "question" },
            time: "",
          },
        };
      }
      return { cursor: 15, data: { interaction: body.interaction } };
    }
    if (op === "resume") {
      if (body.timeout_ms) {
        return {
          work: "work:r1",
          attempt: body.attempt,
          after: 22,
          state: "submitted",
          entry: {
            cursor: 22,
            work: "work:r1",
            attempt: body.attempt,
            room: "room:1",
            recipient: "local",
            kind: "submitted",
            text: "Resumed and finished",
            data: {},
            time: "",
          },
        };
      }
      return { work: "work:r1", attempt: body.attempt, after: 20 };
    }
    if (op === "wait") {
      if (body.works) {
        return {
          timeout: true,
          states: { "work:1": "running", "work:2": "running" },
          cursors: { "work:1": 4, "work:2": 8 },
          progress: {
            "work:1": {
              attempt: "attempt:1",
              target: "claude",
              state: "running",
              tool_calls: 2,
              last_tool: { name: "Grep", status: "completed" },
            },
            "work:2": {
              attempt: "attempt:2",
              target: "codex",
              state: "running",
              tool_calls: 5,
              plan: { completed: 1, total: 3, current: "Patch files" },
            },
          },
        };
      }
      return {
        work: body.work,
        after: 6,
        state: "running",
        timeout: true,
        progress: {
          attempt: "attempt:w1",
          target: "claude",
          state: "running",
          tool_calls: 6,
          last_tool: { name: "Bash", title: "bun test", status: "in_progress" },
          plan: { completed: 2, total: 4, current: "Run tests" },
        },
      };
    }
    if (op === "read") {
      if (body.address === "artifact:full") {
        return {
          id: "artifact:full",
          filename: "notes.md",
          size: 18,
          path: "/tmp/blobs/notes",
          text: "# Notes\nAll green\n",
          truncated: false,
        };
      }
      if (body.address === "artifact:trunc") {
        return {
          id: "artifact:trunc",
          filename: "large.log",
          size: 1024,
          path: "/tmp/blobs/large",
          text: "first chunk",
          bytes_read: 11,
          next_offset: 11,
          truncated: true,
        };
      }
      return {
        attempt: { id: "attempt:rd1", work: "work:rd1", target: "claude", state: "running", cwd: "/repo", goal: "Ship feature" },
        progress: {
          attempt: "attempt:rd1",
          target: "claude",
          state: "running",
          tool_calls: 6,
          last_tool: { name: "Bash", title: "bun test", status: "in_progress" },
          plan: { completed: 2, total: 4, current: "Run tests" },
        },
        entries: [{ cursor: 1, work: "work:rd1", attempt: "attempt:rd1", room: "room:1", recipient: "local", kind: "message", text: "Starting", data: {}, time: "" }],
        after: 1,
      };
    }
    throw new Error(`Unexpected op ${op}`);
  });

  // 1. dispatch --worktree forwards worktree: true (and omits it without --worktree).
  const wtDispatch = await daemon.runPiped(["dispatch", "fixture", "Isolated change", "--worktree"]);
  expect(wtDispatch.status).toBe(0);
  expect(daemon.calls.at(-1)?.body).toMatchObject({ target: "fixture", goal: "Isolated change", worktree: true });

  const plainDispatch = await daemon.runPiped(["dispatch", "fixture", "Plain change"]);
  expect(plainDispatch.status).toBe(0);
  expect(daemon.calls.at(-1)?.body.worktree).toBeUndefined();

  // 2. targets --details forwards details: true and formats capabilities concisely on TTY with fallback.
  const detailsJson = await daemon.runPiped(["targets", "--details"]);
  expect(detailsJson.status).toBe(0);
  expect(daemon.calls.at(-1)?.body).toMatchObject({ details: true });
  expect(JSON.parse(detailsJson.stdout)).toHaveLength(3);

  const detailsTty = await (await daemon.spawnTty(["targets", "--details"])).finish();
  expect(detailsTty.code).toBe(0);
  expect(detailsTty.stdout).toContain("✓ claude (driver=claude, mcp=http, read-only=strict, model=claude-sonnet-4-6, effort=high)");
  expect(detailsTty.stdout).toContain("✗ codex (driver=acp, mcp=stdio, read-only=commands_only)");
  expect(detailsTty.stdout).toContain("✓ minimal");
  expect(detailsTty.stdout).not.toContain("✓ minimal (");

  const singleTargetTty = await (await daemon.spawnTty(["targets", "claude"])).finish();
  expect(singleTargetTty.code).toBe(0);
  expect(singleTargetTty.stdout).toContain("capabilities: driver=claude, mcp=http, read-only=strict");

  // 3. archive --cleanup-worktree forwards cleanup_worktree: true.
  const cleanArch = await daemon.runPiped(["archive", "work:wt-1", "--cleanup-worktree"]);
  expect(cleanArch.status).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({ work: "work:wt-1", archived: true, cleanup_worktree: true });

  // 4. post, answer, and resume forward --timeout MS and format waited notice / timeout+progress on TTY.
  const postWaitedTty = await (await daemon.spawnTty(["post", "work:p1", "Add benchmarks", "--timeout", "5000"])).finish();
  expect(postWaitedTty.code).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({ to: "work:p1", text: "Add benchmarks", timeout_ms: 5000 });
  expect(postWaitedTty.stdout).toContain("[posted] -> work:p1 (cursor 10)");
  expect(postWaitedTty.stdout).toContain("[submitted] work:p1 (submitted) · after 12");
  expect(postWaitedTty.stdout).toContain("Updated report ready");
  expect(postWaitedTty.stdout).toContain("artifact: summary.md (artifact:9)");

  const postTimeoutTty = await (await daemon.spawnTty(["post", "work:p1", "Still running", "--timeout", "100"])).finish();
  expect(postTimeoutTty.code).toBe(0);
  expect(postTimeoutTty.stdout).toContain("[timeout] work:p1 (running) · after 10");
  expect(postTimeoutTty.stdout).toContain("progress: 3 tools · last: Read: src/cli.ts (completed)");

  const answerWaitedTty = await (await daemon.spawnTty(["answer", "input:9", "allow", "--timeout", "4000"])).finish();
  expect(answerWaitedTty.code).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({
    interaction: "input:9",
    answer: { option: "allow", value: "allow" },
    timeout_ms: 4000,
  });
  expect(answerWaitedTty.stdout).toContain("[answered] input:9");
  expect(answerWaitedTty.stdout).toContain("[needs_input] work:a1 (needs_input) · after 16");
  expect(answerWaitedTty.stdout).toContain("Confirm deploy?");
  expect(answerWaitedTty.stdout).toContain("interaction: input:next-1");

  const resumeWaitedTty = await (await daemon.spawnTty(["resume", "attempt:r1", "Finish up", "--timeout", "6000"])).finish();
  expect(resumeWaitedTty.code).toBe(0);
  expect(daemon.calls.at(-1)?.body).toEqual({ attempt: "attempt:r1", text: "Finish up", timeout_ms: 6000 });
  expect(resumeWaitedTty.stdout).toContain("[resumed] attempt:r1 · work:r1 (after 22)");
  expect(resumeWaitedTty.stdout).toContain("[submitted] work:r1 (submitted) · after 22");
  expect(resumeWaitedTty.stdout).toContain("Resumed and finished");

  // 5. TTY wait (single & multi-work timeout) and read display progress and inline artifact text.
  const waitSingleTty = await (await daemon.spawnTty(["wait", "work:w1", "--timeout", "50"])).finish();
  expect(waitSingleTty.code).toBe(0);
  expect(waitSingleTty.stdout).toContain("[timeout] work:w1 (running) · after 6");
  expect(waitSingleTty.stdout).toContain("  progress: 6 tools · last: Bash: bun test (in_progress) · plan 2/4: Run tests");

  const waitMultiTty = await (await daemon.spawnTty(["wait", "work:1", "work:2", "--timeout", "50"])).finish();
  expect(waitMultiTty.code).toBe(0);
  expect(waitMultiTty.stdout).toContain("[timeout] work:1=running (after 4), work:2=running (after 8)");
  expect(waitMultiTty.stdout).toContain("  progress (work:1): 2 tools · last: Grep (completed)");
  expect(waitMultiTty.stdout).toContain("  progress (work:2): 5 tools · plan 1/3: Patch files");

  const readWorkTty = await (await daemon.spawnTty(["read", "work:rd1"])).finish();
  expect(readWorkTty.code).toBe(0);
  expect(readWorkTty.stdout).toContain("[running] work:rd1 (attempt:rd1) · claude · /repo");
  expect(readWorkTty.stdout).toContain("  progress: 6 tools · last: Bash: bun test (in_progress) · plan 2/4: Run tests");

  const readArtifactFullTty = await (await daemon.spawnTty(["read", "artifact:full"])).finish();
  expect(readArtifactFullTty.code).toBe(0);
  expect(readArtifactFullTty.stdout).toContain("notes.md (artifact:full) · 18 bytes");
  expect(readArtifactFullTty.stdout).toContain("# Notes\nAll green");
  expect(readArtifactFullTty.stdout).not.toContain("[truncated");

  const readArtifactTruncTty = await (await daemon.spawnTty(["read", "artifact:trunc"])).finish();
  expect(readArtifactTruncTty.code).toBe(0);
  expect(readArtifactTruncTty.stdout).toContain("large.log (artifact:trunc) · 1024 bytes");
  expect(readArtifactTruncTty.stdout).toContain("first chunk");
  expect(readArtifactTruncTty.stdout).toContain("… [truncated: 11 of 1024 bytes shown, next_offset=11]");
});
