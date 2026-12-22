import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute, join } from "node:path";
import { realpath } from "node:fs/promises";
import { HttpError, inputs, finished, type Artifact, type Attempt, type AttemptProgress, type Caller, type Input, type JsonAnswer, type Operation, type Receipt, type State, type Worker, type WorkerHost } from "./api.ts";
import { home, installed, origin, profiles, profilesMtime, type Profile } from "./config.ts";
import { Board, newId } from "./storage.ts";
import { artifactMime, attach, prepareWorktree, removeWorktree, worktreeStatus } from "./workspace.ts";
import { claudeReadTools, clearDescribeCache, closeProbes, describe, peekDescribe, startWorker } from "./workers.ts";
import { SharedMcp } from "./shared-mcp.ts";

const exec = promisify(execFile);
type Live = { controller: AbortController; worker?: Worker; busy: boolean; token: string; idleTimer?: Timer };
type Interaction = { attempt: string; kind: string; details: JsonAnswer; resolve(value: JsonAnswer): void };
const notices = new Set(["needs_input", "submitted", "turn_ended", "failed", "cancelled", "unknown"]);
const roomAddress = (id: string) => id.startsWith("room:") ? id : `room:${id}`;
const workerIdleMs = () => Number(process.env.AGENT_ROOM_WORKER_IDLE_MS ?? 120_000);
const AUTO_RESUME_PROMPT = "The Agent Room daemon restarted while you were working. Continue your assignment from where you left off. Do not repeat completed work; call submit when finished.";
const TURN_ENDED_HINT = "Worker ended its turn without calling submit (state: idle). Use entry.text directly, call post to continue or ask it to submit files, or call submit({ attempt, text }) to finalize.";

function targetCapabilities(p: Profile) {
  return {
    driver: p.driver,
    mcp: p.mcp,
    canDelegate: p.mcp !== "none",
    readOnly: (p.driver === "claude" || p.driver === "codex" || Object.keys(p.readOnlyEnv).length > 0) ? "strict" as const : "commands_only" as const,
  };
}

function trimIncompleteUtf8Tail(bytes: Uint8Array): Uint8Array {
  const len = bytes.length;
  if (len === 0) return bytes;
  const minIdx = Math.max(0, len - 3);
  for (let i = len - 1; i >= minIdx; i--) {
    const b = bytes[i]!;
    if ((b & 0xc0) === 0x80) continue;
    if (b < 0x80) return bytes;
    const seqLen = (b & 0xe0) === 0xc0 ? 2
      : (b & 0xf0) === 0xe0 ? 3
      : (b & 0xf8) === 0xf0 ? 4
      : 0;
    if (seqLen === 0) return bytes;
    return len - i < seqLen ? bytes.subarray(0, i) : bytes;
  }
  return bytes;
}

export class Room {
  board = new Board(home);
  profiles = profiles();
  private profilesMtime = profilesMtime();
  shared = new SharedMcp(this.board.db, room => [...this.live.keys()].some(id => {
    try { return this.board.attempt(id).room === room; } catch { return false; }
  }));
  live = new Map<string, Live>();
  callbacks = new Map<string, string>();
  interactions = new Map<string, Interaction & { question: string }>();
  rememberedPermissions = new Map<string, Set<string>>();
  preparing = new Map<string, Promise<Receipt>>();
  stopped = false;
  draining = false;
  private drainResolvers: Array<() => void> = [];

