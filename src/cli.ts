#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Upstream } from "./shared-mcp.ts";
import { makeMcp } from "./mcp.ts";
import { inputs, type Artifact, type Entry, type Operation, type Receipt } from "./api.ts";
import { home, logPath, origin, port } from "./config.ts";
import { serve, remote, clientToken, daemonHealth, ensureDaemon, stopDaemon } from "./server.ts";

const help = `Agent Room · local cross-harness dispatch

  agent-room serve                         Start the daemon in the foreground
  agent-room status [--json]               Show background daemon status
  agent-room stop [--drain] [--timeout MS] [--json]     Stop the background daemon
  agent-room restart [--drain] [--timeout MS] [--json]  Restart the background daemon
  agent-room logs [--lines N] [--follow] [--json]       Show daemon logs
  agent-room mcp [SERVER] [--room ID]      Serve room tools or a named MCP over stdio
  agent-room context [ROOM] [--json]       Get a room ID or join a named room
  agent-room mcps [SERVER] [--room ID] [--json]         List shared servers or inspect one's catalog
  agent-room share FILE [--json]           Share all servers in another MCP config
  agent-room board [--cwd DIR] [--print] [--no-open] [--json]  Open the local board (or print its URL)
  agent-room targets [--details] [--all | TARGET [--model ID] [--query TEXT] [--refresh]] [--json]
                                           List installed targets, inspect a target or search model IDs
  agent-room dispatch TARGET GOAL [--cwd DIR] [--worktree] [--model ID] [--effort LEVEL] [--read-only | --allow-all]
                     [--mcp NAME ...] [--work ID] [--room ID] [--key KEY] [--no-live] [--no-prompt] [--json]
  agent-room inbox [MAILBOX] [--after N] [--json]       Recent work or mailbox entries
  agent-room read ADDRESS [--after N] [--permissions] [--json]  Work, attempt, room, mailbox or artifact
  agent-room wait WORK [WORK ...] [--after N] [--timeout MS] [--json]
  agent-room join ATTEMPT [--no-prompt]    Follow live output, answer prompts and track state (Ctrl-C detaches)
  agent-room answer INPUT JSON|CHOICE [--timeout MS] [--json]  Answer a form/question, or permission option ID (optional ": note")
  agent-room accept ATTEMPT [TEXT] [--json]  Promote an idle unsubmitted reply to submitted
  agent-room archive WORK [--cleanup-worktree] [--json]  Archive a work tree on the board
  agent-room unarchive WORK [--json]       Unarchive a work tree on the board
  agent-room post ADDRESS MESSAGE [--timeout MS] [--json]  Publish a note or continue a worker
  agent-room cancel ATTEMPT [--json]
  agent-room resume ATTEMPT PROMPT [--timeout MS] [--json]  Reconnect to an interrupted harness session
  agent-room call OPERATION JSON           Use the full room tool contract

Clients and MCP frontends auto-start the background daemon when needed.
In an interactive terminal, dispatch streams prose to stdout, progress to stderr, and prompts
for permissions, questions and forms inline (--no-live disables streaming; --no-prompt returns on
needs_input; --json or non-TTY pipes emit JSON). Ctrl-C stops waiting, not the worker.
With --work and no --cwd, dispatch continues in the previous attempt's directory.
--model and --effort default to the target profile's, then the harness's.
--read-only refuses edits and commands; --allow-all approves every permission request;
--mcp connects a shared MCP server to the worker. The worker's own dispatches inherit these three.
Set AGENT_ROOM_HOME and AGENT_ROOM_PORT for a separate room.`;

interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

interface SchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  default?: unknown;
}

interface PromptRequest {
  interaction: string;
  kind: "permission" | "question" | "form";
  text: string;
  options?: PermissionOption[];
  tool?: Record<string, unknown>;
  choices?: string[];
  schema?: {
    type?: string;
    properties?: Record<string, SchemaProperty>;
    required?: string[];
  };
}

const terminalNotices = new Set(["submitted", "turn_ended", "failed", "cancelled", "unknown"]);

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

function parseCliAnswer(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as Record<string, unknown>;
  const noted = /^([A-Za-z0-9._-]+)\s*:\s*(.+)$/s.exec(raw);
  if (noted && noted[2]!.trim()) return { option: noted[1]!, note: noted[2]!.trim(), value: raw };
  return { option: raw, value: raw };
}

function parsePermissionChoice(raw: string, options: PermissionOption[]): { option: string; note?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const exact = options.find(o => o.optionId === trimmed);
  if (exact) return { option: exact.optionId };
  const colon = trimmed.indexOf(":");
  const head = (colon >= 0 ? trimmed.slice(0, colon) : trimmed).trim();
  const note = colon >= 0 ? trimmed.slice(colon + 1).trim() : "";
  if (!head) return null;
  let selected: PermissionOption | undefined;
  if (/^\d+$/.test(head)) {
    const idx = Number(head);
    if (idx >= 1 && idx <= options.length) selected = options[idx - 1];
  }
  selected ??= options.find(o => o.optionId === head)
    ?? options.find(o => o.optionId.toLowerCase() === head.toLowerCase());
  if (!selected) return null;
  return note ? { option: selected.optionId, note } : { option: selected.optionId };
}

