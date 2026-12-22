import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { HttpError, inputs, type Caller, type Operation, type JsonAnswer } from "./api.ts";
import { boardTokenPath, home, lockPath, logPath, origin, pidPath, port, tokenPath } from "./config.ts";
import { makeMcp, workerTools, type Endpoint } from "./mcp.ts";
import { Room } from "./room.ts";

export interface DaemonHealth {
  ok: true; pid: number; port: number; home: string; startedAt: string;
  activeWorkers: number; warmWorkers: number; draining: boolean; sharedMcps: number;
}

export function clientToken() {
  if (process.env.AGENT_ROOM_TOKEN) return process.env.AGENT_ROOM_TOKEN;
  try { return readFileSync(tokenPath, "utf8").trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Agent Room is not running. Start agent-room serve.");
    throw error;
  }
}

export async function daemonHealth(): Promise<DaemonHealth | null> {
  try {
    const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(500) });
    if (!res.ok) return null;
    return await res.json() as DaemonHealth;
  } catch {
    return null;
  }
}

function logTail(maxBytes = 1200) {
  try {
    const text = readFileSync(logPath, "utf8").trim();
    return text.length > maxBytes ? text.slice(-maxBytes) : text;
  } catch {
    return "";
  }
}

function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return openSync(lockPath, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 15_000) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {}
      return null;
    }
  }
  return null;
}

export async function ensureDaemon(): Promise<void> {
  if (await daemonHealth()) return;
  if (process.env.AGENT_ROOM_NO_AUTOSTART === "1")
    throw new Error(`No Agent Room at ${origin}. Start agent-room serve.`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lockFd = acquireLock();
  if (lockFd === null) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await daemonHealth()) return;
      await Bun.sleep(50);
    }
    throw new Error(`Timed out waiting for Agent Room daemon at ${origin}. See ${logPath}`);
  }
  try {
    if (await daemonHealth()) return;
    const logFd = openSync(logPath, "a", 0o600);
    const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));
    const env = { ...process.env };
    delete env.AGENT_ROOM_TOKEN;
    const child = spawn(process.execPath, [cliPath, "serve"], {
      detached: true,
      stdio: ["ignore", "ignore", logFd],
      env,
    });
    closeSync(logFd);
    child.unref();
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await daemonHealth()) return;
      if (child.exitCode !== null) {
        const tail = logTail();
        throw new Error(`Agent Room daemon exited (${child.exitCode}).${tail ? `\n${tail}` : ` See ${logPath}`}`);
      }
      await Bun.sleep(50);
    }
    throw new Error(`Agent Room daemon did not become ready at ${origin}. See ${logPath}`);
  } finally {
    closeSync(lockFd);
    try { unlinkSync(lockPath); } catch {}
  }
}