  busyCount(): number {
    let n = 0;
    for (const [id, live] of this.live) {
      if (!live.busy) continue;
      try { if (this.board.attempt(id).state === "running") n++; } catch {}
    }
    return n;
  }
  warmCount(): number {
    let n = 0;
    for (const live of this.live.values()) if (!live.busy && live.worker) n++;
    return n;
  }
  private notifyDrain() {
    if (!this.drainResolvers.length || this.busyCount() > 0) return;
    const waiters = this.drainResolvers.splice(0);
    for (const resolve of waiters) resolve();
  }
  async drain(timeoutMs = 300_000): Promise<{ drained: boolean; remaining: number }> {
    this.draining = true;
    for (const [id, live] of [...this.live]) {
      if (!live.busy) void this.release(id);
    }
    if (this.busyCount() === 0) return { drained: true, remaining: 0 };
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        const i = this.drainResolvers.indexOf(done);
        if (i >= 0) this.drainResolvers.splice(i, 1);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      timer.unref?.();
      this.drainResolvers.push(done);
      this.notifyDrain();
    });
    const remaining = this.busyCount();
    return { drained: remaining === 0, remaining };
  }

  private reloadProfiles() {
    const next = profilesMtime();
    if (next === this.profilesMtime) return;
    this.profiles = profiles();
    this.profilesMtime = next;
    clearDescribeCache();
  }

  recover() {
    this.reloadProfiles();
    const db = this.board.db;
    db.prepare(`UPDATE deliveries SET status='mailbox_only' WHERE status IN ('queued','sending')
      AND entry IN (SELECT cursor FROM entries WHERE kind='needs_input')`).run();
    db.prepare("UPDATE deliveries SET status='queued' WHERE status='sending' AND destination NOT LIKE 'attempt:%'").run();
    db.prepare("UPDATE deliveries SET status='unknown' WHERE status='sending'").run();
    // A queued attempt never received its prompt, so it starts a fresh session.
    db.prepare("UPDATE attempts SET session=NULL WHERE state='queued'").run();
    for (const row of db.query<{ id: string }, []>("SELECT id FROM attempts WHERE state IN ('queued','running','needs_input','idle','waiting_on_child')").all()) {
      const a = this.board.attempt(row.id);
      const parked = a.state === "idle" || a.state === "waiting_on_child";
      if (!this.profiles[a.target]) this.publish(a, "failed", `Unknown target profile ${a.target}`, {}, "failed");
      else if (a.state === "queued" || (a.state === "running" && !a.session)) this.enqueue(a, this.firstPrompt(a));
      else if (!a.resumable) this.publish(a, "failed", `Daemon restarted and ${a.target} cannot resume its session. Dispatch a new attempt.`, {}, "failed");
      else if (a.state === "running") {
        this.board.append(a, "resumed", "Daemon restarted; automatically resuming saved session.");
        this.enqueue(a, AUTO_RESUME_PROMPT);
      } else if (!parked) this.publish(a, "unknown", "Daemon restarted; the old worker connection is gone. Resume the saved session or dispatch a new attempt.", {}, "unknown");
    }
    for (const row of db.query<{ entry: number }, []>("SELECT entry FROM deliveries WHERE status='queued'").all()) void this.deliver(row.entry);
  }
  authenticate(token: string, owner: string): Caller | undefined {
    if (token === owner) return {};
    const id = this.callbacks.get(token);
    if (id) return { attempt: this.board.attempt(id) };
  }
  roomFor(caller: Caller, requested?: string, inherited?: string) {
    const choices = [caller.attempt?.room, inherited, caller.room, requested]
      .filter((id): id is string => id !== undefined)
      .map(roomAddress);
    const [selected] = choices;
    if (choices.some(room => room !== selected)) throw new HttpError(400, `Conflicting rooms: ${choices.join(", ")}`);
    if (caller.attempt || inherited) return selected;

    const conversation = caller.openCodeSession ? `opencode:${caller.openCodeSession}` : caller.conversation;
    if (!conversation) return selected ?? newId("room");
    const db = this.board.db;
    const current = db.query<{ room: string }, [string]>("SELECT room FROM conversation_rooms WHERE conversation=?").get(conversation);
    if (current && (!selected || selected === current.room)) return current.room;
    const room = selected ?? newId("room");
    db.prepare("INSERT INTO conversation_rooms(conversation,room) VALUES(?,?) ON CONFLICT(conversation) DO UPDATE SET room=excluded.room")
      .run(conversation, room);
    return room;
  }
  firstPrompt(a: Attempt) {
    const priorAttempt = this.board.db.query<{ id: string; target: string; state: State }, [string, string]>(
      "SELECT id,target,state FROM attempts WHERE work=? AND id<>? ORDER BY rowid DESC LIMIT 1",
    ).get(a.work, a.id);
    const priorEntry = priorAttempt ? this.board.db.query<{ attempt: string; kind: string; text: string; data: string }, [string, string]>(
      "SELECT attempt,kind,text,data FROM entries WHERE work=? AND attempt<>? AND kind IN ('submitted','turn_ended') ORDER BY cursor DESC LIMIT 1",
    ).get(a.work, a.id) : null;
    let inlineContext = "";
    if (priorAttempt) {
      const entryAttempt = priorEntry && priorEntry.attempt !== priorAttempt.id
        ? this.board.db.query<{ id: string; target: string; state: State }, [string]>("SELECT id,target,state FROM attempts WHERE id=?").get(priorEntry.attempt) ?? priorAttempt
        : priorAttempt;
      const lines = [`Prior attempt: ${entryAttempt.target} (${entryAttempt.state})`];
      if (priorAttempt.id !== entryAttempt.id) lines.push(`Latest prior attempt: ${priorAttempt.target} (${priorAttempt.state})`);
      if (priorEntry) {
        const raw = priorEntry.text.trim();
        const summary = raw.length > 2000 ? `${raw.slice(0, 2000)}… [truncated]` : raw;
        if (summary) lines.push(summary);
        const { artifacts } = JSON.parse(priorEntry.data) as { artifacts?: Artifact[] };
        if (artifacts?.length) lines.push(`Artifacts: ${artifacts.map(f => `${f.filename} (${f.id})`).join(", ")}`);
      }
      inlineContext = `\n\n${lines.join("\n")}`;
    }
    if (this.profiles[a.target].mcp === "none") {
      const handoff = priorAttempt ? " This is a handoff." : "";
      return `${a.goal}\n\n${a.work} (${a.id}).${handoff} Return your findings in your final message.${inlineContext}`;
    }
    const history = priorAttempt
      ? ` This is a handoff. Read ${a.work} with read for prior attempts, findings, and artifact IDs.` : "";
    const readOnly = a.permissions === "read_only" ? " This attempt is read-only: Agent Room refuses file edits and shell commands, so use read and search tools." : "";
    return `${a.goal}\n\nYour Agent Room assignment is ${a.work} (${a.id}).${history}${readOnly} Use the agent_room tools to ask the requester, delegate, or post findings. When finished call submit with the answer and any relevant workspace files.${inlineContext}`;
  }
  async call(name: Operation, raw: unknown, caller: Caller, signal: AbortSignal) {
    switch (name) {
      case "targets": {
        this.reloadProfiles();
        const { target, model: requestedModel, query, full, all, details, refresh } = inputs.targets.parse(raw);
        if (!target && (query || requestedModel)) throw new HttpError(400, "Specify a target to inspect or search models");
        if (!target) {
          const targets = Object.entries(this.profiles).map(([name, p]) => {
            const isInstalled = installed(p.command);
            const cached = isInstalled ? peekDescribe(p) : undefined;
            return {
              name,
              installed: isInstalled,
              ...targetCapabilities(p),
              defaultModel: p.model ?? cached?.model?.default ?? null,
              defaultEffort: p.effort ?? cached?.effort?.default ?? null,
            };
          });
          if (all) return targets;
          if (details) return targets.filter(t => t.installed);
          return targets.filter(t => t.installed).map(t => t.name);
        }
        const profile = this.profiles[target];
        if (!profile) throw new HttpError(404, `Unknown target ${target}. Use targets to list installed names.`);
        const { command, args } = profile;
        if (!installed(command)) return { name: target, command, installed: false, message: `Launch command not found: ${command}` };
        const { model, effort } = await describe(profile, requestedModel, refresh);
        const limit = 20;
        if (query) {
          const term = query.toLowerCase();
          const matches = model?.values.filter(id => id.toLowerCase().includes(term)) ?? [];
          return matches.length > limit ? { models: matches.slice(0, limit), total: matches.length } : { models: matches };
        }
        const modelChoices = model && !full && model.values.length > limit
          ? { total: model.values.length, hint: `Search with query (CLI: targets ${target} --query <text>).` }
          : model;
        return {
          name: target,
          command,
          args,
          ...(requestedModel ? { model: requestedModel } : {}),
          capabilities: targetCapabilities(profile),
          available: {
            model: model && { ...modelChoices, default: profile.model ?? model.default },
            effort: effort && { ...effort, default: profile.effort ?? effort.default },
          },
        };
      }
      case "context": return { room: this.roomFor(caller, inputs.context.parse(raw).room) };
      case "mcp_share": {
        if (caller.attempt) throw new HttpError(400, "Publish workstation configuration from an installation connection");
        return this.shared.refresh(inputs.mcp_share.parse(raw).file, caller.cwd);
      }
      case "mcp_list": {
        const { server, room: requested } = inputs.mcp_list.parse(raw);
        const names = this.shared.refresh(undefined, caller.cwd);
        if (!server) return names;
        const room = this.roomFor(caller, requested);
        const upstream = await this.shared.get(room, server, caller.cwd);
        return { ...await upstream.catalog(signal), room };
      }
      case "mcp_call": {
        const { server, room: requested, ...params } = inputs.mcp_call.parse(raw);
        const room = this.roomFor(caller, requested);
        const upstream = await this.shared.get(room, server, caller.cwd);
        const result = await upstream.call(params, signal);
        // Anonymous clients need a model-visible handle even if the upstream returns only an image.
        if (!requested && !caller.room && !caller.attempt && !caller.openCodeSession && !caller.conversation)
          result.content = [...result.content, { type: "text", text: `Use ${room} as the room for follow-ups and dispatch.` }];
        return { ...result, _meta: { ...result._meta, "agent-room/room": room } };
      }
      case "mcp_read": {
        const { server, uri, room: requested } = inputs.mcp_read.parse(raw);
        const room = this.roomFor(caller, requested);
        const upstream = await this.shared.get(room, server, caller.cwd);
        return { ...await upstream.client.readResource({ uri }, { signal }), room };
      }
      case "mcp_prompt": {
        const { server, room: requested, ...params } = inputs.mcp_prompt.parse(raw);
        const room = this.roomFor(caller, requested);
        const upstream = await this.shared.get(room, server, caller.cwd);
        return { ...await upstream.client.getPrompt(params, { signal }), room };
      }
      case "dispatch": {
        const input = inputs.dispatch.parse(raw);
        const receipt = await this.dispatch(input, caller);
        if (receipt.delivery === "wake" || !input.timeout_ms) return receipt;
        return { ...receipt, ...await this.wait({ work: receipt.work, after: receipt.after, timeout_ms: input.timeout_ms }, signal) };
      }
      case "read": return this.read(inputs.read.parse(raw), caller);
      case "wait": return this.wait(inputs.wait.parse(raw), signal);
      case "post": {
        const parsed = inputs.post.parse(raw);
        const entry = await this.post(parsed, caller);
        const targeted = parsed.to.startsWith("attempt:") || parsed.to.startsWith("work:");
        if (parsed.timeout_ms > 0 && targeted && entry.work) {
          const waited = await this.wait({ work: entry.work, after: entry.cursor, timeout_ms: parsed.timeout_ms }, signal);
          return { ...entry, after: entry.cursor, ...waited };
        }
        return entry;
      }
      case "answer": {
        const parsed = inputs.answer.parse(raw);
        const entry = this.answer(parsed, caller);
        if (parsed.timeout_ms > 0) {
          const waited = await this.wait({ work: entry.work, after: entry.cursor, timeout_ms: parsed.timeout_ms }, signal);
          return { ...entry, after: entry.cursor, ...waited };
        }
        return { ...entry, after: entry.cursor };
      }
      case "cancel": return this.cancel(inputs.cancel.parse(raw).attempt, caller);
      case "resume": {
        const { attempt, text, timeout_ms } = inputs.resume.parse(raw);
        const a = this.board.attempt(attempt);
        if (a.state !== "unknown" || !a.session) throw new HttpError(400, "Resume needs an interrupted attempt with a saved session ID");
        // Claim the attempt so a second resume fails and deliveries wait; a failed reconnect leaves it resumable.
        this.board.state(a.id, "running");
        const live = this.runtime(a.id);
        live.busy = true;
        try { await this.start(a, live); }
        catch (error) { void this.release(a.id); this.board.state(a.id, "unknown"); throw error; }
        finally { live.busy = false; }
        const entry = this.board.append(a, "resumed", text);
        this.enqueue({ ...a, state: "running" }, text);
        if (timeout_ms > 0) {
          const waited = await this.wait({ work: a.work, after: entry.cursor, timeout_ms }, signal);
          return { work: a.work, attempt: a.id, after: entry.cursor, ...waited };
        }
        return { work: a.work, attempt: a.id, after: entry.cursor };
      }
      case "archive": {
        if (caller.attempt) throw new HttpError(403, "Operation archive is not allowed for a worker");
        const { work, archived, cleanup_worktree } = inputs.archive.parse(raw);
        const latest = this.board.latest(work);
        let worktree_cleaned = false;
        if (cleanup_worktree) {
          if (!(finished(latest.state) || latest.state === "idle"))
            throw new HttpError(400, "Cannot clean up worktree while work is still active");
          await this.release(latest.id);
          if (latest.source_cwd) {
            await removeWorktree(home, latest.cwd, latest.source_cwd);
            worktree_cleaned = true;
          }
        }
        this.board.setArchived(work, archived);
        return cleanup_worktree !== undefined ? { work, archived, worktree_cleaned } : { work, archived };
      }
      case "submit": {
        const parsed = inputs.submit.parse(raw);
        if (caller.attempt) {
          if (parsed.attempt && parsed.attempt !== caller.attempt.id)
            throw new HttpError(403, "Cannot submit another attempt");
          return this.submit(caller.attempt, parsed);
        }
        if (!parsed.attempt)
          throw new HttpError(400, "Only a worker's bound room connection can submit its assignment");
        if (parsed.files.length > 0)
          throw new HttpError(400, "File attachments require a worker workspace");
        const a = this.board.attempt(parsed.attempt);
        if (a.state !== "idle")
          throw new HttpError(400, "Only an idle unsubmitted attempt can be promoted to submitted");
        return this.submit(a, { ...parsed, files: [] });
      }
      case "ask": {
        if (!caller.attempt) throw new HttpError(400, "Only a managed worker can ask its requester");
        const { question, choices } = inputs.ask.parse(raw);
        return this.ask(caller.attempt, "question", question, { choices }, signal);
      }
    }
  }
  dispatch(input: Input<"dispatch">, caller: Caller) {
    const selected = input.room ?? caller.room;
    const who = caller.attempt?.id ?? caller.openCodeSession ?? (caller.conversation && `conversation:${caller.conversation}`)
      ?? (selected ? roomAddress(selected) : "local");
    const key = input.request_key ?? randomUUID();
    const handle = JSON.stringify([who, key]);
    const pending = this.preparing.get(handle);
    if (pending) return pending;
    const promise = this.create(input, caller, who, key).finally(() => this.preparing.delete(handle));
    this.preparing.set(handle, promise);
    return promise;
  }
  async create(input: Input<"dispatch">, caller: Caller, who: string, key: string): Promise<Receipt> {
    if (this.draining && !caller.attempt) throw new HttpError(503, "Agent Room is draining for shutdown");
    this.reloadProfiles();
    const db = this.board.db;
    // Before room-scoped callers, named CLI dispatches were recorded under "local".
    const prior = db.query<{ receipt: string }, [string, string, string | null]>(`SELECT receipt FROM attempts
      WHERE request_key=?1 AND (caller=?2 OR (caller='local' AND room=?3)) ORDER BY caller=?2 DESC LIMIT 1`)
      .get(key, who, who.startsWith("room:") ? who : null);
    if (prior) return JSON.parse(prior.receipt);
    const target = input.target.replace(/@workstation$/, "");
    const profile = this.profiles[target];
    if (!profile) throw new HttpError(404, `Unknown target ${target}. Use targets to list installed names.`);
    if (!installed(profile.command)) throw new HttpError(400, `Target ${target} needs the missing command ${profile.command}. Use targets to choose an installed target.`);
    const previous = input.work ? this.board.latest(input.work) : undefined;
    if (previous && input.parent) throw new HttpError(400, "A handoff keeps its parent; use parent only for new child work");
    if (input.worktree && previous && !previous.source_cwd)
      throw new HttpError(400, "worktree must be set on the initial dispatch of a work");
    const requester = caller.attempt ?? (input.parent ? this.board.latest(input.parent) : undefined);
    const parent = previous ? previous.parent : requester?.id ?? null;
    const opencode = previous ? previous.opencode : caller.openCodeSession ?? null;
    const base = previous ?? requester;
    const directory = input.cwd ?? base?.cwd;
    if (!directory) throw new HttpError(400, "Specify cwd for the first dispatch");
    if (!isAbsolute(directory)) throw new HttpError(400, "cwd must be absolute");
    const resolvedDirectory = await realpath(directory);
    // A worker cannot grant its children more than it was granted.
    const mcps = caller.attempt?.mcps ?? input.mcps ?? base?.mcps ?? [];
    const shared = this.shared.refresh(undefined, resolvedDirectory);
    const missing = mcps.filter(name => !shared.includes(name));
    if (missing.length) throw new HttpError(400, `Unknown shared MCP servers: ${missing.join(", ")}. Shared: ${shared.join(", ") || "none"}`);
    const permissions = caller.attempt?.permissions ?? input.permissions ?? base?.permissions ?? "ask";
    const delivery = input.delivery ?? previous?.delivery ?? "inbox";
    if (delivery === "wake" && !opencode && !(previous ? parent : caller.attempt))
      throw new HttpError(400, "Wake delivery requires a managed requester or an OpenCode session. Use inbox delivery from this client.");
    const room = this.roomFor(caller, input.room, base?.room);
    const workId = previous?.work ?? newId("work");
    let cwd = resolvedDirectory;
    let source_cwd: string | null = null;
    if (previous) {
      cwd = input.cwd ? resolvedDirectory : previous.cwd;
      source_cwd = input.cwd ? null : previous.source_cwd;
    } else if (input.worktree) {
      const wt = await prepareWorktree(home, resolvedDirectory, workId);
      cwd = wt.cwd;
      source_cwd = resolvedDirectory;
    }
    this.shared.bindRoomDir(room, cwd);
    const id = newId("attempt");
    const a: Attempt = {
      id, cwd, source_cwd, work: workId, room,
      parent, mailbox: input.reply_to ?? previous?.mailbox ?? caller.attempt?.id ?? newId("mailbox"), opencode,
      target, goal: input.goal, state: "queued", session: null, delivery,
      model: input.model ?? profile.model ?? null, effort: input.effort ?? profile.effort ?? null, mcps, resumable: false,
      permissions,
    };
    const receipt = this.board.transaction(() => {
      const entry = this.board.append(a, "queued", a.goal);
      const result: Receipt = {
        work: a.work, attempt: id, room: a.room, reply_to: a.mailbox, after: entry.cursor,
        state: "queued", delivery, request_key: key,
        ...(a.source_cwd ? { worktree: { cwd: a.cwd, source_cwd: a.source_cwd } } : {}),
      };
      db.prepare(`INSERT INTO attempts(id,work,room,target,goal,cwd,source_cwd,model,effort,permissions,mcps,parent,mailbox,delivery,opencode,session,state,caller,request_key,receipt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, a.work, a.room, target, a.goal, a.cwd, a.source_cwd, a.model, a.effort, a.permissions, JSON.stringify(mcps),
          a.parent, a.mailbox, delivery, a.opencode, null, "queued", who, key, JSON.stringify(result));
      return result;
    });
    this.enqueue(a, this.firstPrompt(a));
    return receipt;
  }
  runtime(id: string) {
    let live = this.live.get(id);
    if (!live) {
      live = { controller: new AbortController(), busy: false, token: randomBytes(32).toString("hex") };
      this.live.set(id, live);
      this.callbacks.set(live.token, id);
    }
    return live;
  }
  enqueue(a: Attempt, text?: string) {
    if (finished(a.state)) throw new Error(`Attempt is ${a.state}`);
    if (this.draining) return;
    const live = this.runtime(a.id);
    clearTimeout(live.idleTimer);
    live.idleTimer = undefined;
    if (!live.busy) void this.run(a, live, text);
  }
  async start(a: Attempt, live: Live) {
    this.reloadProfiles();
    const profile = this.profiles[a.target];
    if (!profile) throw new HttpError(404, `Unknown target profile ${a.target}`);
    const host: WorkerHost = {
      attempt: a, mcpUrl: `${origin}/mcp`, token: live.token,
      bindSession: id => this.board.db.prepare("UPDATE attempts SET session=? WHERE id=?").run(id, a.id),
      settings: (model, effort) => this.board.db.prepare("UPDATE attempts SET model=coalesce(?,model), effort=coalesce(?,effort) WHERE id=?").run(model, effort, a.id),
      disconnected: () => { if (!live.busy && this.live.get(a.id) === live) this.release(a.id); },
      trace: (kind, data) => this.board.trace(a.id, kind, data),
      ask: (kind, text, details, requestSignal) => this.ask(a, kind, text, details, requestSignal),
    };
    live.worker = await startWorker(profile, host, live.controller.signal);
    this.board.db.prepare("UPDATE attempts SET resumable=? WHERE id=?").run(Number(live.worker.canDetach), a.id);
  }
  async run(a: Attempt, live: Live, prompt?: string) {
    clearTimeout(live.idleTimer);
    live.idleTimer = undefined;
    live.busy = true;
    const signal = live.controller.signal;
    const db = this.board.db;
    let deliveryCursor: number | undefined;
    try {
      if (!live.worker) await this.start(a, live);
      while (!signal.aborted) {
        if (prompt === undefined) {
          const wake = this.board.nextDelivery(a.id);
          if (!wake) break;
          deliveryCursor = wake.cursor;
          if (wake.kind === "message") {
            const { artifacts } = JSON.parse(wake.data) as { artifacts: Artifact[] };
            prompt = artifacts.length ? `${wake.text}\n\nAttached files: ${JSON.stringify(artifacts)}` : wake.text;
          } else prompt = `[Agent Room · ${wake.work} · ${wake.attempt} · ${wake.kind}]\n${wake.text}\n${wake.data}`;
        }
        this.board.transaction(() => {
          this.board.state(a.id, "running");
          if (deliveryCursor !== undefined) db.prepare("UPDATE deliveries SET status='sending' WHERE entry=?").run(deliveryCursor);
        });
        this.board.trace(a.id, "prompt", prompt);
        const result = await live.worker!.turn(prompt);
        if (deliveryCursor !== undefined) {
          db.prepare("UPDATE deliveries SET status='accepted' WHERE entry=?").run(deliveryCursor);
          deliveryCursor = undefined;
        }
        if (signal.aborted || finished(this.board.attempt(a.id).state)) break;
        prompt = undefined;
        if (!this.draining && this.board.nextDelivery(a.id)) continue;
        const children = db.query<{ id: string; state: State }, [string]>("SELECT id,state FROM attempts WHERE parent=? AND opencode IS NULL AND delivery='wake'").all(a.id);
        const pending = [...this.interactions.values()];
        // A child asking this parent a question is waiting on this turn; only a permission, answered by the top requester, keeps it busy.
        const busy = children.some(c => ["queued", "running", "waiting_on_child"].includes(c.state) || (c.state === "idle" && this.board.nextDelivery(c.id))
          || (c.state === "needs_input" && pending.some(i => i.attempt === c.id && i.kind === "permission")));
        if (busy) this.board.state(a.id, "waiting_on_child");
        else this.publish(a, "turn_ended", result.text || `Turn ended: ${result.stopReason}`, { stopReason: result.stopReason }, "idle");
        break;
      }
    } catch (error) {
      if (deliveryCursor !== undefined)
        db.prepare("UPDATE deliveries SET status='unknown',error=? WHERE entry=?").run(String(error), deliveryCursor);
      if (!signal.aborted && !finished(this.board.attempt(a.id).state))
        this.publish(a, "failed", String(error), {}, "failed");
    } finally {
      live.busy = false;
      this.notifyDrain();
      const state = this.board.attempt(a.id).state;
      const idleMs = workerIdleMs();
      const stayWarm = !this.draining && !!live.worker?.keepWarm && idleMs > 0
        && (state === "idle" || state === "waiting_on_child" || state === "submitted");
      if (stayWarm) {
        clearTimeout(live.idleTimer);
        live.idleTimer = setTimeout(() => {
          if (!live.busy && this.live.get(a.id) === live) void this.release(a.id);
        }, idleMs);
        live.idleTimer.unref?.();
      } else if (live.worker?.canDetach || finished(state) || this.draining) {
        void this.release(a.id);
      }
    }
  }
  release(id: string): Promise<void> {
    const live = this.live.get(id);
    if (!live) return Promise.resolve();
    clearTimeout(live.idleTimer);
    live.idleTimer = undefined;
    this.callbacks.delete(live.token);
    live.controller.abort();
    this.live.delete(id);
    this.notifyDrain();
    return live.worker?.close?.() ?? Promise.resolve();
  }
  publish(a: Attempt, kind: string, text: string, data: JsonAnswer, state?: State, artifacts: Artifact[] = [], requester = a) {
    // Permissions belong to the worker but the actionable notice belongs to the top requester's work.
    const entry = this.board.transaction(() => {
      if (state) this.board.state(a.id, state);
      if (state && finished(state) && state !== "unknown")
        this.board.db.prepare("UPDATE deliveries SET status='mailbox_only' WHERE destination=? AND status='queued'").run(a.id);
      this.board.recordArtifacts(artifacts);
      if (requester.id !== a.id) this.board.append(a, kind, text, data);
      const e = this.board.append(requester, kind, text, data);
      if (requester.delivery === "wake" && (requester.parent || requester.opencode)) {
        const destination = requester.opencode ?? requester.parent!;
        this.board.queueDelivery(e.cursor, destination);
      }
      return e;
    });
    if (requester.delivery === "wake") queueMicrotask(() => { if (!this.stopped) void this.deliver(entry.cursor); });
    this.board.trace(a.id, kind, { ...data, text });
    if (requester.id !== a.id) this.board.trace(requester.id, kind, { ...data, text });
    return entry;
  }
  async deliver(cursor: number) {
    const db = this.board.db;
    const row = db.query<{ destination: string; message_id: string }, [number]>("SELECT destination,message_id FROM deliveries WHERE entry=? AND status='queued'").get(cursor);
    if (!row) return;
    if (row.destination.startsWith("attempt:")) {
      const parent = this.board.attempt(row.destination);
      if (parent.state === "unknown") return; // Explicit resume drains its queued deliveries.
      if (finished(parent.state)) db.prepare("UPDATE deliveries SET status='mailbox_only' WHERE entry=?").run(cursor);
      else this.enqueue(parent);
      return;
    }
    db.prepare("UPDATE deliveries SET status='sending' WHERE entry=?").run(cursor);
    const entry = db.query<{ work: string; attempt: string; kind: string; text: string; data: string }, [number]>("SELECT work,attempt,kind,text,data FROM entries WHERE cursor=?").get(cursor)!;
    const text = `[Agent Room · ${entry.work} · ${entry.attempt} · ${entry.kind}]\n${entry.text}\n${entry.data}`;
    const backoffs = [500, 1500];
    let lastError: unknown;
    for (let attempt = 0; attempt <= backoffs.length; attempt++) {
      if (this.stopped) return;
      try {
        const server = process.env.AGENT_ROOM_OPENCODE_SERVER;
        await exec("opencode", ["api", ...(server ? ["--server", server] : []), "post", `/api/session/${encodeURIComponent(row.destination)}/synthetic`, "--data",
          JSON.stringify({ id: row.message_id, text, description: `Agent Room: ${entry.kind}`, delivery: "queue" })]);
        db.prepare("UPDATE deliveries SET status='accepted',error=NULL WHERE entry=?").run(cursor);
        return;
      } catch (error) {
        lastError = error;
        const delay = backoffs[attempt];
        if (delay === undefined || this.stopped) break;
        await Bun.sleep(delay);
      }
    }
    if (!this.stopped) db.prepare("UPDATE deliveries SET status='failed',error=? WHERE entry=?").run(String(lastError), cursor);
  }
  async submit(a: Attempt, input: Input<"submit">) {
    if (this.board.attempt(a.id).state === "submitted") return this.board.submission(a.id);
    const artifacts = await attach(home, a.cwd, input.files);
    const ws = a.source_cwd ? await worktreeStatus(a.cwd).catch(() => undefined) : undefined;
    const state = this.board.attempt(a.id).state;
    if (state === "submitted") return this.board.submission(a.id);
    if (finished(state)) throw new HttpError(400, `Attempt is ${state}`);
    const data: JsonAnswer = {
      artifacts,
      ...(a.source_cwd ? { workspace: { isolated: true, cwd: a.cwd, source_cwd: a.source_cwd, ...(ws ?? {}) } } : {}),
    };
    return this.publish(a, "submitted", input.text, data, "submitted", artifacts);
  }
  async post(input: Input<"post">, caller: Caller) {
    if (input.files.length > 0 && caller.isBoard)
      throw new HttpError(403, "Board connections cannot attach local files");
    const target = input.to.startsWith("attempt:") ? this.board.attempt(input.to)
      : input.to.startsWith("work:") ? this.board.latest(input.to)
      : undefined;
    if (caller.attempt && target && target.room !== caller.attempt.room)
      throw new HttpError(403, "Workers cannot post to attempts in another room");
    const a = target ?? caller.attempt;
    const reopen = target?.state === "submitted" && target.resumable;
    if (target && finished(target.state) && !reopen) throw new HttpError(400, "Start a new attempt for completed work");
    const attachCwd = caller.attempt ? caller.attempt.cwd : (caller.cwd ?? target?.cwd);
    if (input.files.length > 0 && !attachCwd)
      throw new HttpError(400, "File attachments require a workspace cwd");
    const artifacts = input.files.length > 0 ? await attach(home, attachCwd!, input.files) : [];
    const room = input.to.startsWith("room:") ? input.to : a?.room ?? this.roomFor(caller);
    const entry = this.board.transaction(() => {
      this.board.recordArtifacts(artifacts);
      const message = this.board.append({ work: a?.work ?? "", id: a?.id ?? "", room, mailbox: target ? target.id : input.to }, "message", input.text,
        { artifacts, from: caller.attempt?.id ?? "local" });
      // A follow-up continues the submitted session; its next submit publishes a new answer.
      if (reopen) this.board.state(target.id, "idle");
      if (target) this.board.queueDelivery(message.cursor, target.id);
      return message;
    });
    if (target) void this.deliver(entry.cursor);
    return { ...entry, after: entry.cursor };
  }
  async ask(a: Attempt, kind: string, question: string, details: JsonAnswer, signal: AbortSignal): Promise<JsonAnswer> {
    const live = this.live.get(a.id);
    if (!live || finished(this.board.attempt(a.id).state)) throw new Error("Worker is no longer active");
    if (kind === "permission") {
      // Room's own tools only reach Room. allow_all approves the rest; read_only approves reads and refuses the rest.
      const tool = (details.tool ?? {}) as { name?: string; tool_name?: string; kind?: string };
      const toolName = String(tool.tool_name ?? tool.name ?? "");
      const options = details.options as Array<{ optionId: string; kind?: string }>;
      const allow = options.find(o => o.kind === "allow_always") ?? options.find(o => o.kind === "allow_once");
      const reject = options.find(o => o.kind === "reject_once") ?? options.find(o => o.kind === "reject_always");
      const reads = ["read", "search", "fetch", "think"].includes(tool.kind ?? "") || claudeReadTools.includes(tool.tool_name ?? "");
      const own = /^mcp_+agent_room_+\w+$/.test(tool.name ?? tool.tool_name ?? "");
      const remembered = this.rememberedPermissions.get(a.id);
      const isRemembered = Boolean(remembered && (remembered.has("*") || (toolName && remembered.has(toolName))));
      const choice = own || a.permissions === "allow_all" || isRemembered || (a.permissions === "read_only" && reads) ? allow
        : a.permissions === "read_only" ? reject : undefined;
      if (choice) {
        this.board.append(a, choice === allow ? "approved" : "refused", question, { kind: "permission", option: choice.optionId });
        return { option: choice.optionId };
      }
    }
    const aborted = AbortSignal.any([signal, live.controller.signal]);
    aborted.throwIfAborted();
    const interaction = newId("input");
    const result = Promise.withResolvers<JsonAnswer>();
    const abort = () => result.reject(new Error("Interaction expired"));
    this.interactions.set(interaction, { attempt: a.id, kind, details, question, resolve: result.resolve });
    aborted.addEventListener("abort", abort, { once: true });
    try {
      let requester = a;
      if (kind === "permission") {
        while (requester.parent && !requester.opencode) requester = this.board.attempt(requester.parent);
      }
      this.publish(a, "needs_input", question, { ...details, interaction, kind, sourceAttempt: a.id, sourceWork: a.work }, "needs_input", [], requester);
      this.notifyDrain();
      return await result.promise;
    } finally {
      this.interactions.delete(interaction);
      aborted.removeEventListener("abort", abort);
      if (!this.stopped && this.board.attempt(a.id).state === "needs_input" &&
          !Array.from(this.interactions.values()).some(i => i.attempt === a.id)) this.board.state(a.id, "running");
    }
  }
  answer(input: Input<"answer">, caller: Caller) {
    const pending = this.interactions.get(input.interaction);
    if (!pending) throw new HttpError(400, "Interaction is already resolved or its worker disconnected");
    const a = this.board.attempt(pending.attempt);
    if (caller.attempt) {
      if (pending.kind === "permission") throw new HttpError(403, "Permission requests must be answered by the human requester");
      if (a.parent !== caller.attempt.id) throw new HttpError(403, "This question is addressed to a different requester");
    }
    if (input.answer === undefined) throw new HttpError(400, "Supply the answer to this interaction");
    const answer = typeof input.answer === "object" && input.answer !== null && !Array.isArray(input.answer)
      ? input.answer as JsonAnswer : { value: input.answer };
    if (pending.kind === "permission") {
      const options = pending.details.options as Array<{ optionId: string; kind?: string }>;
      const chosen = options.find(o => o.optionId === answer.option);
      if (!chosen) throw new HttpError(400, "Choose one of the listed option IDs");
      const tool = pending.details.tool as { tool_name?: string; name?: string } | undefined;
      const toolName = String(tool?.tool_name ?? tool?.name ?? "");
      if (chosen.optionId === "allow_all") {
        let set = this.rememberedPermissions.get(a.id);
        if (!set) { set = new Set(); this.rememberedPermissions.set(a.id, set); }
        set.add("*");
      } else if (chosen.kind === "allow_always" && toolName) {
        let set = this.rememberedPermissions.get(a.id);
        if (!set) { set = new Set(); this.rememberedPermissions.set(a.id, set); }
        set.add(toolName);
      }
    }
    this.interactions.delete(input.interaction);
    pending.resolve(answer);
    this.board.trace(a.id, "answered", { interaction: input.interaction, answer, kind: pending.kind });
    return this.board.append(a, "answered", "Interaction answered", { interaction: input.interaction, answer, kind: pending.kind });
  }
  private isDescendant(attempt: Attempt, ancestorId: string): boolean {
    let cur: Attempt | undefined = attempt;
    const seen = new Set<string>();
    while (cur?.parent && !seen.has(cur.id)) {
      if (cur.parent === ancestorId) return true;
      seen.add(cur.id);
      try { cur = this.board.attempt(cur.parent); }
      catch { return false; }
    }
    return false;
  }
  cancel(id: string, caller: Caller = {}) {
    const a = this.board.attempt(id);
    if (caller.attempt && a.id !== caller.attempt.id && !this.isDescendant(a, caller.attempt.id))
      throw new HttpError(403, "Workers can only cancel their own attempt or delegated child attempts");
    if (finished(a.state)) return { attempt: id, state: a.state };
    this.publish(a, "cancelled", "Cancelled by requester", {}, "cancelled");
    void this.release(id);
    return { attempt: id, state: "cancelled" };
  }
  async read({ address, after, permissions, offset, max_bytes }: Input<"read">, caller: Caller) {
    const db = this.board.db;
    if (!address && !caller.attempt) {
      return db.prepare("SELECT id,work,room,target,goal,state,mailbox,cwd,source_cwd FROM attempts ORDER BY rowid DESC LIMIT 100").all();
    }
    address ??= caller.attempt!.id;
    if (address.startsWith("artifact:")) {
      const row = db.query<Artifact, [string]>("SELECT * FROM artifacts WHERE id=?").get(address);
      if (!row) throw new HttpError(404, `Unknown artifact ${address}`);
      const blobPath = join(home, "blobs", String(row.digest));
      const mime = artifactMime(row.filename);
      const base = { ...row, mime, download: `/artifacts/${address}`, path: blobPath };
      if (mime.startsWith("image/")) {
        return { ...base, binary: true };
      }
      const end = Math.min(row.size, offset + max_bytes);
      const bytes = end > offset
        ? new Uint8Array(await Bun.file(blobPath).slice(offset, end).arrayBuffer())
        : new Uint8Array(0);
      if (bytes.includes(0)) {
        return { ...base, binary: true };
      }
      const validBytes = offset + bytes.length < row.size ? trimIncompleteUtf8Tail(bytes) : bytes;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(validBytes);
        const nextOffset = offset + validBytes.length;
        const truncated = nextOffset < row.size;
        return {
          ...base,
          text,
          offset,
          bytes_read: validBytes.length,
          truncated,
          ...(truncated ? { next_offset: nextOffset } : {}),
        };
      } catch {
        return { ...base, binary: true };
      }
    }
    const column = address.startsWith("work:") ? "work" : address.startsWith("attempt:") ? "attempt"
      : address.startsWith("room:") ? "room" : "recipient";
    const entries = this.board.entries(column, address, after, permissions);
    const result: JsonAnswer = { entries, after: entries.at(-1)?.cursor ?? after };
    if (column === "work" || column === "attempt") {
      const a = column === "work" ? this.board.latest(address) : this.board.attempt(address);
      result.attempt = a;
      result.progress = this.board.progress(a.id);
      result.deliveries = db.prepare("SELECT d.entry,d.status,d.error FROM deliveries d JOIN entries e ON d.entry=e.cursor WHERE e.attempt=? ORDER BY d.entry").all(a.id);
    } else result.address = address;
    return result;
  }
  async wait({ work, after, works, timeout_ms }: Input<"wait">, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!work && !works?.length) throw new HttpError(400, "Specify work or works");
    if (!works?.length) {
      const targetWork = work!;
      let cursor = after;
      const read = () => {
        const a = this.board.latest(targetWork);
        for (;;) {
          const entries = this.board.entries("work", targetWork, cursor);
          const entry = entries.find(e => notices.has(e.kind));
          if (entry) {
            return {
              work: targetWork,
              after: entry.cursor,
              entry,
              state: a.state,
              ...(entry.kind === "turn_ended" ? { hint: TURN_ENDED_HINT } : {}),
            };
          }
          cursor = entries.at(-1)?.cursor ?? cursor;
          if (entries.length < 100) break;
        }
        if (finished(a.state) || (a.state === "idle" && !this.board.nextDelivery(a.id))) return { work: targetWork, after: cursor, state: a.state };
      };
      const current = read();
      if (current) return current;
      signal.throwIfAborted();
      const changed = Promise.withResolvers<Record<string, unknown>>();
      const update = () => { const value = read(); if (value) changed.resolve(value); };
      const abort = () => changed.reject(new Error("Wait disconnected"));
      const timer = setTimeout(() => {
        const latest = this.board.latest(targetWork);
        changed.resolve({ work: targetWork, after: cursor, state: latest.state, timeout: true, progress: this.board.progress(latest.id) });
      }, timeout_ms);
      this.board.changes.on(targetWork, update);
      signal.addEventListener("abort", abort, { once: true });
      try { return await changed.promise; }
      finally {
        clearTimeout(timer);
        this.board.changes.off(targetWork, update);
        signal.removeEventListener("abort", abort);
      }
    }

    const cursors: Record<string, number> = {};
    const uniqueWorks: string[] = [];
    for (const item of works) {
      if (Object.hasOwn(cursors, item.work)) {
        cursors[item.work] = Math.min(cursors[item.work]!, item.after);
      } else {
        cursors[item.work] = item.after;
        uniqueWorks.push(item.work);
      }
    }
    for (const w of uniqueWorks) this.board.latest(w);

    const read = (): Record<string, unknown> | undefined => {
      const states: Record<string, State> = {};
      let allSettled = true;
      for (const w of uniqueWorks) {
        const latest = this.board.latest(w);
        for (;;) {
          const entries = this.board.entries("work", w, cursors[w]!);
          const entry = entries.find(e => notices.has(e.kind));
          if (entry) {
            cursors[w] = entry.cursor;
            return {
              work: w,
              after: entry.cursor,
              entry,
              state: latest.state,
              cursors: { ...cursors },
              ...(entry.kind === "turn_ended" ? { hint: TURN_ENDED_HINT } : {}),
            };
          }
          cursors[w] = entries.at(-1)?.cursor ?? cursors[w]!;
          if (entries.length < 100) break;
        }
        states[w] = latest.state;
        if (!(finished(latest.state) || (latest.state === "idle" && !this.board.nextDelivery(latest.id)))) {
          allSettled = false;
        }
      }
      if (allSettled) {
        const first = works[0]!.work;
        return { work: first, after: cursors[first]!, state: states[first]!, states, cursors: { ...cursors } };
      }
    };
    const current = read();
    if (current) return current;
    signal.throwIfAborted();
    const changed = Promise.withResolvers<Record<string, unknown>>();
    const update = () => {
      try {
        const value = read();
        if (value) changed.resolve(value);
      } catch (error) {
        changed.reject(error);
      }
    };
    const abort = () => changed.reject(new Error("Wait disconnected"));
    const timer = setTimeout(() => {
      const states: Record<string, State> = {};
      const progress: Record<string, AttemptProgress> = {};
      for (const w of uniqueWorks) {
        const latest = this.board.latest(w);
        states[w] = latest.state;
        progress[w] = this.board.progress(latest.id);
      }
      changed.resolve({ timeout: true, states, cursors: { ...cursors }, progress });
    }, timeout_ms);
    for (const w of uniqueWorks) this.board.changes.on(w, update);
    signal.addEventListener("abort", abort, { once: true });
    try { return await changed.promise; }
    finally {
      clearTimeout(timer);
      for (const w of uniqueWorks) this.board.changes.off(w, update);
      signal.removeEventListener("abort", abort);
    }
  }
  async close() {
    this.stopped = true;
    const closing = [...this.live.keys()].map(id => this.release(id));
    await Promise.allSettled([...closing, closeProbes()]);
  }
}