function isFlatFormSchema(schema: PromptRequest["schema"]): schema is NonNullable<PromptRequest["schema"]> & { properties: Record<string, SchemaProperty> } {
  const props = schema?.properties;
  if (!props) return false;
  const entries = Object.values(props);
  return entries.length > 0 && entries.every(s =>
    ["string", "number", "integer", "boolean"].includes(s.type ?? "") ||
    (Array.isArray(s.enum) && s.enum.length > 0),
  );
}

async function promptInteraction(req: PromptRequest, signal: AbortSignal): Promise<Record<string, unknown>> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const ask = (prompt: string) => rl.question(prompt, { signal });
  try {
    if (req.kind === "permission") {
      const options = req.options ?? [];
      console.error(`\n[permission] ${req.text}`);
      const toolTitle = typeof req.tool?.title === "string" ? req.tool.title
        : typeof req.tool?.tool_name === "string" ? req.tool.tool_name
        : typeof req.tool?.name === "string" ? req.tool.name : "";
      if (toolTitle && !req.text.includes(toolTitle)) console.error(`  Tool: ${toolTitle}`);
      options.forEach((opt, i) => console.error(`  [${i + 1}] ${opt.name} (${opt.optionId})`));
      for (;;) {
        const line = await ask(`Choice [1-${options.length}] (optional ": note" when rejecting): `);
        if (!options.length) {
          const trimmed = line.trim();
          if (trimmed) return { option: trimmed };
          continue;
        }
        const parsed = parsePermissionChoice(line, options);
        if (parsed) return parsed;
        console.error(`  Enter 1-${options.length} or an option ID (${options.map(o => o.optionId).join(", ")}).`);
      }
    }

    if (req.kind === "question") {
      console.error(`\n[question] ${req.text}`);
      const choices = req.choices ?? [];
      if (choices.length) {
        choices.forEach((choice, i) => console.error(`  [${i + 1}] ${choice}`));
        for (;;) {
          const line = (await ask(`Choice [1-${choices.length}] or custom answer: `)).trim();
          if (!line) continue;
          if (/^\d+$/.test(line)) {
            const idx = Number(line);
            if (idx >= 1 && idx <= choices.length) return { value: choices[idx - 1]! };
          }
          return { value: line };
        }
      }
      for (;;) {
        const line = (await ask("Answer: ")).trim();
        if (line) return { value: line };
      }
    }

    console.error(`\n[form] ${req.text}`);
    if (isFlatFormSchema(req.schema)) {
      const requiredSet = new Set(req.schema.required ?? []);
      const values: Record<string, unknown> = {};
      for (const [name, prop] of Object.entries(req.schema.properties)) {
        const label = prop.title ?? prop.description ?? name;
        const isReq = requiredSet.has(name);
        if (Array.isArray(prop.enum) && prop.enum.length > 0) {
          console.error(`  ${label}:`);
          prop.enum.forEach((v, i) => console.error(`    [${i + 1}] ${String(v)}`));
          const defHint = prop.default !== undefined ? ` [${String(prop.default)}]` : !isReq ? " (optional)" : "";
          for (;;) {
            const raw = (await ask(`  ${name} [1-${prop.enum.length}]${defHint}: `)).trim();
            if (!raw) {
              if (prop.default !== undefined) { values[name] = prop.default; break; }
              if (!isReq) break;
              continue;
            }
            if (/^\d+$/.test(raw)) {
              const idx = Number(raw);
              if (idx >= 1 && idx <= prop.enum.length) { values[name] = prop.enum[idx - 1]; break; }
            }
            const exact = prop.enum.find(v => String(v) === raw);
            if (exact !== undefined) { values[name] = exact; break; }
            console.error(`  Choose 1-${prop.enum.length} or one of: ${prop.enum.map(String).join(", ")}`);
          }
        } else if (prop.type === "boolean") {
          const hint = prop.default === true ? "[Y/n]" : prop.default === false ? "[y/N]" : isReq ? "[y/n]" : "[y/n, optional]";
          for (;;) {
            const raw = (await ask(`  ${label} ${hint}: `)).trim().toLowerCase();
            if (!raw) {
              if (prop.default !== undefined) { values[name] = Boolean(prop.default); break; }
              if (!isReq) break;
              continue;
            }
            if (["y", "yes", "true", "1"].includes(raw)) { values[name] = true; break; }
            if (["n", "no", "false", "0"].includes(raw)) { values[name] = false; break; }
            console.error("  Enter y or n.");
          }
        } else if (prop.type === "number" || prop.type === "integer") {
          const defHint = prop.default !== undefined ? ` [${String(prop.default)}]` : !isReq ? " (optional)" : "";
          for (;;) {
            const raw = (await ask(`  ${label}${defHint}: `)).trim();
            if (!raw) {
              if (prop.default !== undefined) { values[name] = Number(prop.default); break; }
              if (!isReq) break;
              continue;
            }
            const num = Number(raw);
            if (Number.isFinite(num) && (prop.type !== "integer" || Number.isInteger(num))) {
              values[name] = num;
              break;
            }
            console.error(prop.type === "integer" ? "  Enter a valid integer." : "  Enter a valid number.");
          }
        } else {
          const defHint = prop.default !== undefined ? ` [${String(prop.default)}]` : !isReq ? " (optional)" : "";
          for (;;) {
            const val = (await ask(`  ${label}${defHint}: `)).replace(/\r$/, "");
            if (!val.trim()) {
              if (prop.default !== undefined) { values[name] = String(prop.default); break; }
              if (!isReq) break;
              continue;
            }
            values[name] = val;
            break;
          }
        }
      }
      return values;
    }

    if (req.schema) console.error(`  Schema: ${JSON.stringify(req.schema)}`);
    for (;;) {
      const raw = (await ask("JSON object: ")).trim();
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {}
      console.error("  Enter a valid JSON object (e.g. {\"key\": \"value\"}).");
    }
  } finally {
    rl.close();
  }
}

