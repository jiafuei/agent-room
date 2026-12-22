import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { Writable, Readable } from "node:stream";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { HttpError, type JsonAnswer, type Worker, type WorkerHost } from "./api.ts";
import type { Profile } from "./config.ts";

// A read-only Claude worker gets only these built-in tools; Room refuses any other permission request.
export const claudeReadTools = ["Read", "Grep", "Glob", "WebFetch", "WebSearch"];

type Choices = { values: string[]; default?: string; hint?: string };
type DescribeResult = { model?: Choices; effort?: Choices };
const DESCRIBE_TTL_MS = 10 * 60_000;
const describeCache = new Map<string, { expires: number; promise: Promise<DescribeResult>; resolved?: DescribeResult }>();

function describeCacheKey(profile: Profile, model?: string): string {
  return JSON.stringify([profile.driver, profile.command, profile.args, profile.authMethod ?? null, profile.env, model ?? profile.model ?? null]);
}

type ProbeConfigOption = {
  id: string; category?: string | null; type: string; currentValue?: string | boolean;
  options?: Array<{ value: string } | { options: Array<{ value: string }> }>;
};
type WarmProbe = {
  connection: ReturnType<ClientApp["connect"]>;
  child: ChildProcess;
  sessionId: string;
  initialModel?: Choices;
  currentModel?: string;
  currentOptions?: ProbeConfigOption[];
  tail: Promise<unknown>;
  idleTimer?: Timer;
  closed: boolean;
};
const probePool = new Map<string, Promise<WarmProbe>>();
const probeIdleMs = () => Number(process.env.AGENT_ROOM_PROBE_IDLE_MS ?? 60_000);

function extractChoice(options: ProbeConfigOption[] | null | undefined, category: string): Choices | undefined {
  const option = options?.find(o => o.category === category);
  if (option?.type !== "select" || !option.options) return undefined;
  return {
    default: typeof option.currentValue === "string" ? option.currentValue : undefined,
    values: option.options.flatMap(o => "options" in o ? o.options : [o]).map(o => o.value),
  };
}

async function closeProbe(key: string, probe: WarmProbe) {
  clearTimeout(probe.idleTimer);
  probe.idleTimer = undefined;
  probe.closed = true;
  if (probePool.get(key)) {
    const cur = await probePool.get(key)?.catch(() => undefined);
    if (cur === probe) probePool.delete(key);
  }
  probe.connection.close();
  probe.child.stdin?.end();
  await terminate(probe.child);
}

export async function closeProbes(): Promise<void> {
  const entries = [...probePool.entries()];
  probePool.clear();
  await Promise.allSettled(entries.map(async ([key, pending]) => {
    const probe = await pending.catch(() => undefined);
    if (probe) await closeProbe(key, probe);
  }));
}

export function clearDescribeCache() {
  describeCache.clear();
  void closeProbes();
}

async function terminate(child: ChildProcess, graceMs = 2000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  try { child.kill("SIGTERM"); } catch { return; }
  const kill = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }, graceMs);
  kill.unref?.();
  try { await closed; } finally { clearTimeout(kill); }
}

async function createProbe(key: string, profile: Profile): Promise<WarmProbe> {
  const child = spawn(profile.command, profile.args, { cwd: tmpdir(), env: { ...process.env, ...profile.env },
    stdio: ["pipe", "pipe", "ignore"] });
  const connection = new ClientApp({ name: "agent-room" }).connect(ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
  ));
  try {
    await connection.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    if (profile.authMethod) await connection.agent.request("authenticate", { methodId: profile.authMethod });
    const session = await connection.agent.request("session/new", { cwd: tmpdir(), mcpServers: [] });
    const options = session.configOptions as ProbeConfigOption[] | undefined;
    const initialModel = extractChoice(options, "model");
    const probe: WarmProbe = {
      connection, child, sessionId: session.sessionId, initialModel,
      currentModel: initialModel?.default, currentOptions: options, tail: Promise.resolve(), closed: false,
    };
    child.once("close", () => {
      clearTimeout(probe.idleTimer);
      probe.closed = true;
      void probePool.get(key)?.then(p => { if (p === probe) probePool.delete(key); }, () => {});
    });
    return probe;
  } catch (error) {
    connection.close();
    child.stdin.end();
    await terminate(child);
    throw error;
  }
}

function acquireProbe(key: string, profile: Profile): Promise<WarmProbe> {
  const existing = probePool.get(key);
  if (existing) {
    return existing.then(probe => {
      if (!probe.closed && probe.child.exitCode === null && probe.child.signalCode === null) return probe;
      if (probePool.get(key) === existing) probePool.delete(key);
      return acquireProbe(key, profile);
    }, () => {
      if (probePool.get(key) === existing) probePool.delete(key);
      return acquireProbe(key, profile);
    });
  }
  const created = createProbe(key, profile).catch(error => {
    if (probePool.get(key) === created) probePool.delete(key);
    throw error;
  });
  probePool.set(key, created);
  return created;
}

