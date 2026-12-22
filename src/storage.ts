import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { HttpError, type Artifact, type Attempt, type AttemptProgress, type Entry, type State } from "./api.ts";

type StoredEntry = Omit<Entry, "data"> & { data: string };

export const newId = (kind: string) => `${kind}:${randomUUID()}`;
export class Board {
  db: Database;
  changes = new EventEmitter();
  private pendingTraces = new Map<string, { kind: "text" | "thought"; text: string; timer: Timer }>();
  constructor(home: string) {
    this.db = new Database(join(home, "room.sqlite"), { create: true });
    this.changes.setMaxListeners(0);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS mcp_sources (path TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS conversation_rooms (conversation TEXT PRIMARY KEY, room TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, work TEXT NOT NULL, room TEXT NOT NULL, target TEXT NOT NULL,
        goal TEXT NOT NULL, cwd TEXT NOT NULL, source_cwd TEXT, model TEXT, effort TEXT,
        permissions TEXT NOT NULL, mcps TEXT NOT NULL, resumable INTEGER NOT NULL DEFAULT 0,
        parent TEXT, mailbox TEXT NOT NULL, delivery TEXT NOT NULL, opencode TEXT,
        session TEXT, state TEXT NOT NULL, caller TEXT NOT NULL, request_key TEXT NOT NULL,
        receipt TEXT NOT NULL, UNIQUE(caller,request_key)
      );
      CREATE INDEX IF NOT EXISTS attempts_work ON attempts(work);
      CREATE TABLE IF NOT EXISTS entries (
        cursor INTEGER PRIMARY KEY, work TEXT NOT NULL, attempt TEXT NOT NULL, room TEXT NOT NULL,
        recipient TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL,
        time TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS entries_work ON entries(work,cursor);
      CREATE INDEX IF NOT EXISTS entries_recipient ON entries(recipient,cursor);
      CREATE TABLE IF NOT EXISTS traces (
        cursor INTEGER PRIMARY KEY, attempt TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS traces_attempt ON traces(attempt,cursor);
      CREATE TABLE IF NOT EXISTS deliveries (
        entry INTEGER PRIMARY KEY REFERENCES entries(cursor), destination TEXT NOT NULL,
        message_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', error TEXT
      );
      CREATE INDEX IF NOT EXISTS deliveries_destination ON deliveries(destination,status,entry);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, filename TEXT NOT NULL, digest TEXT NOT NULL, size INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS archived_works (work TEXT PRIMARY KEY);
    `);
    // Databases created before traces carried a time gain the column; older rows have none.
    if (!this.db.query("SELECT 1 FROM pragma_table_info('traces') WHERE name='time'").get())
      this.db.exec("ALTER TABLE traces ADD COLUMN time TEXT");
    if (!this.db.query("SELECT 1 FROM pragma_table_info('attempts') WHERE name='source_cwd'").get())
      this.db.exec("ALTER TABLE attempts ADD COLUMN source_cwd TEXT");
  }
  transaction<T>(action: () => T): T {
    return this.db.transaction(action).immediate();
  }
  attempt(id: string): Attempt {
    const row = this.db.query<Omit<Attempt, "mcps" | "resumable"> & { mcps: string; resumable: number }, [string]>(`SELECT id,work,room,target,goal,cwd,source_cwd,model,effort,permissions,mcps,resumable,
      parent,mailbox,delivery,opencode,session,state FROM attempts WHERE id=?`).get(id);
    if (!row) throw new HttpError(404, `Unknown attempt ${id}`);
    return { ...row, source_cwd: row.source_cwd ?? null, mcps: JSON.parse(row.mcps), resumable: !!row.resumable };
  }
  latest(work: string): Attempt {
    const row = this.db.query<Pick<Attempt, "id">, [string]>("SELECT id FROM attempts WHERE work=? ORDER BY rowid DESC LIMIT 1").get(work);
    if (!row) throw new HttpError(404, `Unknown work ${work}`);
    return this.attempt(row.id);
  }
  state(id: string, state: State) {
    this.db.prepare("UPDATE attempts SET state=? WHERE id=?").run(state, id);
    this.trace(id, "state", state);
    queueMicrotask(() => this.changes.emit("board"));
  }
  setArchived(work: string, archived: boolean) {
    if (archived) this.db.prepare("INSERT OR IGNORE INTO archived_works(work) VALUES(?)").run(work);
    else this.db.prepare("DELETE FROM archived_works WHERE work=?").run(work);
    queueMicrotask(() => this.changes.emit("board"));
  }
  archivedWorks(): string[] {
    return this.db.query<{ work: string }, []>("SELECT work FROM archived_works ORDER BY rowid").all().map(r => r.work);
  }
  queueDelivery(entry: number, destination: string) {
    this.db.prepare("INSERT INTO deliveries(entry,destination,message_id) VALUES(?,?,?)")
      .run(entry, destination, `msg_${randomUUID().replaceAll("-", "")}`);
  }
  nextDelivery(destination: string) {
    return this.db.query<Pick<StoredEntry, "cursor" | "kind" | "text" | "data" | "work" | "attempt">, [string]>(
      `SELECT e.cursor,e.kind,e.text,e.data,e.work,e.attempt FROM deliveries d JOIN entries e ON e.cursor=d.entry
       WHERE d.destination=? AND d.status='queued' ORDER BY d.entry LIMIT 1`).get(destination);
  }
  submission(id: string): Entry {
    const row = this.db.query<StoredEntry, [string]>("SELECT * FROM entries WHERE attempt=? AND kind='submitted' ORDER BY cursor DESC LIMIT 1").get(id)!;
    return { ...row, data: JSON.parse(row.data) };
  }
  recordArtifacts(files: Artifact[]) {
    for (const f of files) this.db.prepare("INSERT INTO artifacts VALUES(?,?,?,?)").run(f.id, f.filename, f.digest, f.size);
  }
  append(a: Pick<Attempt, "work" | "id" | "room" | "mailbox">, kind: string, text: string, data: Record<string, unknown> = {}, recipient = a.mailbox): Entry {
    const row = this.db.query<StoredEntry, string[]>("INSERT INTO entries(work,attempt,room,recipient,kind,text,data) VALUES(?,?,?,?,?,?,?) RETURNING *")
      .get(a.work, a.id, a.room, recipient, kind, text, JSON.stringify(data))!;
    const entry = { ...row, data };
    // Notify after the enclosing synchronous transaction, so readers only observe commits.
    queueMicrotask(() => { this.changes.emit(a.work); this.changes.emit("board"); });
    return entry;
  }
  entries(column: "work" | "room" | "attempt" | "recipient", address: string, after: number, permissions = true, count = 100): Entry[] {
    const clause = column === "attempt" ? "(attempt=?1 OR recipient=?1)" : `${column}=?1`;
    const quiet = permissions ? "" : " AND kind NOT IN ('approved','refused') AND NOT (kind IN ('needs_input','answered') AND data->>'kind' IS 'permission')";
    return this.db.query<StoredEntry, [string, number, number]>(`SELECT * FROM entries WHERE ${clause}${quiet} AND cursor>?2 ORDER BY cursor LIMIT ?3`)
      .all(address, after, count).map(row => ({ ...row, data: JSON.parse(row.data) }));
  }
  private insertTrace(attempt: string, kind: string, data: unknown) {
    this.db.prepare("INSERT INTO traces(attempt,kind,data,time) VALUES(?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(attempt, kind, JSON.stringify(data));
    this.changes.emit(`trace:${attempt}`);
  }
  flushTraces(attempt?: string) {
    if (!attempt) {
      for (const id of [...this.pendingTraces.keys()]) this.flushTraces(id);
      return;
    }
    const pending = this.pendingTraces.get(attempt);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingTraces.delete(attempt);
    this.insertTrace(attempt, pending.kind, pending.text);
  }
  trace(attempt: string, kind: string, data: unknown) {
    if ((kind === "text" || kind === "thought") && typeof data === "string") {
      const existing = this.pendingTraces.get(attempt);
      if (existing && existing.kind !== kind) this.flushTraces(attempt);
      const current = this.pendingTraces.get(attempt);
      if (current) {
        current.text += data;
        if (current.text.length >= 4096) this.flushTraces(attempt);
        return;
      }
      const timer = setTimeout(() => this.flushTraces(attempt), 120);
      timer.unref?.();
      this.pendingTraces.set(attempt, { kind, text: data, timer });
      return;
    }
    this.flushTraces(attempt);
    this.insertTrace(attempt, kind, data);
  }
  traces(attempt: string, after: number) {
    this.flushTraces(attempt);
    return this.db.query<Pick<StoredEntry, "cursor" | "kind" | "data"> & { time: string | null }, [string, number]>("SELECT cursor,kind,data,time FROM traces WHERE attempt=? AND cursor>? ORDER BY cursor LIMIT 200")
      .all(attempt, after).map(row => ({ ...row, data: JSON.parse(row.data) }));
  }
  progress(attemptId: string): AttemptProgress {
    this.flushTraces(attemptId);
    const a = this.attempt(attemptId);
    const now = Date.now();
    const entryTimes = this.db.query<{ started: string | null; last_entry: string | null }, [string, string]>(
      "SELECT min(time) AS started, max(time) AS last_entry FROM entries WHERE work=? AND attempt=?",
    ).get(a.work, attemptId);
    const traceTimes = this.db.query<{ last_trace: string | null }, [string]>(
      "SELECT max(time) AS last_trace FROM traces WHERE attempt=?",
    ).get(attemptId);
    const startedTs = entryTimes?.started ? Date.parse(entryTimes.started) : NaN;
    const elapsed_ms = Number.isFinite(startedTs) ? Math.max(0, now - startedTs) : null;
    const lastEntryTs = entryTimes?.last_entry ? Date.parse(entryTimes.last_entry) : NaN;
    const lastTraceTs = traceTimes?.last_trace ? Date.parse(traceTimes.last_trace) : NaN;
    const latestTs = Number.isFinite(lastEntryTs) && Number.isFinite(lastTraceTs)
      ? Math.max(lastEntryTs, lastTraceTs)
      : Number.isFinite(lastTraceTs) ? lastTraceTs : lastEntryTs;
    const idle_ms = Number.isFinite(latestTs) ? Math.max(0, now - latestTs) : null;

    const toolRows = this.db.query<{ data: string }, [string]>(
      "SELECT data FROM traces WHERE attempt=? AND kind='tool' ORDER BY cursor ASC",
    ).all(attemptId);
    const toolsById = new Map<string, { name?: string; title?: string; status?: string }>();
    let idlessTools = 0;
    let lastTool: { name?: string; title?: string; status?: string } | undefined;
    for (const row of toolRows) {
      const item = JSON.parse(row.data) as { id?: unknown; name?: unknown; title?: unknown; status?: unknown };
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" && item.id ? item.id : undefined;
      const patch: { name?: string; title?: string; status?: string } = {};
      if (typeof item.name === "string" && item.name) patch.name = item.name;
      if (typeof item.title === "string" && item.title) patch.title = item.title;
      if (typeof item.status === "string" && item.status) patch.status = item.status;
      if (id) {
        const merged = { ...toolsById.get(id), ...patch };
        toolsById.set(id, merged);
        lastTool = merged;
      } else {
        idlessTools++;
        lastTool = patch;
      }
    }
    const tool_calls = toolsById.size + idlessTools;

    let plan: AttemptProgress["plan"];
    const planRow = this.db.query<{ data: string }, [string]>(
      "SELECT data FROM traces WHERE attempt=? AND kind='plan' ORDER BY cursor DESC LIMIT 1",
    ).get(attemptId);
    if (planRow) {
      const entries = JSON.parse(planRow.data) as unknown;
      if (Array.isArray(entries) && entries.length > 0) {
        const steps = entries.filter((s): s is { status?: unknown; content?: unknown } => Boolean(s && typeof s === "object"));
        const completed = steps.filter(s => s.status === "completed").length;
        const currentStep = steps.find(s => s.status === "in_progress") ?? steps.find(s => s.status !== "completed");
        const current = typeof currentStep?.content === "string" && currentStep.content.trim()
          ? currentStep.content.trim() : undefined;
        plan = { completed, total: steps.length, ...(current ? { current } : {}) };
      }
    }

    let last_output: string | undefined;
    const textRows = this.db.query<{ data: string }, [string]>(
      "SELECT data FROM traces WHERE attempt=? AND kind='text' ORDER BY cursor DESC LIMIT 8",
    ).all(attemptId);
    const joinedText = textRows.reverse().map(r => JSON.parse(r.data)).filter((s): s is string => typeof s === "string").join("").trim();
    if (joinedText) {
      last_output = joinedText.length > 240 ? `…${joinedText.slice(-239)}` : joinedText;
    } else {
      const thoughtRows = this.db.query<{ data: string }, [string]>(
        "SELECT data FROM traces WHERE attempt=? AND kind='thought' ORDER BY cursor DESC LIMIT 8",
      ).all(attemptId);
      const joinedThought = thoughtRows.reverse().map(r => JSON.parse(r.data)).filter((s): s is string => typeof s === "string").join("").trim();
      if (joinedThought) {
        last_output = joinedThought.length > 160 ? `…${joinedThought.slice(-159)}` : joinedThought;
      }
    }

    return {
      attempt: a.id,
      target: a.target,
      model: a.model,
      effort: a.effort,
      state: a.state,
      elapsed_ms,
      idle_ms,
      tool_calls,
      ...(lastTool && Object.keys(lastTool).length > 0 ? { last_tool: lastTool } : {}),
      ...(plan ? { plan } : {}),
      ...(last_output ? { last_output } : {}),
    };
  }
  close() {
    this.flushTraces();
    this.db.close();
  }
}