async function showLogs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    lines: { type: "string", short: "n" },
    follow: { type: "boolean", short: "f" },
    json: { type: "boolean" },
  } });
  if (!existsSync(logPath)) {
    if (values.json) console.log(JSON.stringify({ log: logPath, exists: false, lines: [] }, null, 2));
    else console.error(`No log file at ${logPath}`);
    return;
  }
  const n = Math.max(0, Number(values.lines ?? 100));
  const content = readFileSync(logPath, "utf8");
  const lines = content.split("\n");
  const tail = n === 0 ? "" : lines.slice(-n - (content.endsWith("\n") ? 1 : 0)).join("\n");
  if (values.json && !values.follow) {
    const trimmed = tail.endsWith("\n") ? tail.slice(0, -1) : tail;
    console.log(JSON.stringify({ log: logPath, exists: true, lines: trimmed ? trimmed.split("\n") : [] }, null, 2));
    return;
  }
  if (tail) process.stdout.write(tail.endsWith("\n") ? tail : `${tail}\n`);
  if (!values.follow) return;
  let offset = statSync(logPath).size;
  await new Promise<void>(resolvePromise => {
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
    const done = () => { clearInterval(timer); resolvePromise(); };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
}

function connectSigint() {
  const controller = new AbortController();
  let detached = false;
  const onSigint = () => { detached = true; controller.abort(); };
  process.once("SIGINT", onSigint);
  return {
    controller,
    isDetached: () => detached,
    cleanup: () => { process.off("SIGINT", onSigint); },
  };
}

function printNeedsInputSummary(req: PromptRequest, attempt: string, work: string, after: number) {
  console.error(`\n[${req.kind}] ${req.interaction} (${attempt} · ${work}): ${req.text}`);
  for (const opt of req.options ?? []) console.error(`  ${opt.optionId}: ${opt.name}`);
  for (const choice of req.choices ?? []) console.error(`  ${choice}`);
  if (req.schema) console.error(`  schema: ${JSON.stringify(req.schema)}`);
  const example = req.kind === "permission" ? (req.options?.[0]?.optionId ?? "<option>")
    : req.kind === "question" ? "'<answer>'" : "'{\"field\":\"value\"}'";
  console.error(`  Answer: agent-room answer ${req.interaction} ${example}`);
  console.error(`  Wait:   agent-room wait ${work} --after ${after}`);
}

function printTerminalFooter(
  kind: string,
  receipt: { attempt: string; work: string },
  payload: { text?: string; stopReason?: string; artifacts?: Artifact[] },
) {
  const artifacts = payload.artifacts ?? [];
  if (kind === "submitted") {
    console.error(`[submitted] ${receipt.attempt} · ${receipt.work}`);
    for (const file of artifacts) console.error(`  artifact: ${file.filename} (${file.id})`);
  } else if (kind === "turn_ended") {
    const reason = payload.stopReason ? ` (${payload.stopReason})` : "";
    console.error(`[turn_ended] ${receipt.attempt} · ${receipt.work}${reason} — idle, not submitted`);
    for (const file of artifacts) console.error(`  artifact: ${file.filename} (${file.id})`);
    console.error(`  Continue: agent-room post ${receipt.attempt} '...'`);
    console.error(`  Accept:   agent-room accept ${receipt.attempt}`);
  } else {
    const detail = payload.text ? `: ${payload.text}` : "";
    console.error(`[${kind}] ${receipt.attempt} · ${receipt.work}${detail}`);
    if (kind === "unknown") console.error(`  Resume: agent-room resume ${receipt.attempt} '...'`);
  }
}

function ensureFinalProsePrinted(
  kind: string,
  payload: { text?: string; stopReason?: string },
  turnText: string,
  midLine: boolean,
) {
  if (midLine) process.stdout.write("\n");
  if (kind !== "submitted" && kind !== "turn_ended") return;
  const finalText = payload.text ?? "";
  if (!finalText.trim()) return;
  if (kind === "turn_ended" && payload.stopReason && finalText === `Turn ended: ${payload.stopReason}`) return;
  const finalTrimmed = finalText.trim();
  const streamedTrimmed = turnText.trim();
  if (streamedTrimmed === finalTrimmed || streamedTrimmed.endsWith(`\n${finalTrimmed}`)) return;
  process.stdout.write(finalText.endsWith("\n") ? finalText : `${finalText}\n`);
}

async function liveInteraction(interaction: string): Promise<{ details?: Record<string, unknown>; question?: string } | null> {
  try {
    return await remote("/api/interaction", { interaction }) as { details?: Record<string, unknown>; question?: string };
  } catch {
    return null;
  }
}

async function dispatchInteractive(target: string, receipt: Receipt, opts: { noLive: boolean; noPrompt: boolean }) {
  console.error(`[${receipt.attempt}] ${target} · ${receipt.work} (Ctrl-C detaches; worker continues)`);
  const canPrompt = Boolean(process.stdin.isTTY && !opts.noPrompt);
  const { controller, isDetached, cleanup } = connectSigint();
  let waitCursor = receipt.after;

  try {
    if (!opts.noLive) {
      await ensureDaemon();
      const response = await fetch(`${origin}/events/${encodeURIComponent(receipt.attempt)}`, {
        timeout: false,
        headers: { Authorization: `Bearer ${clientToken()}` },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(((await response.json()) as { error: string }).error);

      let buffer = "";
      const shownTools = new Map<string, boolean>();
      let turnText = "";
      let midLine = false;
      let thinkingShown = false;
      let completed = false;

      try {
        for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
          buffer += chunk;
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const lines = buffer.slice(0, end).split("\n");
            buffer = buffer.slice(end + 2);
            const kind = lines.find(l => l.startsWith("event: "))?.slice(7);
            const dataLine = lines.find(l => l.startsWith("data: "));
            if (!kind || !dataLine) continue;
            const payload = JSON.parse(dataLine.slice(6));

            if (kind === "session" || kind === "answered") continue;
            if (kind === "prompt") {
              turnText = "";
              shownTools.clear();
              thinkingShown = false;
              continue;
            }
            if (kind === "text") {
              thinkingShown = false;
              turnText += payload;
              process.stdout.write(payload);
              if (payload) midLine = !payload.endsWith("\n");
              continue;
            }
            if (kind === "thought") {
              if (!thinkingShown) {
                if (midLine) process.stderr.write("\n");
                console.error("Thinking…");
                thinkingShown = true;
              }
              continue;
            }
            thinkingShown = false;
            if (kind === "tool") {
              const label = payload.name || payload.kind || payload.title;
              if (payload.id) {
                const named = shownTools.get(payload.id);
                if (named || (named === false && !label)) continue;
                shownTools.set(payload.id, Boolean(label));
              }
              if (midLine) process.stderr.write("\n");
              console.error(label ? `Tool: ${label}` : "Using tool…");
              continue;
            }
            if (kind === "plan") {
              const active = payload.find((step: { status: string; content?: string }) => step.status === "in_progress");
              if (midLine) process.stderr.write("\n");
              console.error(`[plan] ${active?.content ?? `${payload.length} steps`}`);
              continue;
            }
            if (kind === "needs_input" && ["permission", "question", "form"].includes(payload.kind)) {
              const live = await liveInteraction(payload.interaction);
              if (!live) continue;
              const req: PromptRequest = {
                ...live.details,
                ...payload,
                interaction: payload.interaction,
                kind: payload.kind,
                text: payload.text ?? live.question ?? "",
              };
              if (midLine) {
                process.stdout.write("\n");
                midLine = false;
              }
              if (canPrompt) {
                const answer = await promptInteraction(req, controller.signal);
                await remote("/api/answer", { interaction: req.interaction, answer }, { signal: controller.signal });
                continue;
              }
              completed = true;
              controller.abort();
              const waited = await remote("/api/wait", { work: receipt.work, after: waitCursor, timeout_ms: 1000 });
              if (typeof waited.after === "number") waitCursor = waited.after;
              printNeedsInputSummary(req, receipt.attempt, receipt.work, waitCursor);
              return;
            }
            if (terminalNotices.has(kind)) {
              ensureFinalProsePrinted(kind, payload, turnText, midLine);
              midLine = false;
              printTerminalFooter(kind, receipt, payload);
              completed = true;
              controller.abort();
              return;
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted && !isDetached()) throw error;
      }
      if (completed || isDetached()) return;
      if (midLine) process.stdout.write("\n");
    }

    while (!isDetached()) {
      const result = await remote("/api/wait", { work: receipt.work, after: waitCursor, timeout_ms: 2147483647 }, { signal: controller.signal });
      waitCursor = result.after;
      const entry = result.entry as Entry | undefined;
      if (entry?.kind === "needs_input" && ["permission", "question", "form"].includes(String(entry.data.kind))) {
        const req: PromptRequest = {
          ...entry.data,
          interaction: String(entry.data.interaction),
          kind: entry.data.kind as PromptRequest["kind"],
          text: entry.text,
        };
        if (canPrompt) {
          const answer = await promptInteraction(req, controller.signal);
          await remote("/api/answer", { interaction: req.interaction, answer }, { signal: controller.signal });
          continue;
        }
        printNeedsInputSummary(req, receipt.attempt, receipt.work, waitCursor);
        return;
      }
      const kind = entry?.kind ?? String(result.state);
      const payload = {
        text: entry?.text,
        stopReason: typeof entry?.data.stopReason === "string" ? entry.data.stopReason : undefined,
        artifacts: entry?.data.artifacts,
      };
      ensureFinalProsePrinted(kind, payload, "", false);
      printTerminalFooter(kind, receipt, payload);
      return;
    }
  } catch (error) {
    if (isDetached()) {
      console.error(`\nDetached from ${receipt.attempt}; worker continues.\n  agent-room wait ${receipt.work} --after ${waitCursor}\n  agent-room join ${receipt.attempt}`);
      return;
    }
    throw error;
  } finally {
    cleanup();
  }
}

async function joinAttempt(id: string, opts: { noPrompt: boolean }) {
  await ensureDaemon();
  const { controller, isDetached, cleanup } = connectSigint();
  const canPrompt = Boolean(process.stdin.isTTY && process.stdout.isTTY && !opts.noPrompt);
  try {
    const response = await fetch(`${origin}/events/${encodeURIComponent(id)}`, {
      timeout: false,
      headers: { Authorization: `Bearer ${clientToken()}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(((await response.json()) as { error: string }).error);
    let buffer = "";
    const shownTools = new Map<string, boolean>();
    let turnText = "";
    let midLine = false;
    try {
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const lines = buffer.slice(0, end).split("\n");
          buffer = buffer.slice(end + 2);
          const kind = lines.find(l => l.startsWith("event: "))?.slice(7);
          const dataLine = lines.find(l => l.startsWith("data: "));
          if (!kind || !dataLine) continue;
          const payload = JSON.parse(dataLine.slice(6));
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
            if (canPrompt) {
              const live = await liveInteraction(payload.interaction);
              if (live) {
                const req: PromptRequest = {
                  ...live.details,
                  ...payload,
                  interaction: payload.interaction,
                  kind: payload.kind,
                  text: payload.text ?? live.question ?? "",
                };
                const answer = await promptInteraction(req, controller.signal);
                await remote("/api/answer", { interaction: req.interaction, answer }, { signal: controller.signal });
                continue;
              }
            }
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
    } catch (error) {
      if (!controller.signal.aborted && !isDetached()) throw error;
    }
  } finally {
    cleanup();
  }
}

function isProgressSnapshot(value: unknown): value is Record<string, any> {
  return Boolean(
    value && typeof value === "object" && !Array.isArray(value) &&
    ("tool_calls" in value || "attempt" in value || "last_tool" in value || "plan" in value || "last_output" in value),
  );
}

function formatProgressSummary(progress: Record<string, any>): string {
  const parts: string[] = [];
  if (typeof progress.tool_calls === "number") {
    parts.push(`${progress.tool_calls} ${progress.tool_calls === 1 ? "tool" : "tools"}`);
  }
  if (progress.last_tool && typeof progress.last_tool === "object") {
    const name = typeof progress.last_tool.name === "string" ? progress.last_tool.name.trim() : "";
    const title = typeof progress.last_tool.title === "string" ? progress.last_tool.title.trim() : "";
    const label = name && title && title !== name && !title.startsWith(name) ? `${name}: ${title}` : (title || name);
    const status = typeof progress.last_tool.status === "string" && progress.last_tool.status
      ? ` (${progress.last_tool.status})` : "";
    if (label) parts.push(`last: ${label}${status}`);
  }
  if (progress.plan && typeof progress.plan === "object" && typeof progress.plan.total === "number") {
    const completed = typeof progress.plan.completed === "number" ? progress.plan.completed : 0;
    const current = typeof progress.plan.current === "string" && progress.plan.current.trim()
      ? `: ${progress.plan.current.trim()}` : "";
    parts.push(`plan ${completed}/${progress.plan.total}${current}`);
  }
  if (typeof progress.last_output === "string" && progress.last_output.trim()) {
    const compact = progress.last_output.replace(/\s+/g, " ").trim();
    parts.push(`output: ${compact.length > 80 ? `${compact.slice(0, 80)}…` : compact}`);
  }
  if (!parts.length && typeof progress.state === "string") parts.push(progress.state);
  return parts.join(" · ");
}

function appendProgressLines(lines: string[], progress: unknown) {
  if (!progress || typeof progress !== "object") return;
  if (isProgressSnapshot(progress)) {
    const summary = formatProgressSummary(progress);
    if (summary) lines.push(`  progress: ${summary}`);
    return;
  }
  for (const [work, item] of Object.entries(progress as Record<string, unknown>)) {
    if (!isProgressSnapshot(item)) continue;
    const summary = formatProgressSummary(item);
    if (summary) lines.push(`  progress (${work}): ${summary}`);
  }
}

function formatWaitedFollowup(base: string, result: any): string {
  if (!result?.timeout && !result?.entry) return base;
  const lines = [base];
  if (result.timeout) {
    lines.push(result.work
      ? `[timeout] ${result.work} (${result.state}) · after ${result.after}`
      : "[timeout]");
    appendProgressLines(lines, result.progress);
    return lines.join("\n");
  }
  const e = result.entry as Entry;
  lines.push(`[${e.kind}] ${result.work ?? e.work} (${result.state ?? e.kind}) · after ${result.after ?? e.cursor}`);
  if (e.text) lines.push(e.text);
  if (e.kind === "needs_input" && typeof e.data?.interaction === "string") {
    lines.push(`  interaction: ${e.data.interaction}`);
  }
  for (const f of e.data?.artifacts ?? []) lines.push(`  artifact: ${f.filename} (${f.id})`);
  appendProgressLines(lines, result.progress);
  return lines.join("\n");
}

function formatTtyResult(cmd: string, result: any, fallbackAddress?: string): string {
  switch (cmd) {
    case "context":
      return result.room;
    case "archive":
    case "unarchive":
      return `${result.archived ? "Archived" : "Unarchived"} ${result.work}`;
    case "accept":
      return result.text
        ? `[submitted] ${result.attempt ?? fallbackAddress} · ${result.work}\n${result.text}`
        : `[submitted] ${result.attempt ?? fallbackAddress}`;
    case "cancel":
      return `[${result.state}] ${result.attempt}`;
    case "resume":
      return formatWaitedFollowup(`[resumed] ${result.attempt ?? fallbackAddress} · ${result.work} (after ${result.after})`, result);
    case "post":
      return formatWaitedFollowup(`[posted] -> ${result.recipient ?? fallbackAddress} (cursor ${result.cursor})`, result);
    case "answer":
      return formatWaitedFollowup(`[answered] ${result.data?.interaction ?? fallbackAddress}`, result);
    case "share":
      return Array.isArray(result)
        ? (result.length ? `Shared MCP servers: ${result.join(", ")}` : "No shared MCP servers found.")
        : JSON.stringify(result, null, 2);
    case "mcps": {
      if (Array.isArray(result)) return result.length ? result.join("\n") : "No shared MCP servers configured.";
      const lines = [`Room: ${result.room}`];
      const tools = result.tools ?? [];
      const resources = result.resources ?? [];
      const prompts = result.prompts ?? [];
      lines.push(`Tools (${tools.length}): ${tools.map((t: { name: string }) => t.name).join(", ") || "none"}`);
      if (resources.length) lines.push(`Resources (${resources.length}): ${resources.map((r: { uri: string }) => r.uri).join(", ")}`);
      if (prompts.length) lines.push(`Prompts (${prompts.length}): ${prompts.map((p: { name: string }) => p.name).join(", ")}`);
      return lines.join("\n");
    }
    case "targets": {
      if (Array.isArray(result)) {
        if (!result.length) return "No installed targets.";
        if (typeof result[0] === "string") return result.join("\n");
        return result.map((t: {
          name: string;
          installed?: boolean;
          driver?: string;
          mcp?: string;
          readOnly?: string;
          defaultModel?: string | null;
          defaultEffort?: string | null;
        }) => {
          const mark = t.installed === false ? "✗" : "✓";
          const meta: string[] = [];
          if (t.driver) meta.push(`driver=${t.driver}`);
          if (t.mcp) meta.push(`mcp=${t.mcp}`);
          if (t.readOnly) meta.push(`read-only=${t.readOnly}`);
          if (t.defaultModel) meta.push(`model=${t.defaultModel}`);
          if (t.defaultEffort) meta.push(`effort=${t.defaultEffort}`);
          return meta.length ? `${mark} ${t.name} (${meta.join(", ")})` : `${mark} ${t.name}`;
        }).join("\n");
      }
      if (Array.isArray(result.models)) {
        const header = result.total ? `Matches (${result.models.length} of ${result.total}):` : `Matches (${result.models.length}):`;
        return result.models.length ? `${header}\n${result.models.join("\n")}` : "No matching models.";
      }
      if (result.installed === false) return `${result.name}: not installed (${result.message})`;
      const lines = [`${result.name} (${[result.command, ...(result.args ?? [])].join(" ")})`];
      if (result.capabilities && typeof result.capabilities === "object") {
        const cap = result.capabilities as { driver?: string; mcp?: string; readOnly?: string };
        const capParts = [
          cap.driver && `driver=${cap.driver}`,
          cap.mcp && `mcp=${cap.mcp}`,
          cap.readOnly && `read-only=${cap.readOnly}`,
        ].filter(Boolean);
        if (capParts.length) lines.push(`  capabilities: ${capParts.join(", ")}`);
      }
      const model = result.available?.model;
      if (model) {
        const vals = Array.isArray(model.values) ? model.values.join(", ") : model.hint;
        lines.push(`  model: default=${model.default ?? "auto"} (${vals})`);
      }
      const effort = result.available?.effort;
      if (effort) {
        const vals = Array.isArray(effort.values) ? effort.values.join(", ") : "";
        lines.push(`  effort: default=${effort.default ?? "auto"}${vals ? ` (${vals})` : ""}`);
      }
      return lines.join("\n");
    }
    case "inbox":
    case "read": {
      if (Array.isArray(result)) {
        if (!result.length) return "No recent work.";
        return result.map((r: { state: string; work: string; id: string; target: string; goal: string }) =>
          `[${r.state}] ${r.work} (${r.id}) · ${r.target} — ${r.goal}`).join("\n");
      }
      if (typeof result.path === "string" && typeof result.filename === "string") {
        const artLines = [`${result.filename} (${result.id}) · ${result.size} bytes`, `  path: ${result.path}`];
        if (typeof result.text === "string") {
          if (result.text.length > 0) {
            artLines.push("", result.text.endsWith("\n") ? result.text.slice(0, -1) : result.text);
          }
          if (result.truncated) {
            const detail = typeof result.next_offset === "number"
              ? `: ${result.bytes_read ?? result.next_offset} of ${result.size} bytes shown, next_offset=${result.next_offset}`
              : "";
            artLines.push(`  … [truncated${detail}]`);
          }
        }
        return artLines.join("\n");
      }
      const lines: string[] = [];
      if (result.attempt) {
        const a = result.attempt;
        lines.push(`[${a.state}] ${a.work} (${a.id}) · ${a.target} · ${a.cwd}`);
        lines.push(`  goal: ${a.goal}`);
      } else if (result.address) {
        lines.push(`Address: ${result.address}`);
      }
      appendProgressLines(lines, result.progress);
      for (const e of result.entries as Entry[]) {
        lines.push(`[#${e.cursor} ${e.kind}] ${e.text}`);
        for (const f of e.data.artifacts ?? []) lines.push(`  artifact: ${f.filename} (${f.id})`);
      }
      lines.push(`after: ${result.after}`);
      return lines.join("\n");
    }
    case "wait": {
      if (result.timeout) {
        const lines: string[] = [];
        if (result.states) {
          const summary = Object.entries(result.states)
            .map(([w, s]) => `${w}=${String(s)} (after ${result.cursors?.[w] ?? 0})`)
            .join(", ");
          lines.push(`[timeout] ${summary}`);
        } else {
          lines.push(`[timeout] ${result.work} (${result.state}) · after ${result.after}`);
        }
        appendProgressLines(lines, result.progress);
        return lines.join("\n");
      }
      if (result.entry) {
        const e = result.entry as Entry;
        const lines = [`[${e.kind}] ${result.work} (${result.state}) · after ${result.after}`];
        if (e.text) lines.push(e.text);
        for (const f of e.data.artifacts ?? []) lines.push(`  artifact: ${f.filename} (${f.id})`);
        if (result.cursors) {
          lines.push(`  cursors: ${Object.entries(result.cursors).map(([w, c]) => `${w}=${String(c)}`).join(", ")}`);
        }
        return lines.join("\n");
      }
      if (result.states) {
        const summary = Object.entries(result.states)
          .map(([w, s]) => `${w}=${String(s)} (after ${result.cursors?.[w] ?? 0})`)
          .join(", ");
        return `[settled] ${summary}`;
      }
      return `[${result.state}] ${result.work} · after ${result.after}`;
    }
    default:
      return JSON.stringify(result, null, 2);
  }
}

async function main(argv: string[]) {
  const [cmd, ...args] = argv;
  if (!cmd || ["--help", "-h", "help"].includes(cmd)) { console.log(help); return; }
  const dashDash = args.indexOf("--");
  const flagArgs = dashDash >= 0 ? args.slice(0, dashDash) : args;
  if (flagArgs.includes("--help") || flagArgs.includes("-h")) { console.log(help); return; }

  if (cmd === "serve") return serve();
  if (cmd === "status") {
    const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
    const asJson = !process.stdout.isTTY || Boolean(values.json);
    const health = await daemonHealth();
    if (health) {
      if (asJson) console.log(JSON.stringify({ running: true, ...health, url: origin, log: logPath }, null, 2));
      else console.log(`Agent Room running (pid ${health.pid}) at ${origin}\n  home: ${health.home}\n  workers: ${health.activeWorkers} active, ${health.warmWorkers} warm${health.draining ? " (draining)" : ""} · shared MCPs: ${health.sharedMcps}\n  log: ${logPath}`);
    } else {
      if (asJson) console.log(JSON.stringify({ running: false, port, home, log: logPath }, null, 2));
      else console.log(`Agent Room stopped (${origin})\n  home: ${home}\n  log: ${logPath}`);
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === "stop" || cmd === "restart") {
    const { values } = parseArgs({ args, options: {
      drain: { type: "boolean" },
      timeout: { type: "string" },
      json: { type: "boolean" },
    } });
    const asJson = !process.stdout.isTTY || Boolean(values.json);
    const opts = { drain: values.drain, timeoutMs: values.timeout ? Number(values.timeout) : undefined };
    const stopped = await stopDaemon(opts);
    if (cmd === "stop") {
      if (asJson) console.log(JSON.stringify(stopped, null, 2));
      else console.log(stopped.stopped ? `Stopped Agent Room${stopped.pid ? ` (pid ${stopped.pid})` : ""}.` : "Agent Room is not running.");
      return;
    }
    await ensureDaemon();
    const health = await daemonHealth();
    if (asJson) console.log(JSON.stringify({ running: true, ...health, url: origin, log: logPath }, null, 2));
    else console.log(`Restarted Agent Room${health ? ` (pid ${health.pid})` : ""} at ${origin}`);
    return;
  }
  if (cmd === "logs") return showLogs(args);
  if (cmd === "board") {
    const { values } = parseArgs({ args, options: {
      print: { type: "boolean" },
      "no-open": { type: "boolean" },
      cwd: { type: "string" },
      json: { type: "boolean" },
    } });
    const dir = values.cwd ? resolve(values.cwd) : process.cwd();
    const res = await remote("/board/link", { cwd: dir }, { cwd: dir });
    const { url } = res;
    if (values.json) console.log(JSON.stringify(res, null, 2));
    else console.log(url);
    if (!values.print && !values["no-open"] && !values.json && process.stdout.isTTY) openBrowser(url);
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
    let joinedRoom: string | undefined = room;
    serveStdio(ctx => makeMcp(ctx, async (op, input, options) => {
      const hasIdentity = Boolean(options.session || process.env.CLAUDE_CODE_SESSION_ID || process.env.AGENT_ROOM_TOKEN);
      const explicitRoom = input && typeof input === "object" && "room" in input && typeof (input as { room?: unknown }).room === "string"
        ? (input as { room: string }).room
        : undefined;
      const effectiveRoom = hasIdentity ? room : (room ?? (explicitRoom ? undefined : joinedRoom));
      const res = await remote(`/api/${op}`, input, { ...options, room: effectiveRoom });
      if (!hasIdentity && !room && op === "context" && res && typeof res === "object" && typeof (res as { room?: unknown }).room === "string") {
        joinedRoom = (res as { room: string }).room;
      }
      return res;
    }, process.env.AGENT_ROOM_TOKEN ? "acp" : undefined));
    return;
  }
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    cwd: { type: "string" }, room: { type: "string" }, work: { type: "string" }, key: { type: "string" },
    worktree: { type: "boolean" }, "cleanup-worktree": { type: "boolean" },
    model: { type: "string" }, effort: { type: "string" }, "allow-all": { type: "boolean" }, "read-only": { type: "boolean" },
    mcp: { type: "string", multiple: true },
    query: { type: "string" }, all: { type: "boolean" }, details: { type: "boolean" }, refresh: { type: "boolean" },
    permissions: { type: "boolean" }, after: { type: "string" }, timeout: { type: "string" },
    json: { type: "boolean" }, "no-live": { type: "boolean" }, "no-prompt": { type: "boolean" },
  } });
  const asJson = !process.stdout.isTTY || Boolean(values.json);
  const [address, ...rest] = positionals;
  const text = rest.join(" ");
  const emit = (result: unknown) => {
    if (asJson || cmd === "call") console.log(JSON.stringify(result, null, 2));
    else console.log(formatTtyResult(cmd, result, address));
  };

  let op: Operation, input: unknown;
  switch (cmd) {
    case "context": op = "context"; input = { room: address }; break;
    case "mcps": op = "mcp_list"; input = { server: address, room: values.room }; break;
    case "share": op = "mcp_share"; input = { file: resolve(required(address, "MCP config file")) }; break;
    case "targets": op = "targets"; input = { target: address, model: values.model, query: values.query, all: values.all, details: values.details, refresh: values.refresh }; break;
    case "dispatch": {
      const target = required(address, "target");
      const receipt = await remote("/api/dispatch", {
        target,
        goal: required(text, "goal"),
        cwd: values.cwd || !values.work ? resolve(values.cwd ?? ".") : undefined,
        ...(values.worktree ? { worktree: true } : {}),
        model: values.model,
        effort: values.effort,
        mcps: values.mcp,
        permissions: values["allow-all"] ? "allow_all" : values["read-only"] ? "read_only" : undefined,
        request_key: values.key,
        work: values.work,
        room: values.room,
        timeout_ms: 0,
      }) as Receipt;
      if (receipt.delivery === "wake") {
        if (asJson) console.log(JSON.stringify(receipt, null, 2));
        else console.log(`[${receipt.attempt}] ${target} · ${receipt.work} (wake -> ${receipt.reply_to})`);
        return;
      }
      if (asJson) {
        console.error(`Ctrl-C stops waiting; the worker continues.\n  agent-room wait ${receipt.work} --after ${receipt.after}\n  agent-room join ${receipt.attempt}`);
        const start = Date.now();
        const timer = process.stderr.isTTY && setInterval(() => {
          process.stderr.write(`\rWaiting for ${target}: ${Math.floor((Date.now() - start) / 1000)}s`);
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
      await dispatchInteractive(target, receipt, {
        noLive: Boolean(values["no-live"]),
        noPrompt: Boolean(values["no-prompt"]),
      });
      return;
    }
    case "read": case "inbox": op = "read"; input = { address, after: Number(values.after ?? 0), permissions: values.permissions }; break;
    case "wait": {
      required(address, "work ID");
      const after = Number(values.after ?? 0);
      const timeout_ms = Number(values.timeout ?? 30000);
      const waitPayload = positionals.length === 1
        ? { work: address, after, timeout_ms }
        : { works: positionals.map(w => ({ work: w, after })), timeout_ms };
      emit(await remote("/api/wait", waitPayload));
      return;
    }
    case "archive":
    case "unarchive": {
      const archivePayload: Record<string, unknown> = { work: required(address, "work ID"), archived: cmd === "archive" };
      if (cmd === "archive" && values["cleanup-worktree"]) archivePayload.cleanup_worktree = true;
      emit(await remote("/api/archive", archivePayload));
      return;
    }
    case "accept": {
      const attempt = required(address, "attempt ID");
      let resolvedText = text;
      if (!resolvedText.trim()) {
        const view = await remote("/api/read", { address: attempt }) as { entries: Entry[] };
        const latestTurn = [...view.entries].reverse().find(e => e.kind === "turn_ended" && e.text.trim());
        if (!latestTurn) throw new Error(`No unsubmitted turn_ended reply found for ${attempt}; pass TEXT explicitly`);
        resolvedText = latestTurn.text;
      }
      emit(await remote("/api/submit", { attempt, text: resolvedText }));
      return;
    }
    case "post": {
      op = "post";
      input = {
        to: required(address, "recipient"),
        text: required(text, "message"),
        ...(values.timeout !== undefined ? { timeout_ms: Number(values.timeout) } : {}),
      };
      break;
    }
    case "answer": {
      op = "answer";
      required(text, "JSON object or permission option ID");
      input = {
        interaction: required(address, "interaction ID"),
        answer: parseCliAnswer(text),
        ...(values.timeout !== undefined ? { timeout_ms: Number(values.timeout) } : {}),
      };
      break;
    }
    case "cancel": op = "cancel"; input = { attempt: required(address, "attempt ID") }; break;
    case "resume": {
      op = "resume";
      input = {
        attempt: required(address, "attempt ID"),
        text: required(text, "prompt"),
        ...(values.timeout !== undefined ? { timeout_ms: Number(values.timeout) } : {}),
      };
      break;
    }
    case "join": return joinAttempt(required(address, "attempt ID"), { noPrompt: Boolean(values["no-prompt"]) });
    case "call": {
      if (!address || !Object.hasOwn(inputs, address)) throw new Error(`Unknown operation ${address}`);
      op = address as Operation; input = JSON.parse(text || "{}"); break;
    }
    default: throw new Error(`Unknown command ${cmd}; see agent-room --help`);
  }
  const result = await remote(`/api/${op}`, input);
  if (cmd === "targets" && !address && !values.all && Array.isArray(result) && !result.length)
    console.error("No installed targets. Run agent-room targets --all to see configured targets.");
  emit(result);
}

main(process.argv.slice(2)).catch(error => {
  console.error(`agent-room: ${error.message}`);
  process.exitCode = 1;
});