function isInvalidParamError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === -32602;
}

async function fetchCodexDescribe(profile: Profile, requestedModel?: string): Promise<DescribeResult> {
  const child = spawn(profile.command, profile.args, {
    cwd: tmpdir(),
    env: { ...process.env, ...profile.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", part => { stderr = (stderr + part).slice(-4000); });
  const rpc = createCodexRpc(child);
  try {
    await rpc.request("initialize", { clientInfo: { name: "agent-room", title: "Agent Room", version: "0.1.0" }, capabilities: null });
    rpc.notify("initialized");
    const allModels: Array<{ id?: string; model: string; isDefault?: boolean; defaultReasoningEffort?: string; supportedReasoningEfforts?: Array<{ reasoningEffort: string }> }> = [];
    let cursor: string | null = null;
    do {
      const page = await rpc.request("model/list", cursor ? { cursor } : {}) as { data?: typeof allModels; nextCursor?: string | null };
      if (Array.isArray(page?.data)) allModels.push(...page.data);
      cursor = page?.nextCursor ?? null;
    } while (cursor);
    const cfg = await rpc.request("config/read", {}).catch(() => ({})) as { config?: { model?: string; model_reasoning_effort?: string } };
    const configuredModel = typeof cfg?.config?.model === "string" ? cfg.config.model : undefined;
    const defaultModel = configuredModel ?? allModels.find(m => m.isDefault)?.model ?? allModels[0]?.model;
    const targetModel = requestedModel ?? profile.model ?? defaultModel;
    const found = targetModel ? allModels.find(m => m.model === targetModel || m.id === targetModel) : undefined;
    if (requestedModel && allModels.length && !found) {
      throw new HttpError(400, `Unknown Codex model: ${requestedModel}`);
    }
    const chosen = found ?? allModels.find(m => m.isDefault) ?? allModels[0];
    const efforts = chosen?.supportedReasoningEfforts?.map(e => e.reasoningEffort).filter(Boolean) ?? [];
    const configuredEffort = !requestedModel && typeof cfg?.config?.model_reasoning_effort === "string"
      ? cfg.config.model_reasoning_effort
      : undefined;
    const defaultEffort = (configuredEffort && (!efforts.length || efforts.includes(configuredEffort)))
      ? configuredEffort
      : chosen?.defaultReasoningEffort;
    return {
      model: allModels.length ? { values: allModels.map(m => m.model), ...(defaultModel ? { default: defaultModel } : {}) } : undefined,
      effort: efforts.length ? { values: efforts, ...(defaultEffort ? { default: defaultEffort } : {}) } : undefined,
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new Error([String(error), stderr.trim()].filter(Boolean).join("\n"));
  } finally {
    rpc.close();
    child.stdin.end();
    await terminate(child);
  }
}

async function fetchDescribe(profile: Profile, requestedModel?: string, attempt = 0): Promise<{ model?: Choices; effort?: Choices }> {
  if (profile.driver === "claude") return { model: {
      values: ["fable", "opus", "sonnet", "haiku", "claude-fable-5-2", "claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"],
      hint: "Other full model IDs are also accepted.",
    },
    effort: { values: ["low", "medium", "high", "xhigh", "max"] } };
  if (profile.driver === "codex") return fetchCodexDescribe(profile, requestedModel);
  const probeKey = JSON.stringify([profile.driver, profile.command, profile.args, profile.authMethod ?? null, profile.env]);
  const probe = await acquireProbe(probeKey, profile);
  clearTimeout(probe.idleTimer);
  const run = probe.tail.then(async () => {
    if (probe.closed) throw new Error("Probe closed");
    const targetModel = requestedModel ?? profile.model;
    const modelOption = probe.currentOptions?.find(o => o.category === "model");
    if (targetModel && modelOption?.type === "select" && probe.currentModel !== targetModel) {
      try {
        const res = await probe.connection.agent.request("session/set_config_option", {
          sessionId: probe.sessionId, configId: modelOption.id, value: targetModel,
        });
        probe.currentOptions = res.configOptions as ProbeConfigOption[] | undefined;
        probe.currentModel = extractChoice(probe.currentOptions, "model")?.default ?? targetModel;
      } catch (error) {
        if (isInvalidParamError(error)) {
          if (requestedModel) throw new HttpError(400, error instanceof Error ? error.message : String(error));
          return { model: probe.initialModel, effort: extractChoice(probe.currentOptions, "thought_level") };
        }
        throw error;
      }
    }
    return { model: probe.initialModel, effort: extractChoice(probe.currentOptions, "thought_level") };
  });
  probe.tail = run.catch(() => {});
  try {
    const result = await run;
    const ttl = probeIdleMs();
    if (ttl <= 0) await closeProbe(probeKey, probe);
    else {
      clearTimeout(probe.idleTimer);
      probe.idleTimer = setTimeout(() => { void closeProbe(probeKey, probe); }, ttl);
      probe.idleTimer.unref?.();
    }
    return result;
  } catch (error) {
    if (error instanceof HttpError) {
      const ttl = probeIdleMs();
      if (ttl <= 0) await closeProbe(probeKey, probe);
      else {
        clearTimeout(probe.idleTimer);
        probe.idleTimer = setTimeout(() => { void closeProbe(probeKey, probe); }, ttl);
        probe.idleTimer.unref?.();
      }
      throw error;
    }
    await closeProbe(probeKey, probe);
    if (attempt === 0) return fetchDescribe(profile, requestedModel, 1);
    throw error;
  }
}

// Reads an unexpired resolved describeCache entry without spawning any probe subprocess.
export function peekDescribe(profile: Profile, model?: string): DescribeResult | undefined {
  const cached = describeCache.get(describeCacheKey(profile, model));
  return cached && cached.expires > Date.now() ? cached.resolved : undefined;
}

// Starts a throwaway session to read the harness's model and effort choices, cached per profile and model.
export function describe(profile: Profile, model?: string, refresh = false): Promise<DescribeResult> {
  if (profile.driver === "claude") return fetchDescribe(profile, model);
  const key = describeCacheKey(profile, model);
  const cached = !refresh ? describeCache.get(key) : undefined;
  if (cached && cached.expires > Date.now()) return cached.promise;
  const entry: { expires: number; promise: Promise<DescribeResult>; resolved?: DescribeResult } = {
    expires: Date.now() + DESCRIBE_TTL_MS,
    promise: undefined!,
  };
  const promise = fetchDescribe(profile, model).then(res => {
    entry.resolved = res;
    return res;
  }, error => {
    if (describeCache.get(key)?.promise === promise) describeCache.delete(key);
    throw error;
  });
  entry.promise = promise;
  describeCache.set(key, entry);
  return promise;
}

function mcpEndpoints(host: WorkerHost) {
  return [{ name: "agent_room", url: host.mcpUrl }, ...host.attempt.mcps.map(name => ({
    name, url: `${host.mcpUrl}/${encodeURIComponent(name)}`,
  }))];
}

function capDetail(text: string, max = 1200): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function formatJsonDetail(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return capDetail(value);
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) return undefined;
  try { return capDetail(JSON.stringify(value, null, 2)); }
  catch { return capDetail(String(value)); }
}

function extractClaudeContent(content: unknown): string | undefined {
  if (content === undefined || content === null) return undefined;
  if (typeof content === "string") return capDetail(content);
  if (Array.isArray(content)) {
    const parts = content.map(item => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && "text" in item && typeof (item as { text?: unknown }).text === "string")
        return (item as { text: string }).text;
      try { return JSON.stringify(item); } catch { return String(item); }
    });
    return capDetail(parts.filter(Boolean).join("\n"));
  }
  return formatJsonDetail(content);
}

function acpToolDetail(update: { rawInput?: unknown; content?: ReadonlyArray<unknown> | null }): string | undefined {
  const parts: string[] = [];
  if (update.rawInput !== undefined && update.rawInput !== null) {
    const input = formatJsonDetail(update.rawInput);
    if (input) parts.push(input);
  }
  if (Array.isArray(update.content)) {
    for (const raw of update.content) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, any>;
      if (item.type === "content" && item.content?.type === "text" && typeof item.content.text === "string") {
        if (item.content.text.trim()) parts.push(item.content.text.trim());
      } else if (item.type === "text" && typeof item.text === "string") {
        if (item.text.trim()) parts.push(item.text.trim());
      } else if (item.type === "diff" && typeof item.path === "string") {
        const oldBlock = typeof item.oldText === "string" && item.oldText ? `--- ${item.path}\n${item.oldText}\n` : "";
        const newBlock = typeof item.newText === "string" ? `+++ ${item.path}\n${item.newText}` : `diff ${item.path}`;
        parts.push(`${oldBlock}${newBlock}`);
      }
    }
  }
  return capDetail(parts.join("\n\n"));
}

