import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { inputs, type Caller, type Operation, type JsonAnswer } from "./api.ts";
import { home, origin, port, tokenPath } from "./config.ts";
import { makeMcp, type Endpoint } from "./mcp.ts";
import { Room } from "./room.ts";

export function clientToken() {
  if (process.env.AGENT_ROOM_TOKEN) return process.env.AGENT_ROOM_TOKEN;
  try { return readFileSync(tokenPath, "utf8").trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Agent Room is not running. Start agent-room serve.");
    throw error;
  }
}
export async function remote(path: string, body?: unknown, options: { session?: string; room?: string; signal?: AbortSignal } = {}) {
  const headers: Record<string,string> = { "Content-Type": "application/json", Authorization: `Bearer ${clientToken()}` };
  if (options.session) headers["x-opencode-session"] = options.session;
  if (process.env.CLAUDE_CODE_SESSION_ID) headers["x-agent-room-conversation"] = `claude:${process.env.CLAUDE_CODE_SESSION_ID}`;
  if (options.room) headers["x-agent-room"] = options.room;
  const response = await fetch(origin + path, { method: body === undefined ? "GET" : "POST", headers, timeout: false,
    body: body === undefined ? undefined : JSON.stringify(body), signal: options.signal }).catch(error => {
      if (error.code === "ECONNREFUSED") throw new Error(`No Agent Room at ${origin}. Start agent-room serve.`);
      throw error;
    });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}
export async function serve() {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  let owner: string;
  try {
    owner = randomBytes(32).toString("hex");
    writeFileSync(tokenPath, owner, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    owner = readFileSync(tokenPath, "utf8").trim();
  }
  const room = new Room();
  const boardToken = randomBytes(32).toString("hex");
  const boardScript = new Bun.Transpiler({ loader: "ts", target: "browser" })
    .transformSync(await Bun.file(new URL("../web/board.ts", import.meta.url)).text());
  function requestCaller(req: Request, caller: Caller): Caller {
    return { ...caller, room: req.headers.get("x-agent-room") ?? new URL(req.url).searchParams.get("room") ?? undefined,
      conversation: req.headers.get("x-agent-room-conversation") ?? undefined };
  }
  function endpoint(caller: Caller): Endpoint {
    return async (op, args, { session, signal }) => {
      const actor = { ...caller, openCodeSession: caller.attempt ? undefined : session };
      if (op === "interaction") {
        const id = (args as { interaction: string }).interaction;
        const interaction = room.interactions.get(id);
        if (!interaction) throw new Error("Interaction is already resolved or disconnected");
        return { kind: interaction.kind, details: interaction.details, question: interaction.question };
      }
      if (op === "permission_prompt") {
        if (!caller.attempt || room.profiles[caller.attempt.target].driver !== "claude") throw new Error("Not a Claude worker");
        const request = args as JsonAnswer;
        const result = await room.ask(caller.attempt, "permission", `Claude wants to use ${request.tool_name}: ${JSON.stringify(request.input)}`, {
          options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }], tool: request,
        }, signal);
        return result.option === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "Declined by user" };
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
      if (!caller.attempt && !caller.room && !caller.conversation)
        throw new Error("A native MCP endpoint needs ?room=<room-id>, X-Agent-Room, or a conversation header. Get a room ID with context.");
      return (await room.shared.get(room.roomFor(caller), name)).proxy(name);
    }
    return makeMcp(ctx, endpoint(caller), caller.attempt && room.profiles[caller.attempt.target].driver);
  }, { legacy: "stateless" });
  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/") {
      return new Response(Bun.file(new URL("../web/board.html", import.meta.url)), { headers: {
        "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      } });
    }
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const caller = token === boardToken ? {} : room.authenticate(token, owner);
    if (!caller) return Response.json({ error: "Agent Room credential required" }, { status: 401 });
    if (url.pathname === "/board/link" && token === owner && req.method === "POST")
      return Response.json({ url: `${origin}/#${boardToken}` });
    if (url.pathname === "/board" && token === boardToken) {
      const pending = [...room.interactions].map(([id, { attempt, kind, details, question }]) =>
        ({ id, attempt, work: room.board.attempt(attempt).work, kind, details, question }));
      // The board groups attempts into work trees and shows their activity, so it needs more than read() lists.
      const attempts = room.board.db.query(`SELECT a.id,a.work,a.room,a.target,a.goal,a.state,a.cwd,a.parent,a.model,a.effort,
        a.permissions,a.resumable,a.session IS NOT NULL AS has_session,(SELECT min(time) FROM entries e WHERE e.work=a.work AND e.attempt=a.id) AS started,
        (SELECT max(time) FROM entries e WHERE e.work=a.work AND e.attempt=a.id) AS updated
        FROM attempts a ORDER BY a.rowid DESC LIMIT 300`).all();
      return Response.json({ attempts, pending });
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
      return mcp.fetch(req, { authInfo: { token, clientId: caller.attempt?.id ?? "local", scopes: [], extra: { caller: requestCaller(req, caller) } } });
    }
    if (url.pathname.startsWith("/api/") && req.method === "POST") {
      const op = url.pathname.slice(5);
      if (op.startsWith("mcp_") && token === boardToken)
        return Response.json({ error: "Agent Room credential required" }, { status: 403 });
      if (!Object.hasOwn(inputs, op) && op !== "interaction" && op !== "permission_prompt")
        return Response.json({ error: `Unknown operation ${op}` }, { status: 404 });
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
      const row = room.board.db.query<{ digest: string }, [string]>("SELECT digest FROM artifacts WHERE id=?").get(decodeURIComponent(url.pathname.slice(11)));
      if (!row) return Response.json({ error: "Unknown artifact" }, { status: 404 });
      return new Response(Bun.file(join(home, "blobs", row.digest)), { headers: { "content-type": "application/octet-stream" } });
    }
    return Response.json({ error: "Unknown route" }, { status: 404 });
  }
  room.shared.refresh();
  const server = Bun.serve({
    hostname: "127.0.0.1", port, idleTimeout: 0, fetch: handle,
    routes: { "/board.js": new Response(boardScript, { headers: { "content-type": "text/javascript; charset=utf-8" } }) },
    error(error) { return Response.json({ error: error.message }, { status: 400 }); },
  });
  room.recover();
  console.error(`Agent Room listening at ${origin} (${home})`);
  for (const name of ["SIGTERM", "SIGINT"] as const) process.once(name, async () => {
    room.close();
    await server.stop(true);
    await room.shared.close();
  });
}
