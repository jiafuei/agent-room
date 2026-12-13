#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Upstream } from "./shared-mcp.ts";
import { makeMcp } from "./mcp.ts";
import { inputs, type Operation } from "./api.ts";
import { home, logPath, origin, port } from "./config.ts";
import { serve, remote, clientToken, daemonHealth, ensureDaemon, stopDaemon } from "./server.ts";

const help = `Agent Room · local cross-harness dispatch

  agent-room serve                         Start the daemon in the foreground
  agent-room status                        Show background daemon status
  agent-room stop [--drain] [--timeout MS] Stop the background daemon
  agent-room restart [--drain] [--timeout MS] Restart the background daemon
  agent-room logs [--lines N] [--follow]   Show daemon logs
  agent-room mcp [SERVER] [--room ID]      Serve room tools or a named MCP over stdio
  agent-room context [ROOM]                Get a room ID or join a named room
  agent-room mcps [SERVER] [--room ID]     List shared servers or inspect one's catalog
  agent-room share FILE                    Share all servers in another MCP config
  agent-room board [--print]               Open the local board (or print its URL)
  agent-room targets [--all | TARGET [--model ID] [--query TEXT] [--refresh]]  List installed targets, inspect a target or search model IDs
  agent-room dispatch TARGET GOAL [--cwd DIR] [--model ID] [--effort LEVEL] [--read-only | --allow-all]
                     [--mcp NAME ...] [--work ID] [--room ID] [--key KEY]
  agent-room inbox [MAILBOX]               Recent work or mailbox entries
  agent-room read ADDRESS [--after N] [--permissions]  Work, attempt, room, mailbox or artifact
  agent-room wait WORK [--after N] [--timeout MS]
  agent-room join ATTEMPT                  Follow live output, questions and state (Ctrl-C detaches)
  agent-room answer INPUT JSON             Answer a form; for a permission use its option ID
  agent-room post ADDRESS MESSAGE          Publish a note or continue a worker
  agent-room cancel ATTEMPT
  agent-room resume ATTEMPT PROMPT          Reconnect to an interrupted harness session
  agent-room call OPERATION JSON           Use the full room tool contract

Clients and MCP frontends auto-start the background daemon when needed.
Dispatch runs the agent in --cwd (default: the current directory) and waits until it
submits, fails or needs input; Ctrl-C stops waiting, not the worker. Continue with wait
from the printed cursor. With --work and no --cwd, it continues in the previous attempt's
directory. --model and --effort default to the target profile's, then the harness's.
--read-only refuses edits and commands; --allow-all approves every permission request;
--mcp connects a shared MCP server to the worker. The worker's own dispatches inherit
these three.
Set AGENT_ROOM_HOME and AGENT_ROOM_PORT for a separate room.`;
function required(value: string | undefined, name: string) {
  if (!value) throw new Error(`Expected ${name}; see agent-room --help`);
  return value;
}
function openBrowser(url: string) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
async function showLogs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    lines: { type: "string", short: "n" },
    follow: { type: "boolean", short: "f" },
  } });
  if (!existsSync(logPath)) {
    console.error(`No log file at ${logPath}`);
    return;
  }
  const n = Math.max(0, Number(values.lines ?? 100));
  const content = readFileSync(logPath, "utf8");
  const lines = content.split("\n");
  const tail = n === 0 ? "" : lines.slice(-n - (content.endsWith("\n") ? 1 : 0)).join("\n");
  if (tail) process.stdout.write(tail.endsWith("\n") ? tail : `${tail}\n`);
  if (!values.follow) return;
  let offset = statSync(logPath).size;
  await new Promise<void>(resolve => {
    const timer = setInterval(() => {
      try {
        const size = statSync(logPath).size;
        if (size < offset) offset = 0;
        if (size === offset) return;
        const fd = openSync(logPath, "r");
        try {
          const buf = Buffer.allocUnsafe(size - offset);
          const read = readSync(fd, buf, 0, buf.length, offset);
          offset += read;
          if (read > 0) process.stdout.write(buf.subarray(0, read));
        } finally { closeSync(fd); }
      } catch {}
    }, 250);
    const done = () => { clearInterval(timer); resolve(); };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
}
async function joinAttempt(id: string) {
  await ensureDaemon();
  const response = await fetch(`${origin}/events/${encodeURIComponent(id)}`, { timeout: false, headers: { Authorization: `Bearer ${clientToken()}` } });
  if (!response.ok) throw new Error((await response.json()).error);
  let buffer = "";
  const shownTools = new Map<string, boolean>(); // call ID → whether its name has been shown
  let turnText = "";
  let midLine = false;
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const lines = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      const kind = lines.find(l => l.startsWith("event: "))?.slice(7);
      const payload = JSON.parse(lines.find(l => l.startsWith("data: "))!.slice(6));
      if (kind === "prompt") {
        turnText = "";
        shownTools.clear();
        continue;
      }
      if (kind === "text") {
        turnText += payload;
        process.stdout.write(payload);
        if (payload) midLine = !payload.endsWith("\n");
        continue;
      }
      if (kind === "tool" && payload.id) {
        const named = shownTools.get(payload.id);
        if (named || (named === false && !payload.name)) continue;
        shownTools.set(payload.id, Boolean(payload.name));
      }
      if (midLine) process.stdout.write("\n");
      midLine = false;
      if (kind === "thought") console.log("Thinking…");
      else if (kind === "tool") {
        // Older Claude traces stored the name as a title and had no call ID.
        const name = payload.name || payload.kind || (!payload.id && payload.title);
        console.log(name ? `Tool: ${name}` : "Using tool…");
      } else if (kind === "session") {
        console.log(`[session] ${payload.attempt} (${payload.state}) ${payload.cwd}`);
      } else if (kind === "submitted" || kind === "turn_ended") {
        console.log(`[${kind}]${payload.stopReason ? ` ${payload.stopReason}` : ""}`);
        if (payload.text && payload.text.trim() !== turnText.trim()) console.log(payload.text);
        for (const file of payload.artifacts ?? []) console.log(`${file.filename} (${file.id})`);
      } else if (kind === "plan") {
        const active = payload.find((step: { status: string }) => step.status === "in_progress");
        console.log(`[plan] ${active?.content ?? `${payload.length} steps`}`);
      } else if (kind === "needs_input" && ["permission", "question", "form"].includes(payload.kind)) {
        console.log(`[${payload.kind}] ${payload.interaction}: ${payload.text}`);
        if (payload.tool) console.log(JSON.stringify(payload.tool));
        for (const option of payload.options ?? []) console.log(`  ${option.optionId}: ${option.name}`);
        for (const choice of payload.choices ?? []) console.log(`  ${choice}`);
        if (payload.schema) console.log(JSON.stringify(payload.schema));
      } else if (kind === "answered") {
        console.log(`[answered] ${payload.interaction}`);
      } else if (kind === "failed" || kind === "cancelled" || kind === "unknown") {
        console.log(`[${kind}] ${payload.text}`);
      } else {
        console.log(`[${kind}] ${typeof payload === "string" ? payload : JSON.stringify(payload)}`);
      }
    }
  }
}
async function main(argv: string[]) {
  const [cmd, ...args] = argv;
  if (!cmd || ["--help", "-h", "help"].includes(cmd)) { console.log(help); return; }
  if (cmd === "serve") return serve();
  if (cmd === "status") {
    const health = await daemonHealth();
    if (health) console.log(JSON.stringify({ running: true, ...health, url: origin, log: logPath }, null, 2));
    else {
      console.log(JSON.stringify({ running: false, port, home, log: logPath }, null, 2));
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === "stop" || cmd === "restart") {
    const { values } = parseArgs({ args, options: {
      drain: { type: "boolean" },
      timeout: { type: "string" },
    } });
    const opts = { drain: values.drain, timeoutMs: values.timeout ? Number(values.timeout) : undefined };
    const stopped = await stopDaemon(opts);
    if (cmd === "stop") { console.log(JSON.stringify(stopped, null, 2)); return; }
    await ensureDaemon();
    console.log(JSON.stringify({ running: true, ...await daemonHealth(), url: origin, log: logPath }, null, 2));
    return;
  }
  if (cmd === "logs") return showLogs(args);
  if (cmd === "board") {
    const { values } = parseArgs({ args, options: { print: { type: "boolean" }, "no-open": { type: "boolean" } } });
    const { url } = await remote("/board/link", {});
    console.log(url);
    if (!values.print && !values["no-open"] && process.stdout.isTTY) openBrowser(url);
    return;
  }
  if (cmd === "mcp") {
    const { positionals: [name], values: { room } } = parseArgs({ args, allowPositionals: true, options: { room: { type: "string" } } });
    if (name) {
      await ensureDaemon();
      const headers: Record<string, string> = { Authorization: `Bearer ${clientToken()}` };
      if (room) headers["x-agent-room"] = room;
      if (process.env.CLAUDE_CODE_SESSION_ID) headers["x-agent-room-conversation"] = `claude:${process.env.CLAUDE_CODE_SESSION_ID}`;
      if (!process.env.AGENT_ROOM_TOKEN) headers["x-agent-room-cwd"] = process.cwd();
      const client = new Client({ name: "agent-room-stdio", version: "0.1.0" }, { versionNegotiation: { mode: "auto" } });
      await client.connect(new StreamableHTTPClientTransport(new URL(`/mcp/${encodeURIComponent(name)}`, origin),
        { requestInit: { headers } }));
      serveStdio(() => new Upstream(client).proxy(name));
      return;
    }
    // Stdio workers (mcp: "stdio" profiles) receive their attempt token in the environment.
    serveStdio(ctx => makeMcp(ctx, (op, input, options) => remote(`/api/${op}`, input, { ...options, room }),
      process.env.AGENT_ROOM_TOKEN ? "acp" : undefined));
    return;
  }
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    cwd: { type: "string" }, room: { type: "string" }, work: { type: "string" }, key: { type: "string" },
    model: { type: "string" }, effort: { type: "string" }, "allow-all": { type: "boolean" }, "read-only": { type: "boolean" },
    mcp: { type: "string", multiple: true },
    query: { type: "string" }, all: { type: "boolean" }, refresh: { type: "boolean" },
    permissions: { type: "boolean" }, after: { type: "string" }, timeout: { type: "string" },
  } });
  const [address, ...rest] = positionals;
  const text = rest.join(" ");
  let op: Operation, input: unknown;
  switch (cmd) {
    case "context": op = "context"; input = { room: address }; break;
    case "mcps": op = "mcp_list"; input = { server: address, room: values.room }; break;
    case "share": op = "mcp_share"; input = { file: resolve(required(address, "MCP config file")) }; break;
    case "targets": op = "targets"; input = { target: address, model: values.model, query: values.query, all: values.all, refresh: values.refresh }; break;
    case "dispatch": {
      const receipt = await remote("/api/dispatch", { target: required(address, "target"), goal: required(text, "goal"),
        cwd: values.cwd || !values.work ? resolve(values.cwd ?? ".") : undefined,
        model: values.model, effort: values.effort, mcps: values.mcp,
        permissions: values["allow-all"] ? "allow_all" : values["read-only"] ? "read_only" : undefined,
        request_key: values.key, work: values.work, room: values.room, timeout_ms: 0 });
      if (receipt.delivery === "wake") {
        console.log(JSON.stringify(receipt, null, 2));
        return;
      }
      console.error(`Ctrl-C stops waiting; the worker continues.\n  agent-room wait ${receipt.work} --after ${receipt.after}\n  agent-room join ${receipt.attempt}`);
      const start = Date.now();
      const timer = process.stderr.isTTY && setInterval(() => {
        process.stderr.write(`\rWaiting for ${address}: ${Math.floor((Date.now() - start) / 1000)}s`);
      }, 1000);
      let result;
      try {
        result = await remote("/api/wait", { work: receipt.work, after: receipt.after, timeout_ms: 2147483647 });
      } finally {
        if (timer) {
          clearInterval(timer);
          process.stderr.write("\r\x1b[2K");
        }
      }
      console.log(JSON.stringify({ ...receipt, ...result }, null, 2));
      return;
    }
    case "read": case "inbox": op = "read"; input = { address, after: Number(values.after ?? 0), permissions: values.permissions }; break;
    case "wait": op = "wait"; input = { work: required(address, "work ID"), after: Number(values.after ?? 0), timeout_ms: Number(values.timeout ?? 30000) }; break;
    case "post": op = "post"; input = { to: required(address, "recipient"), text: required(text, "message") }; break;
    case "answer": {
      op = "answer";
      required(text, "JSON object or permission option ID");
      const answer = text.startsWith("{") ? JSON.parse(text) : { option: text, value: text };
      input = { interaction: required(address, "interaction ID"), answer };
      break;
    }
    case "cancel": op = "cancel"; input = { attempt: required(address, "attempt ID") }; break;
    case "resume": op = "resume"; input = { attempt: required(address, "attempt ID"), text: required(text, "prompt") }; break;
    case "join": return joinAttempt(required(address, "attempt ID"));
    case "call": {
      if (!address || !Object.hasOwn(inputs, address)) throw new Error(`Unknown operation ${address}`);
      op = address as Operation; input = JSON.parse(text || "{}"); break;
    }
    default: throw new Error(`Unknown command ${cmd}; see agent-room --help`);
  }
  const result = await remote(`/api/${op}`, input);
  if (cmd === "targets" && !address && !values.all && Array.isArray(result) && !result.length)
    console.error("No installed targets. Run agent-room targets --all to see configured targets.");
  console.log(JSON.stringify(result, null, 2));
}

main(process.argv.slice(2)).catch(error => {
  console.error(`agent-room: ${error.message}`);
  process.exitCode = 1;
});