export async function startWorker(profile: Profile, host: WorkerHost, signal: AbortSignal): Promise<Worker> {
  const { attempt, token, mcpUrl } = host;
  const env = { ...process.env, ...profile.env, ...(attempt.permissions === "read_only" ? profile.readOnlyEnv : {}), AGENT_ROOM_TOKEN: token };
  if (profile.driver === "claude") return claudeWorker(profile, host, env, signal);
  if (profile.driver === "codex") return codexWorker(profile, host, env, signal);

  const child = spawn(profile.command, profile.args, { cwd: attempt.cwd, env, stdio: "pipe" });
  let stderr = "";
  child.stderr.on("data", part => { stderr = (stderr + part).slice(-4000); });
  await once(child, "spawn");
  let text = "";
  const lastTool = new Map<string, string>();
  const app = new ClientApp({ name: "agent-room" });
  app.onNotification("session/update", ({ params: { update } }) => {
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      text += update.content.text;
      host.trace("text", update.content.text);
    } else if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") {
      host.trace("thought", update.content.text);
    } else if (update.sessionUpdate === "plan") {
      host.trace("plan", update.entries);
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const detail = acpToolDetail(update);
      const payload = {
        id: update.toolCallId, name: update.name, kind: update.kind, title: update.title, status: update.status,
        ...(detail ? { detail } : {}),
      };
      const sig = JSON.stringify(payload);
      if (update.toolCallId && lastTool.get(update.toolCallId) === sig) return;
      if (update.toolCallId) lastTool.set(update.toolCallId, sig);
      host.trace("tool", payload);
    }
  });
  app.onRequest("session/request_permission", async ({ params, signal: requestSignal }) => {
    const result = await host.ask("permission", params.toolCall.title ?? "Allow this tool call?", {
      options: params.options, tool: params.toolCall,
    }, requestSignal);
    return { outcome: { outcome: "selected", optionId: String(result.option) } };
  });
  app.onRequest("elicitation/create", async ({ params, signal: requestSignal }) => {
    if (params.mode !== "form") return { action: "decline" };
    const answer = await host.ask("form", params.message, { schema: params.requestedSchema }, requestSignal);
    return { action: "accept", content: answer };
  });
  for (const method of ["cursor/ask_question", "cursor/create_plan"]) {
    app.onRequest(method, (params: unknown) => params as JsonAnswer, async ({ params, signal: requestSignal }) => {
      // Cursor extensions define their own response objects. Preserve the wire shape.
      return host.ask(method, method, params, requestSignal);
    });
  }
  const connection = app.connect(ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
  ));
  child.once("close", host.disconnected);
  let activeSessionId: string | undefined;
  let inTurn = false;
  let turnDone: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      if (inTurn && activeSessionId) {
        try { connection.agent.notify("session/cancel", { sessionId: activeSessionId }); } catch {}
        if (turnDone) await Promise.race([turnDone, Bun.sleep(500)]);
      }
      connection.close();
      child.stdin.end();
      await terminate(child);
    })();
  }
  signal.addEventListener("abort", () => void close(), { once: true });
  try {
    signal.throwIfAborted();
    const agent = connection.agent;
    const info = await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "agent-room", version: "0.1.0" }, clientCapabilities: { elicitation: { form: {} } } });
    if (profile.authMethod) await agent.request("authenticate", { methodId: profile.authMethod });
    const mcpServers = profile.mcp === "none" ? [] : mcpEndpoints(host).map(({ name, url }) => profile.mcp === "http"
      ? { type: "http" as const, name, url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] }
      : { name, command: process.execPath, args: [process.argv[1], "mcp", ...(name === "agent_room" ? [] : [name])],
        env: [{ name: "AGENT_ROOM_TOKEN", value: token }, { name: "AGENT_ROOM_PORT", value: new URL(mcpUrl).port }] });
    let sessionId: string;
    let options: ProbeConfigOption[] | null | undefined;
    if (attempt.session) {
      sessionId = attempt.session;
      ({ configOptions: options } = await agent.request("session/resume", { sessionId, cwd: attempt.cwd, mcpServers }));
    } else {
      ({ sessionId, configOptions: options } = await agent.request("session/new", { cwd: attempt.cwd, mcpServers }));
    }
    activeSessionId = sessionId;
    host.bindSession(sessionId);
    // Harnesses name these options differently (AGY thought_level, OpenCode effort) but share the category.
    for (const [category, value] of [["model", attempt.model], ["thought_level", attempt.effort]] as const) {
      if (!value) continue;
      const option = options?.find(o => o.category === category);
      if (!option) throw new Error(`${attempt.target} does not offer a ${category} setting over ACP`);
      // Options can depend on each other (a model may add a thought level), so keep the latest list.
      ({ configOptions: options } = await agent.request("session/set_config_option", { sessionId, configId: option.id, value }));
    }
    const current = (category: string) => (options?.find(o => o.category === category)?.currentValue ?? null) as string | null;
    host.settings(current("model"), current("thought_level"));
    const resumable = !!info.agentCapabilities?.sessionCapabilities?.resume;
    return {
      canDetach: resumable,
      keepWarm: resumable,
      close,
      async turn(prompt) {
        text = "";
        inTurn = true;
        const done = Promise.withResolvers<void>();
        turnDone = done.promise;
        try {
          const { stopReason } = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
          return { text, stopReason };
        } finally {
          inTurn = false;
          done.resolve();
        }
      },
    };
  } catch (error) {
    await close();
    throw new Error([String(error), stderr.trim()].filter(Boolean).join("\n"));
  }
}