export async function stopDaemon(options: { drain?: boolean; timeoutMs?: number } = {}): Promise<{ stopped: boolean; pid?: number }> {
  const health = await daemonHealth();
  if (health) {
    const drain = Boolean(options.drain);
    const timeoutMs = options.timeoutMs ?? 300_000;
    try {
      const token = readFileSync(tokenPath, "utf8").trim();
      await fetch(`${origin}/admin/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(drain ? { drain: true, timeout_ms: timeoutMs } : {}),
        signal: AbortSignal.timeout(2000),
      });
    } catch {}
    const deadline = Date.now() + (drain ? timeoutMs : 0) + 5000;
    while (Date.now() < deadline) {
      if (!await daemonHealth()) return { stopped: true, pid: health.pid };
      await Bun.sleep(50);
    }
    try { process.kill(health.pid, "SIGTERM"); } catch {}
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline) {
      if (!await daemonHealth()) return { stopped: true, pid: health.pid };
      await Bun.sleep(50);
    }
    return { stopped: false, pid: health.pid };
  }
  if (existsSync(pidPath)) {
    try {
      const { pid } = JSON.parse(readFileSync(pidPath, "utf8")) as { pid?: number };
      if (pid) {
        try {
          process.kill(pid, 0);
          process.kill(pid, "SIGTERM");
          try { unlinkSync(pidPath); } catch {}
          return { stopped: true, pid };
        } catch {}
      }
    } catch {}
    try { unlinkSync(pidPath); } catch {}
  }
  return { stopped: false };
}

export async function remote(path: string, body?: unknown, options: { session?: string; room?: string; cwd?: string; signal?: AbortSignal } = {}) {
  const send = async (token: string) => {
    const headers: Record<string, string> = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
    if (options.session) headers["x-opencode-session"] = options.session;
    if (process.env.CLAUDE_CODE_SESSION_ID) headers["x-agent-room-conversation"] = `claude:${process.env.CLAUDE_CODE_SESSION_ID}`;
    if (options.room) headers["x-agent-room"] = options.room;
    if (!process.env.AGENT_ROOM_TOKEN) headers["x-agent-room-cwd"] = options.cwd ?? process.cwd();
    return fetch(origin + path, { method: body === undefined ? "GET" : "POST", headers, timeout: false,
      body: body === undefined ? undefined : JSON.stringify(body), signal: options.signal });
  };
  let response: Response;
  try {
    let token: string;
    try { token = clientToken(); }
    catch {
      if (process.env.AGENT_ROOM_TOKEN) throw new Error("Missing AGENT_ROOM_TOKEN");
      await ensureDaemon();
      token = clientToken();
    }
    try {
      response = await send(token);
    } catch (error) {
      if ((error as { code?: string }).code !== "ECONNREFUSED" || process.env.AGENT_ROOM_TOKEN) throw error;
      await ensureDaemon();
      response = await send(clientToken());
    }
  } catch (error) {
    if ((error as { code?: string }).code === "ECONNREFUSED") throw new Error(`No Agent Room at ${origin}. Start agent-room serve.`);
    throw error;
  }
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}

function readOrCreateSecret(path: string) {
  try {
    const value = randomBytes(32).toString("hex");
    writeFileSync(path, value, { flag: "wx", mode: 0o600 });
    return value;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return readFileSync(path, "utf8").trim();
  }
}

const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".mdx", ".json", ".jsonc", ".jsonl", ".ndjson",
  ".diff", ".patch", ".log", ".csv", ".tsv",
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".html", ".htm", ".css", ".scss", ".less", ".xml",
  ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf",
  ".sh", ".bash", ".zsh", ".fish", ".ps1", ".bat",
  ".py", ".rb", ".go", ".rs", ".java", ".kt", ".kts", ".c", ".h", ".cc", ".cpp", ".hpp",
  ".cs", ".swift", ".m", ".php", ".lua", ".zig", ".sql", ".graphql", ".gql", ".proto", ".vue", ".svelte",
]);

function artifactMime(filename: string): string {
  const ext = extname(filename).toLowerCase();
  if (IMAGE_MIMES[ext]) return IMAGE_MIMES[ext]!;
  if (TEXT_EXTS.has(ext)) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function resolveExistingDir(dir?: string | null): string | undefined {
  if (!dir || !isAbsolute(dir)) return undefined;
  try {
    return statSync(dir).isDirectory() ? realpathSync(dir) : undefined;
  } catch {
    return undefined;
  }
}

export async function serve() {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const owner = readOrCreateSecret(tokenPath);
  const boardToken = readOrCreateSecret(boardTokenPath);
  const startedAt = new Date().toISOString();
  const room = new Room();
  const boardHtml = (await Bun.file(new URL("../web/board.html", import.meta.url)).text())
    .replace('<meta charset="utf-8" />', `<meta charset="utf-8" />\n  <meta name="room-token" content="${boardToken}" />`);
  const boardScript = new Bun.Transpiler({ loader: "ts", target: "browser" })
    .transformSync(await Bun.file(new URL("../web/board.ts", import.meta.url)).text());
  function requestCaller(req: Request, caller: Caller): Caller {
    return { ...caller, room: req.headers.get("x-agent-room") ?? new URL(req.url).searchParams.get("room") ?? undefined,
      conversation: req.headers.get("x-agent-room-conversation") ?? undefined,
      cwd: req.headers.get("x-agent-room-cwd") ?? undefined };
  }
  function endpoint(caller: Caller): Endpoint {
    return async (op, args, { session, signal }) => {
      const actor = { ...caller, openCodeSession: caller.attempt ? undefined : session };
      if (op === "interaction") {
        const id = (args as { interaction: string }).interaction;
        const interaction = room.interactions.get(id);
        if (!interaction) throw new HttpError(400, "Interaction is already resolved or disconnected");
        return { kind: interaction.kind, details: interaction.details, question: interaction.question };
      }
      if (op === "permission_prompt") {
        if (!caller.attempt || room.profiles[caller.attempt.target].driver !== "claude") throw new HttpError(400, "Not a Claude worker");
        const request = args as JsonAnswer;
        const result = await room.ask(caller.attempt, "permission", `Claude wants to use ${request.tool_name}: ${JSON.stringify(request.input)}`, {
          options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }], tool: request,
        }, signal);
        if (result.option === "allow") return { behavior: "allow" };
        const note = typeof result.note === "string" ? result.note.trim() : "";
        return { behavior: "deny", message: note ? `Declined by user: ${note}` : "Declined by user" };
      }
      return room.call(op, args, actor, signal);
    };
  }
  const mcp = createMcpHandler(async ctx => {
    const req = ctx.requestInfo!;
    const url = new URL(req.url);
    // handle() authenticated this request; a worker released since then keeps its worker identity.
    const caller = ctx.authInfo!.extra!.caller as Caller;
    if (url.pathname.startsWith("/mcp/")) {
      const name = decodeURIComponent(url.pathname.slice("/mcp/".length));
      if (caller.attempt && !caller.attempt.mcps.includes(name))
        throw new HttpError(403, `Shared MCP server ${name} is not enabled for this attempt`);
      if (!caller.attempt && !caller.room && !caller.conversation)
        throw new HttpError(400, "A native MCP endpoint needs ?room=<room-id>, X-Agent-Room, or a conversation header. Get a room ID with context.");
      return (await room.shared.get(room.roomFor(caller), name, caller.cwd)).proxy(name);
    }
    return makeMcp(ctx, endpoint(caller), caller.attempt && room.profiles[caller.attempt.target].driver);
  }, { legacy: "stateless" });
  let shutdown = async () => {};
  async function handle(req: Request): Promise<Response> {
    const host = req.headers.get("host");
    if (host && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host))
      return Response.json({ error: "Invalid Host header" }, { status: 403 });
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true, pid: process.pid, port, home, startedAt,
        activeWorkers: room.busyCount(), warmWorkers: room.warmCount(), draining: room.draining,
        sharedMcps: room.shared.stats().connections,
      });
    }
    if (req.method === "GET" && url.pathname === "/") {
      return new Response(boardHtml, { headers: {
        "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      } });
    }
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const caller = token === boardToken ? {} : room.authenticate(token, owner);
    if (!caller) return Response.json({ error: "Agent Room credential required" }, { status: 401 });
    if (url.pathname === "/admin/shutdown" && token === owner && req.method === "POST") {
      let body: { drain?: boolean; timeout_ms?: number } = {};
      try {
        const text = await req.text();
        if (text.trim()) body = JSON.parse(text);
      } catch {}
      if (body.drain) {
        const timeoutMs = typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms) ? body.timeout_ms : 300_000;
        void room.drain(timeoutMs).then(() => shutdown());
        return Response.json({ ok: true, draining: true });
      }
      queueMicrotask(() => void shutdown());
      return Response.json({ ok: true });
    }
    if (url.pathname === "/board/link" && token === owner && req.method === "POST") {
      let body: { cwd?: unknown } = {};
      try {
        const text = await req.text();
        if (text.trim()) {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object") body = parsed;
        }
      } catch {}
      const candidate = typeof body.cwd === "string" ? body.cwd
        : body.cwd === undefined ? req.headers.get("x-agent-room-cwd") ?? undefined : undefined;
      const resolved = resolveExistingDir(candidate);
      return Response.json({ url: resolved ? `${origin}/?cwd=${encodeURIComponent(resolved)}` : `${origin}/` });
    }
    if (url.pathname === "/board" && token === boardToken) {
      const pending = [...room.interactions].map(([id, { attempt, kind, details, question }]) =>
        ({ id, attempt, work: room.board.attempt(attempt).work, kind, details, question }));
      const boardCwd = resolveExistingDir(url.searchParams.get("cwd"));
      const sharedMcps = room.shared.refresh(undefined, boardCwd);
      const archived = room.board.archivedWorks();
      // The board groups attempts into work trees and shows their activity, so it needs more than read() lists.
      const attempts = room.board.db.query<Record<string, unknown> & { mcps: string }, []>(`SELECT a.id,a.work,a.room,a.target,a.goal,a.state,a.cwd,a.parent,a.model,a.effort,
        a.permissions,a.mcps,a.resumable,a.session IS NOT NULL AS has_session,(SELECT min(time) FROM entries e WHERE e.work=a.work AND e.attempt=a.id) AS started,
        (SELECT max(time) FROM entries e WHERE e.work=a.work AND e.attempt=a.id) AS updated
        FROM attempts a ORDER BY a.rowid DESC LIMIT 300`).all().map(row => ({ ...row, mcps: JSON.parse(row.mcps) as string[] }));
      return Response.json({ attempts, pending, sharedMcps, archived });
    }
    if (url.pathname === "/board/events" && token === boardToken) {
      // Tells the board when to refetch /board; the payload is only a nudge.
      let notify: () => void;
      let timer: Timer | undefined;
      const stream = new ReadableStream<string>({
        start(controller) {
          notify = () => timer ??= setTimeout(() => { timer = undefined; controller.enqueue("event: change\ndata: {}\n\n"); }, 150);
          controller.enqueue("event: change\ndata: {}\n\n");
          room.board.changes.on("board", notify);
        },
        cancel() { clearTimeout(timer); room.board.changes.off("board", notify); },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    }
    if ((url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) && token !== boardToken) {
      if (url.pathname.startsWith("/mcp/") && caller.attempt) {
        const name = decodeURIComponent(url.pathname.slice("/mcp/".length));
        if (!caller.attempt.mcps.includes(name))
          return Response.json({ error: `Shared MCP server ${name} is not enabled for this attempt` }, { status: 403 });
      }
      return mcp.fetch(req, { authInfo: { token, clientId: caller.attempt?.id ?? "local", scopes: [], extra: { caller: requestCaller(req, caller) } } });
    }
    if (url.pathname.startsWith("/api/") && req.method === "POST") {
      const op = url.pathname.slice(5);
      if (op.startsWith("mcp_") && token === boardToken)
        return Response.json({ error: "Agent Room credential required" }, { status: 403 });
      if (!Object.hasOwn(inputs, op) && op !== "interaction" && op !== "permission_prompt")
        return Response.json({ error: `Unknown operation ${op}` }, { status: 404 });
      if (caller.attempt && !workerTools.includes(op as Operation) && op !== "interaction" && op !== "permission_prompt")
        return Response.json({ error: `Operation ${op} is not allowed for a worker` }, { status: 403 });
      const result = await endpoint(requestCaller(req, caller))(op as Operation, await req.json(), {
        session: req.headers.get("x-opencode-session") ?? undefined, signal: req.signal,
      });
      return Response.json(result);
    }
    if (url.pathname.startsWith("/events/")) {
      const id = decodeURIComponent(url.pathname.slice(8));
      const a = room.board.attempt(id);
      let cursor = Number(req.headers.get("last-event-id") ?? url.searchParams.get("after") ?? 0);
      let send: () => void;
      const stream = new ReadableStream<string>({
        start(controller) {
          controller.enqueue(`event: session\ndata: ${JSON.stringify({ attempt: a.id, state: a.state, cwd: a.cwd })}\n\n`);
          send = () => {
            for (;;) {
              const rows = room.board.traces(id, cursor);
              for (const row of rows) {
                controller.enqueue(`id: ${row.cursor}\nevent: ${row.kind}\n${row.time ? `time: ${row.time}\n` : ""}data: ${JSON.stringify(row.data)}\n\n`);
                cursor = row.cursor;
              }
              if (rows.length < 200) return;
            }
          };
          send();
          room.board.changes.on(`trace:${id}`, send);
        },
        cancel() { room.board.changes.off(`trace:${id}`, send); },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    }
    if (url.pathname.startsWith("/artifacts/")) {
      const row = room.board.db.query<{ digest: string; filename: string }, [string]>("SELECT digest,filename FROM artifacts WHERE id=?").get(decodeURIComponent(url.pathname.slice(11)));
      if (!row) return Response.json({ error: "Unknown artifact" }, { status: 404 });
      return new Response(Bun.file(join(home, "blobs", row.digest)), {
        headers: {
          "content-type": artifactMime(row.filename),
          "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
          "x-content-type-options": "nosniff",
        },
      });
    }
    return Response.json({ error: "Unknown route" }, { status: 404 });
  }
  room.shared.refresh();
  const server = Bun.serve({
    hostname: "127.0.0.1", port, idleTimeout: 0, fetch: handle,
    routes: { "/board.js": new Response(boardScript, { headers: { "content-type": "text/javascript; charset=utf-8" } }) },
    error(error) {
      if (error instanceof HttpError) return Response.json({ error: error.message }, { status: error.status });
      if (error.name === "ZodError" || error instanceof SyntaxError) return Response.json({ error: error.message }, { status: 400 });
      console.error(error);
      return Response.json({ error: error.message }, { status: 500 });
    },
  });
  writeFileSync(pidPath, JSON.stringify({ pid: process.pid, port, startedAt }), { mode: 0o600 });
  room.recover();
  console.error(`Agent Room listening at ${origin} (${home})`);
  let closing = false;
  shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      const info = JSON.parse(readFileSync(pidPath, "utf8")) as { pid?: number };
      if (info.pid === process.pid) unlinkSync(pidPath);
    } catch {}
    await room.close();
    await server.stop(true);
    await room.shared.close();
    room.board.close();
    process.exit(0);
  };
  for (const name of ["SIGTERM", "SIGINT"] as const) process.once(name, () => void shutdown());
}