function claudeToolTitle(name: string, input?: Record<string, unknown>) {
  let label = name;
  if (name.startsWith("mcp__")) {
    const [, server, ...rest] = name.split("__");
    label = rest.length ? `${server} ${rest.join("__")}` : name;
  } else if (input) {
    const arg = typeof input.file_path === "string" ? input.file_path
      : typeof input.path === "string" ? input.path
      : typeof input.command === "string" ? input.command.split("\n")[0]!
      : typeof input.pattern === "string" ? input.pattern
      : typeof input.url === "string" ? input.url
      : typeof input.query === "string" ? input.query
      : "";
    if (arg) label = name === "Bash" ? `${name}: ${arg}` : `${name} ${arg}`;
  }
  return label.length > 100 ? `${label.slice(0, 99)}…` : label;
}

function claudeWorker(profile: Profile, host: WorkerHost, env: NodeJS.ProcessEnv, signal: AbortSignal): Worker {
  let session = host.attempt.session;
  let child: ReturnType<typeof spawn> | undefined;
  const mcp = JSON.stringify({ mcpServers: Object.fromEntries(mcpEndpoints(host).map(({ name, url }) => [
    name, { type: "http", url, headers: { Authorization: "Bearer ${AGENT_ROOM_TOKEN}" } },
  ])) });
  function close() { return child ? terminate(child) : Promise.resolve(); }
  signal.addEventListener("abort", () => void close(), { once: true });
  return {
    canDetach: true,
    close,
    async turn(prompt) {
      signal.throwIfAborted();
      const args = [...profile.args, "-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages",
        "--strict-mcp-config", "--mcp-config", mcp,
        "--permission-prompt-tool", "mcp__agent_room__permission_prompt"];
      if (host.attempt.model) args.push("--model", host.attempt.model);
      if (host.attempt.effort) args.push("--effort", host.attempt.effort);
      // Without Bash or edit tools, user settings that allow them have nothing to allow.
      if (host.attempt.permissions === "read_only") args.push("--tools", claudeReadTools.join(","), "--permission-mode", "manual");
      if (session) args.push("--resume", session);
      const run = spawn(profile.command, args, { cwd: host.attempt.cwd, env, stdio: "pipe" });
      child = run;
      let stderr = "", text = "", stopReason = "", failure = "";
      let limited = false;
      let msgText = "", streamedText = false, streamedThought = false;
      const seenTools = new Set<string>();
      run.stderr.on("data", part => { stderr = (stderr + part).slice(-4000); });
      const exit = once(run, "close");
      // Start the reader before sending input; either the spawn or the reader can fail.
      const read = async () => {
        for await (const line of createInterface({ input: run.stdout })) {
          if (!line.trim()) continue;
          let event: any;
          try { event = JSON.parse(line); }
          catch { stderr = (stderr + `[non-json stdout] ${line}\n`).slice(-4000); continue; }
          if (event.session_id && event.session_id !== session) {
            session = event.session_id;
            host.bindSession(event.session_id);
          }
          if (event.type === "system" && event.subtype === "init") host.settings(event.model, null);
          if (event.type === "stream_event" && event.event) {
            const ev = event.event;
            if (ev.type === "message_start") {
              msgText = "";
              streamedText = false;
              streamedThought = false;
            } else if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
              const block = ev.content_block;
              if (block.id && !seenTools.has(block.id)) {
                seenTools.add(block.id);
                host.trace("tool", { id: block.id, name: block.name, title: claudeToolTitle(block.name), status: "in_progress" });
              }
            } else if (ev.type === "content_block_delta") {
              if (ev.delta?.type === "text_delta" && ev.delta.text) {
                streamedText = true;
                msgText += ev.delta.text;
                text = msgText;
                host.trace("text", ev.delta.text);
              } else if (ev.delta?.type === "thinking_delta" && ev.delta.thinking) {
                streamedThought = true;
                host.trace("thought", ev.delta.thinking);
              }
            }
          }
          if (event.type === "assistant") {
            const parts = event.message.content;
            const message = parts.filter((p: { type: string }) => p.type === "text").map((p: { text: string }) => p.text).join("");
            if (message) {
              text = message;
              if (!streamedText) host.trace("text", message);
            }
            for (const part of parts) {
              if (part.type === "thinking" && !streamedThought) host.trace("thought", part.thinking);
              if (part.type === "tool_use") {
                const detail = formatJsonDetail(part.input);
                host.trace("tool", { id: part.id, name: part.name, title: claudeToolTitle(part.name, part.input), status: "in_progress", ...(detail ? { detail } : {}) });
              }
            }
          }
          if (event.type === "user" && Array.isArray(event.message?.content)) {
            for (const part of event.message.content) {
              if (part.type === "tool_result" && part.tool_use_id) {
                const detail = part.is_error ? extractClaudeContent(part.content) : undefined;
                host.trace("tool", { id: part.tool_use_id, status: part.is_error ? "failed" : "completed", ...(detail ? { detail } : {}) });
              }
            }
          }
          if (event.type === "result") {
            stopReason = event.subtype === "success" ? event.stop_reason ?? "end_turn" : event.subtype;
            limited = stopReason.startsWith("error_max_") || stopReason === "max_tokens";
            if (event.is_error && !limited)
              failure = (event.errors ?? []).join("\n") || event.result || stopReason;
            if (event.result && !(limited && text)) text = event.result;
          }
        }
      };
      run.stdin.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") run.kill(); });
      run.stdin.end(prompt);
      const [[code]] = await Promise.all([exit, read()]);
      child = undefined;
      if (!stopReason || failure || (code !== 0 && !limited))
        throw new Error(failure || stderr.trim() || `Claude exited ${code} without a completed turn`);
      return { text, stopReason };
    },
  };
}

type CodexRequestHandler = (method: string, params: any) => Promise<unknown>;
type CodexNotificationHandler = (method: string, params: any) => void;

function createCodexRpc(
  child: ChildProcess,
  onNotification?: CodexNotificationHandler,
  onRequest?: CodexRequestHandler,
) {
  let nextId = 1;
  let closed = false;
  const pending = new Map<number | string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const rl = createInterface({ input: child.stdout! });
  const write = (payload: unknown) => {
    if (!closed && child.stdin && !child.stdin.destroyed) {
      child.stdin.write(JSON.stringify(payload) + "\n");
    }
  };
  rl.on("line", line => {
    if (!line.trim()) return;
    let msg: any;
    try { msg = JSON.parse(line); }
    catch { return; }
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else waiter.resolve(msg.result);
      return;
    }
    if (typeof msg.method === "string" && msg.id !== undefined) {
      if (!onRequest) {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported request ${msg.method}` } });
        return;
      }
      void onRequest(msg.method, msg.params).then(
        result => write({ jsonrpc: "2.0", id: msg.id, result }),
        error => write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }),
      );
      return;
    }
    if (typeof msg.method === "string") {
      onNotification?.(msg.method, msg.params);
    }
  });
  const failAll = (reason: string) => {
    for (const [, waiter] of pending) waiter.reject(new Error(reason));
    pending.clear();
  };
  child.once("close", (code, sig) => failAll(`Codex app-server exited (${code ?? sig ?? "closed"})`));
  child.once("error", err => failAll(String(err)));
  return {
    request(method: string, params: unknown): Promise<any> {
      if (closed) return Promise.reject(new Error("Codex RPC closed"));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        write({ jsonrpc: "2.0", id, method, params });
      });
    },
    notify(method: string, params?: unknown) {
      write(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
    },
    close() {
      closed = true;
      rl.close();
      failAll("Codex RPC closed");
    },
  };
}

function codexItemStatus(status: string | undefined): string {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "declined") return "failed";
  return "in_progress";
}

async function codexWorker(profile: Profile, host: WorkerHost, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Worker> {
  const { attempt, token, mcpUrl } = host;
  const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const child = spawn(profile.command, profile.args, { cwd: attempt.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", part => { stderr = (stderr + part).slice(-4000); });
  await once(child, "spawn");

  let threadId: string | undefined;
  let activeTurnId: string | undefined;
  let inTurn = false;
  let text = "";
  let streamedText = false;
  const lastTool = new Map<string, string>();
  let turnWaiter: { turnId?: string; resolve: (v: { stopReason: string }) => void; reject: (e: Error) => void } | undefined;

  const traceTool = (payload: { id: string; name: string; kind?: string; title: string; status: string; detail?: string }) => {
    const sig = JSON.stringify(payload);
    if (lastTool.get(payload.id) === sig) return;
    lastTool.set(payload.id, sig);
    host.trace("tool", payload);
  };

  const handleItem = (item: any, completed: boolean) => {
    if (!item || typeof item !== "object" || typeof item.type !== "string") return;
    if (item.type === "agentMessage" && completed && typeof item.text === "string" && item.text) {
      text = item.text;
      if (!streamedText) host.trace("text", item.text);
      return;
    }
    if (item.type === "commandExecution") {
      const cmdLine = String(item.command ?? "").split("\n")[0] ?? "";
      const title = cmdLine ? `Bash: ${cmdLine}`.slice(0, 100) : "Bash";
      const detail = capDetail([item.command, completed ? item.aggregatedOutput : ""].filter(Boolean).join("\n\n"));
      traceTool({
        id: String(item.id), name: "Bash", kind: "execute", title,
        status: codexItemStatus(completed ? item.status ?? "completed" : "inProgress"),
        ...(detail ? { detail } : {}),
      });
    } else if (item.type === "fileChange") {
      const paths = Array.isArray(item.changes) ? item.changes.map((c: any) => c?.path).filter(Boolean) : [];
      const title = paths.length ? `Patch ${paths.join(", ")}`.slice(0, 100) : "Patch files";
      traceTool({
        id: String(item.id), name: "Patch", kind: "edit", title,
        status: codexItemStatus(completed ? item.status ?? "completed" : "inProgress"),
      });
    } else if (item.type === "mcpToolCall") {
      const server = String(item.server ?? "mcp");
      const tool = String(item.tool ?? "tool");
      const name = `mcp__${server}__${tool}`;
      const errMsg = item.error?.message ? String(item.error.message) : undefined;
      const detail = errMsg ? capDetail(errMsg) : formatJsonDetail(item.arguments);
      traceTool({
        id: String(item.id), name, title: `${server} ${tool}`.slice(0, 100),
        status: codexItemStatus(completed ? item.status ?? (item.error ? "failed" : "completed") : "inProgress"),
        ...(detail ? { detail } : {}),
      });
    }
  };

  const rpc = createCodexRpc(
    child,
    (method, params) => {
      if (method === "item/agentMessage/delta" && typeof params?.delta === "string") {
        streamedText = true;
        text += params.delta;
        host.trace("text", params.delta);
      } else if ((method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") && typeof params?.delta === "string") {
        host.trace("thought", params.delta);
      } else if (method === "turn/plan/updated" && Array.isArray(params?.plan)) {
        host.trace("plan", params.plan.map((p: any) => ({
          content: String(p.step ?? ""),
          status: p.status === "inProgress" ? "in_progress" : String(p.status ?? "pending"),
        })));
      } else if (method === "item/started") {
        handleItem(params?.item, false);
      } else if (method === "item/completed") {
        handleItem(params?.item, true);
      } else if (method === "turn/completed" && turnWaiter) {
        const turn = params?.turn;
        if (turnWaiter.turnId && turn?.id && turn.id !== turnWaiter.turnId) return;
        const waiter = turnWaiter;
        turnWaiter = undefined;
        if (turn?.status === "failed") {
          waiter.reject(new Error(turn?.error?.message ?? "Codex turn failed"));
        } else {
          waiter.resolve({ stopReason: turn?.status === "interrupted" ? "cancelled" : "end_turn" });
        }
      }
    },
    async (method, params) => {
      if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
        const cmd = Array.isArray(params?.command) ? params.command.join(" ") : String(params?.command ?? "");
        const question = cmd ? `Codex wants to run: ${cmd}` : "Allow Codex command execution?";
        const ans = await host.ask("permission", question, {
          options: [
            { optionId: "accept", name: "Allow once", kind: "allow_once" },
            { optionId: "acceptForSession", name: "Allow for session", kind: "allow_always" },
            { optionId: "decline", name: "Deny", kind: "reject_once" },
          ],
          tool: { name: "Bash", kind: "execute", input: { command: cmd, cwd: params?.cwd } },
        }, signal);
        const opt = String(ans.option);
        if (method === "execCommandApproval") {
          const note = typeof ans.note === "string" && ans.note.trim() ? ans.note.trim() : "Declined by user";
          return { decision: opt === "acceptForSession" ? "approved_for_session" : opt === "accept" ? "approved" : { denied: { rejection: note } } };
        }
        return { decision: opt === "acceptForSession" ? "acceptForSession" : opt === "accept" ? "accept" : "decline" };
      }
      if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
        const files = params?.fileChanges && typeof params.fileChanges === "object" ? Object.keys(params.fileChanges).join(", ") : "";
        const question = files ? `Codex wants to modify: ${files}` : (params?.reason ? `Codex file change: ${params.reason}` : "Allow Codex file changes?");
        const ans = await host.ask("permission", question, {
          options: [
            { optionId: "accept", name: "Allow once", kind: "allow_once" },
            { optionId: "acceptForSession", name: "Allow for session", kind: "allow_always" },
            { optionId: "decline", name: "Deny", kind: "reject_once" },
          ],
          tool: { name: "Patch", kind: "edit", input: params },
        }, signal);
        const opt = String(ans.option);
        if (method === "applyPatchApproval") {
          const note = typeof ans.note === "string" && ans.note.trim() ? ans.note.trim() : "Declined by user";
          return { decision: opt === "acceptForSession" ? "approved_for_session" : opt === "accept" ? "approved" : { denied: { rejection: note } } };
        }
        return { decision: opt === "acceptForSession" ? "acceptForSession" : opt === "accept" ? "accept" : "decline" };
      }
      if (method === "item/tool/requestUserInput" && Array.isArray(params?.questions)) {
        const answers: Record<string, { answers: string[] }> = {};
        for (const q of params.questions) {
          const choices = Array.isArray(q.options) ? q.options.map((o: any) => String(o.label)) : undefined;
          const ans = await host.ask("question", String(q.question ?? q.header ?? "Input needed"), choices?.length ? { choices } : {}, signal);
          answers[String(q.id)] = { answers: [String(ans.value ?? "")] };
        }
        return { answers };
      }
      if (method === "mcpServer/elicitation/request") {
        // Codex sends MCP tool-call approval prompts over elicitation; Agent Room's own tools are always allowed.
        const schemaProps = params?.requestedSchema?.properties;
        if (params?.serverName === "agent_room" && !(schemaProps && typeof schemaProps === "object" && "option" in schemaProps)) {
          return { action: "accept", content: {}, _meta: null };
        }
        if (params?.mode !== "form" && params?.mode !== "openai/form" && params?.mode !== "openaiForm") {
          return { action: "decline", content: null, _meta: null };
        }
        const answer = await host.ask("form", String(params.message ?? "Input needed"), { schema: params.requestedSchema }, signal);
        return { action: "accept", content: answer, _meta: null };
      }
      throw new Error(`Unsupported Codex request: ${method}`);
    },
  );

  child.once("close", () => {
    if (turnWaiter) {
      const waiter = turnWaiter;
      turnWaiter = undefined;
      waiter.reject(new Error(stderr.trim() || "Codex app-server exited during turn"));
    }
    host.disconnected();
  });

  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      if (inTurn && threadId && activeTurnId) {
        await Promise.race([rpc.request("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {}), Bun.sleep(500)]);
      }
      rpc.close();
      child.stdin.end();
      await terminate(child);
    })();
  }
  signal.addEventListener("abort", () => void close(), { once: true });

  try {
    signal.throwIfAborted();
    await rpc.request("initialize", { clientInfo: { name: "agent-room", title: "Agent Room", version: "0.1.0" }, capabilities: null });
    rpc.notify("initialized");

    const cfg = await rpc.request("config/read", {}).catch(() => ({})) as { config?: { mcp_servers?: Record<string, unknown> } };
    const existingMap = (cfg?.config?.mcp_servers ?? {}) as Record<string, Record<string, unknown>>;
    const mcpServers: Record<string, unknown> = Object.fromEntries(
      Object.keys(existingMap).map(n => [n, { enabled: false }]),
    );
    if (profile.mcp !== "none") {
      const portStr = new URL(mcpUrl).port;
      for (const { name, url } of mcpEndpoints(host)) {
        const hasExistingUrl = typeof existingMap[name]?.url === "string";
        const hasExistingCommand = typeof existingMap[name]?.command === "string" || Array.isArray(existingMap[name]?.command);
        const useHttp = hasExistingUrl || (profile.mcp === "http" && !hasExistingCommand);
        mcpServers[name] = useHttp
          ? { enabled: true, url, bearer_token_env_var: "AGENT_ROOM_TOKEN" }
          : {
              enabled: true,
              command: process.execPath,
              args: [cliPath, "mcp", ...(name === "agent_room" ? [] : [name])],
              env: { AGENT_ROOM_TOKEN: token, AGENT_ROOM_PORT: portStr },
            };
      }
    }

    const sandbox = attempt.permissions === "read_only" ? "read-only"
      : attempt.permissions === "allow_all" ? "danger-full-access"
      : "workspace-write";
    const approvalPolicy = attempt.permissions === "ask" ? "untrusted" : "never";

    const threadRes = attempt.session
      ? await rpc.request("thread/resume", {
          threadId: attempt.session, excludeTurns: true, cwd: attempt.cwd,
          ...(attempt.model ? { model: attempt.model } : {}),
          sandbox, approvalPolicy, config: { mcp_servers: mcpServers },
        })
      : await rpc.request("thread/start", {
          cwd: attempt.cwd,
          ...(attempt.model ? { model: attempt.model } : {}),
          sandbox, approvalPolicy, config: { mcp_servers: mcpServers },
        });

    threadId = String(threadRes?.thread?.id ?? attempt.session);
    host.bindSession(threadId);
    host.settings(
      typeof threadRes?.model === "string" ? threadRes.model : attempt.model,
      attempt.effort ?? (typeof threadRes?.reasoningEffort === "string" ? threadRes.reasoningEffort : null),
    );

    return {
      canDetach: true,
      keepWarm: true,
      close,
      async turn(prompt) {
        text = "";
        streamedText = false;
        inTurn = true;
        const done = Promise.withResolvers<{ stopReason: string }>();
        turnWaiter = { resolve: done.resolve, reject: done.reject };
        try {
          const started = await rpc.request("turn/start", {
            threadId,
            input: [{ type: "text", text: prompt, text_elements: [] }],
            ...(attempt.model ? { model: attempt.model } : {}),
            ...(attempt.effort ? { effort: attempt.effort } : {}),
          });
          activeTurnId = started?.turn?.id;
          if (turnWaiter) turnWaiter.turnId = activeTurnId;
          const { stopReason } = await done.promise;
          return { text, stopReason };
        } finally {
          inTurn = false;
          activeTurnId = undefined;
          turnWaiter = undefined;
        }
      },
    };
  } catch (error) {
    await close();
    throw new Error([String(error), stderr.trim()].filter(Boolean).join("\n"));
  }
}
