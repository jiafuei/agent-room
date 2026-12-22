import type { Attempt, Receipt, State } from "../src/api.ts";

export type Row = Pick<Attempt, "id" | "work" | "room" | "target" | "goal" | "state" | "cwd" | "parent" | "model" | "effort" | "permissions"> & {
  source_cwd?: string | null;
  mcps?: string[];
  resumable: number; has_session: number; started: string | null; updated: string | null;
};
export type Pending = { id: string; attempt: string; work: string; kind: string; question: string; details: any };
export type Work = {
  id: string; attempts: Row[]; latest: Row; parent: string | null; children: Work[];
  rolled: State; archived: boolean; orphanedParent: boolean;
};
type BoardPayload = { attempts: Row[]; pending: Pending[]; sharedMcps?: string[]; archived?: string[] };

// --- Pure helpers -------------------------------------------------------------------------

export const glyphs: Record<State, [string, boolean, string]> = {
  queued: ["◌", false, "Queued"], running: ["◉", true, "Running"], needs_input: ["▲", true, "Needs input"],
  waiting_on_child: ["◎", false, "Waiting on child"], idle: ["○", false, "Idle · unsubmitted"], submitted: ["●", false, "Submitted"],
  failed: ["✕", false, "Failed"], cancelled: ["⊘", false, "Cancelled"], unknown: ["?", false, "Interrupted"],
};
export const priority: State[] = ["needs_input", "running", "queued", "waiting_on_child", "failed", "unknown", "idle", "submitted", "cancelled"];
export const active = (s: State) => ["queued", "running", "needs_input", "waiting_on_child"].includes(s);
export const finished = (s: State) => ["submitted", "failed", "cancelled", "unknown"].includes(s);

export function rel(iso: string | null | undefined) {
  if (!iso) return "";
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 45) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}
const clock = (iso?: string | null) => iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
const base = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
export const projectPath = (a: Pick<Row, "cwd" | "source_cwd">) => a.source_cwd || a.cwd;
export const projectName = (a: Pick<Row, "cwd" | "source_cwd">) => base(projectPath(a));
export const shortenHome = (path: string) => path.replace(/^\/(?:home|Users)\/[^/]+/, "~");
const permissionLabel: Record<string, string> = { ask: "Ask me", read_only: "Read-only", allow_all: "Approve all" };

export function parseStartupUrl(href: string, existingDirs: string[], fallbackWork?: string | null) {
  const url = new URL(href);
  const hashToken = url.hash.length > 1 ? url.hash.slice(1) : undefined;
  if (hashToken) url.hash = "";
  const rawCwd = url.searchParams.get("cwd")?.trim() ?? "";
  const cwd = rawCwd || undefined;
  if (url.searchParams.has("cwd")) url.searchParams.delete("cwd");
  const dirs = cwd ? [cwd, ...existingDirs.filter(d => d !== cwd)].slice(0, 12) : existingDirs.slice(0, 12);
  const work = url.searchParams.get("work") || fallbackWork || undefined;
  const attempt = url.searchParams.get("attempt") || undefined;
  const cleanRelativeUrl = `${url.pathname}${url.search}${url.hash}`;
  return { hashToken, cwd, dirs, work, attempt, cleanRelativeUrl, changed: Boolean(hashToken || rawCwd || href !== url.href) };
}

export function selectionUrl(href: string, work?: string, attempt?: string) {
  const url = new URL(href);
  if (work) url.searchParams.set("work", work);
  else url.searchParams.delete("work");
  if (work && attempt) url.searchParams.set("attempt", attempt);
  else url.searchParams.delete("attempt");
  return `${url.pathname}${url.search}${url.hash}`;
}

export function buildWorkTree(attemptsList: Row[], pendingList: Pending[], archivedIds: ReadonlySet<string>) {
  const worksMap = new Map<string, Work>();
  const attemptToWork = new Map<string, string>();
  for (const a of attemptsList.toReversed()) {
    attemptToWork.set(a.id, a.work);
    const w = worksMap.get(a.work);
    if (w) { w.attempts.push(a); w.latest = a; }
    else worksMap.set(a.work, {
      id: a.work, attempts: [a], latest: a, parent: a.parent, children: [],
      rolled: a.state, archived: archivedIds.has(a.work), orphanedParent: false,
    });
  }
  const rootList: Work[] = [];
  for (const w of worksMap.values()) {
    w.archived = archivedIds.has(w.id);
    const parent = w.parent ? worksMap.get(attemptToWork.get(w.parent) ?? "") : undefined;
    if (parent && parent !== w) parent.children.push(w);
    else { w.orphanedParent = Boolean(w.parent); rootList.push(w); }
  }
  const roll = (w: Work): State => {
    const states = [w.latest.state, ...w.children.map(roll)];
    if (pendingList.some(p => p.work === w.id)) states.push("needs_input");
    return (w.rolled = priority.find(s => states.includes(s)) ?? w.latest.state);
  };
  rootList.forEach(roll);
  const recent = (w: Work) => Date.parse(w.latest.updated ?? w.latest.started ?? "") || 0;
  const sortedRoots = rootList.toSorted((a, b) => Number(active(b.rolled)) - Number(active(a.rolled)) || recent(b) - recent(a));
  return { works: worksMap, roots: sortedRoots, attemptWork: attemptToWork };
}

export function filterMatches(w: Work, currentFilter: string, currentQuery: string): boolean {
  if (!currentQuery && currentFilter !== "archived" && currentFilter !== "input" && w.archived) return false;
  const textOk = !currentQuery || [w.latest.goal, w.latest.target, w.latest.source_cwd, w.latest.cwd, w.id, ...(w.latest.mcps ?? []), ...w.attempts.map(a => a.target)]
    .some(s => s?.toLowerCase().includes(currentQuery));
  const filterOk = currentFilter === "archived" ? w.archived
    : currentFilter === "all" || (currentFilter === "active" && active(w.rolled))
    || (currentFilter === "input" && w.rolled === "needs_input")
    || (currentFilter === "done" && !active(w.rolled));
  return (filterOk && textOk) || w.children.some(c => filterMatches(c, currentFilter, currentQuery));
}

export function visibleWorks(
  rootList: Work[],
  currentFilter: string,
  currentQuery: string,
  collapsedSet: ReadonlySet<string>,
): [Work, number][] {
  const list: [Work, number][] = [];
  const walk = (w: Work, depth: number) => {
    if (!filterMatches(w, currentFilter, currentQuery)) return;
    list.push([w, depth]);
    if (!collapsedSet.has(w.id) || currentQuery || currentFilter === "archived") {
      for (const c of w.children) walk(c, depth + 1);
    }
  };
  rootList.forEach(w => walk(w, 0));
  return list;
}

export function resolveParentLineage(
  w: Work,
  a: Row,
  attemptsList: Row[],
  worksMap: ReadonlyMap<string, Work>,
  attemptToWork: ReadonlyMap<string, string>,
) {
  const parentAttemptId = w.parent ?? a.parent;
  if (!parentAttemptId) return undefined;
  const parentAttempt = attemptsList.find(x => x.id === parentAttemptId);
  const parentWorkId = parentAttempt?.work ?? attemptToWork.get(parentAttemptId);
  const parentWork = parentWorkId ? worksMap.get(parentWorkId) : undefined;
  if (!parentWork) return undefined;
  return { parentWork, parentAttempt: parentAttempt ?? parentWork.latest };
}

export function classifyArtifact(filename: string): "image" | "markdown" | "text" | "unknown" {
  if (/\.(png|jpe?g|webp|gif)$/i.test(filename)) return "image";
  if (/\.(md|markdown|mdx)$/i.test(filename)) return "markdown";
  const name = base(filename);
  if (/\.(txt|log|json|jsonl|ya?ml|toml|xml|csv|tsv|ini|cfg|conf|env|sh|bash|zsh|fish|py|rb|rs|go|java|kt|c|cc|cpp|h|hpp|cs|swift|js|mjs|cjs|ts|mts|cts|jsx|tsx|vue|svelte|astro|html?|css|scss|less|sql|graphql|proto|diff|patch)$/i.test(filename)
    || /^(dockerfile|makefile|readme|license|changelog|\.gitignore|\.env\.example)$/i.test(name)) return "text";
  return "unknown";
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
export function decodeUtf8Text(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return null;
  }
}

export function formatBytes(bytes?: number) {
  if (bytes === undefined || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 102.4) / 10)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function readOnlyWarning(target: string, permissions: string, worktree = false): string | null {
  if (permissions === "read_only" && (target === "agy" || target === "openclaw")) {
    if (worktree) return "Isolated Git worktree enabled: live project directory stays untouched.";
    return `Note: ${target} refuses shell commands in read-only mode, but can still edit files without asking — or enable Git worktree isolation.`;
  }
  return null;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

const permissionKindOrder = ["allow_once", "allow_always", "reject_once", "reject_always"];

export function sortPermissionOptions<T extends PermissionOption>(options: readonly T[]): (T & { buttonClass: string })[] {
  const rank = (kind?: string) => {
    const idx = kind ? permissionKindOrder.indexOf(kind) : -1;
    return idx >= 0 ? idx : 99;
  };
  const sorted = options.toSorted((x, y) => rank(x.kind) - rank(y.kind));
  let hasPrimary = false;
  return sorted.map(o => {
    let suffix = "";
    if (o.kind === "allow_once" && !hasPrimary) {
      suffix = " primary";
      hasPrimary = true;
    } else if (o.kind?.startsWith("reject")) {
      suffix = " danger";
    }
    return { ...o, buttonClass: `btn${suffix}` };
  });
}

export interface WorkspaceReport {
  isolated?: boolean;
  cwd?: string;
  source_cwd?: string;
  modified?: string[];
  diff_stat?: string;
}

export function summarizeWorkspaceChanges(ws?: WorkspaceReport | null): { label: string; detail: string } | null {
  const modified = Array.isArray(ws?.modified)
    ? ws.modified.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
    : [];
  if (!modified.length) return null;
  const count = modified.length;
  const label = `${count} changed ${count === 1 ? "file" : "files"} in isolated worktree`;
  const diffStat = typeof ws?.diff_stat === "string" ? ws.diff_stat.trim() : "";
  if (!diffStat) return { label, detail: modified.join("\n") };
  const unlisted = modified.filter(f => !diffStat.includes(f));
  const detail = unlisted.length ? `${diffStat}\n\nAdded / untracked:\n${unlisted.join("\n")}` : diffStat;
  return { label, detail };
}

export function isApplePlatform(nav?: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } }): boolean {
  const src = nav?.userAgentData?.platform ?? nav?.platform ?? nav?.userAgent ?? "";
  return /Mac|iPhone|iPad|iPod/i.test(src);
}

export function formatShortcutLabel(text: string, apple: boolean): string {
  if (apple || !text.includes("⌘")) return text;
  return text === "⌘" ? "Ctrl" : text.replace(/⌘/g, "Ctrl+");
}

export function isPointerOutsideRect(
  pt: { clientX: number; clientY: number },
  rect: { left: number; right: number; top: number; bottom: number },
): boolean {
  return pt.clientX < rect.left || pt.clientX > rect.right || pt.clientY < rect.top || pt.clientY > rect.bottom;
}

export function stripPrompt(text: string) {
  const cut = text.search(/\n\n(Your Agent Room assignment is |work:[0-9a-f-]{36} \()/);
  return cut > 0 ? [text.slice(0, cut), text.slice(cut)] as const : [text, ""] as const;
}

export function fuzzy(text: string, q: string) {
  if (!q) return 1;
  const t = text.toLowerCase();
  if (t.includes(q)) return 2 + (t.startsWith(q) ? 1 : 0);
  let i = 0;
  for (const ch of t) if (ch === q[i]) i++;
  return i === q.length ? 1 : 0;
}

function readJsonList(key: string): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// --- Browser UI runtime -------------------------------------------------------------------

function bootBrowser() {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, any> = {}, ...kids: (Node | string | null | undefined | false)[]) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "style") e.style.cssText = v;
      else if (k.startsWith("on")) (e as any)[k] = v;
      else if (k in e && typeof v !== "string") (e as any)[k] = v;
      else e.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
    return e;
  }
  function svgUse(id: string, size = 11) {
    const ns = "http://www.w3.org/2000/svg";
    const s = document.createElementNS(ns, "svg");
    s.setAttribute("width", String(size));
    s.setAttribute("height", String(size));
    s.setAttribute("aria-hidden", "true");
    const u = document.createElementNS(ns, "use");
    u.setAttribute("href", `#${id}`);
    s.append(u);
    return s;
  }

  const startup = parseStartupUrl(location.href, readJsonList("ar:dirs"), localStorage.getItem("ar:work"));
  if (startup.hashToken) sessionStorage.setItem("room", startup.hashToken);
  if (startup.cwd) localStorage.setItem("ar:dirs", JSON.stringify(startup.dirs));
  if (startup.changed) history.replaceState(null, "", startup.cleanRelativeUrl);

  const metaToken = document.querySelector('meta[name="room-token"]')?.getAttribute("content");
  if (metaToken) sessionStorage.setItem("room", metaToken);
  const token = sessionStorage.getItem("room");

  const apple = isApplePlatform(navigator as Navigator & { userAgentData?: { platform?: string } });
  if (!apple) {
    for (const kbd of document.querySelectorAll("kbd")) {
      if (kbd.textContent) kbd.textContent = formatShortcutLabel(kbd.textContent, false);
    }
  }

  function glyph(state: State) {
    const [char, pulse, label] = glyphs[state] ?? ["·", false, state];
    return h("span", { class: `glyph${pulse ? " pulse" : ""}`, style: `--c: var(--${state})`, title: label, "aria-label": label }, char);
  }

  async function copyText(text: string, button?: HTMLElement | null) {
    try {
      await navigator.clipboard.writeText(text);
      if (button) {
        button.setAttribute("data-copied", "");
        setTimeout(() => button.removeAttribute("data-copied"), 1600);
      }
    } catch (error) {
      toast(error);
    }
  }

  // --- API --------------------------------------------------------------------------------

  async function api<T = any>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { Authorization: "Bearer " + token };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const r = await fetch(path, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
    if (!r.ok) throw Error((await r.json()).error);
    return r.json();
  }
  type Message = { event: string; data: any; id?: string; time?: string };
  async function sse(path: string, signal: AbortSignal, on: (m: Message) => void, lastId?: string) {
    const headers: Record<string, string> = { Authorization: "Bearer " + token };
    if (lastId) headers["Last-Event-ID"] = lastId;
    const r = await fetch(path, { headers, signal });
    if (!r.ok) throw Error((await r.json()).error);
    const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const m: Record<string, string> = {};
        let data = "";
        for (const line of block.split("\n")) {
          const colon = line.indexOf(":");
          if (colon <= 0) continue;
          const field = line.slice(0, colon), v = line.slice(colon + 1).replace(/^ /, "");
          if (field === "data") data += v; else m[field] = v;
        }
        on({ event: m.event ?? "message", id: m.id, time: m.time, data: data ? JSON.parse(data) : undefined });
      }
    }
  }
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  function toast(error: unknown) {
    const t = $("toast");
    t.textContent = error instanceof Error ? error.message : String(error);
    if (t.matches(":popover-open")) t.hidePopover();
    t.showPopover();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.hidePopover(), 7000);
  }
  async function run(button: HTMLButtonElement | null, fn: () => Promise<unknown>) {
    if (button) button.disabled = true;
    try { await fn(); } catch (e) { toast(e); } finally { if (button) button.disabled = false; }
  }

  // --- Board model ------------------------------------------------------------------------

  let attempts: Row[] = [];
  let pending: Pending[] = [];
  let sharedMcps: string[] = [];
  let archivedSet = new Set<string>(readJsonList("ar:archived"));
  let works = new Map<string, Work>();
  let roots: Work[] = [];
  let targets: string[] = [];
  let attemptWork = new Map<string, string>();
  const collapsed = new Set<string>(readJsonList("ar:collapsed"));
  let filter = "all", query = "";
  let initialCwd: string | undefined = startup.cwd;
  let selectedWork: string | undefined = startup.work;
  let selectedAttempt: string | undefined = startup.attempt;

  function build() {
    const built = buildWorkTree(attempts, pending, archivedSet);
    works = built.works;
    roots = built.roots;
    attemptWork = built.attemptWork;
  }
  function visible() {
    return visibleWorks(roots, filter, query, collapsed);
  }
  function syncHistory(mode: "push" | "replace") {
    const nextUrl = selectionUrl(location.href, selectedWork, selectedAttempt);
    const curUrl = `${location.pathname}${location.search}${location.hash}`;
    if (nextUrl === curUrl) return;
    if (mode === "push") history.pushState({ work: selectedWork, attempt: selectedAttempt }, "", nextUrl);
    else history.replaceState({ work: selectedWork, attempt: selectedAttempt }, "", nextUrl);
  }
  function setFilterButton(nextFilter: string) {
    filter = nextFilter;
    for (const x of $("filters").querySelectorAll<HTMLButtonElement>("button")) {
      x.setAttribute("aria-pressed", String(x.dataset.filter === filter));
    }
  }

  // --- Work tree --------------------------------------------------------------------------

  const rowCache = new Map<string, { sig: string; el: HTMLElement }>();
  function renderTree() {
    const archivedBtn = $<HTMLButtonElement>("f-archived");
    archivedBtn.hidden = archivedSet.size === 0;
    if (filter === "archived" && archivedSet.size === 0) setFilterButton("all");
    $("c-archived").textContent = String(roots.filter(r => r.archived).length || archivedSet.size || "");

    const list = visible();
    const rows = list.map(([w, depth]) => {
      const asks = pending.filter(p => p.work === w.id).length;
      const sig = JSON.stringify([
        w.latest, w.rolled, depth, w.id === selectedWork, collapsed.has(w.id),
        w.children.length, w.attempts.length, asks, rel(w.latest.updated), w.archived, w.orphanedParent,
      ]);
      const cached = rowCache.get(w.id);
      if (cached?.sig === sig) return cached.el;
      const a = w.latest;
      const kids = w.children.length;
      const el = h("div", { class: "row", role: "treeitem", "aria-selected": String(w.id === selectedWork), style: `--depth:${depth}`,
        "aria-expanded": kids ? String(!collapsed.has(w.id)) : undefined, onclick: () => select(w.id) },
        kids ? h("button", { type: "button", class: "twist", title: collapsed.has(w.id) ? "Expand" : "Collapse",
          onclick: (e: Event) => { e.stopPropagation(); toggle(w.id); } }, collapsed.has(w.id) ? "▶" : "▼") : null,
        glyph(a.state),
        h("span", { class: "goal", title: a.goal }, a.goal),
        h("time", { datetime: a.updated ?? "" }, rel(a.updated)),
        h("span", { class: "meta" },
          h("span", { class: "tag" }, a.target),
          w.attempts.length > 1 ? h("span", { class: "tag", title: `${w.attempts.length} attempts (handoffs)` }, `×${w.attempts.length}`) : null,
          kids ? h("span", { class: "tag", title: `${kids} delegated` }, `↳${kids}`) : null,
          w.rolled !== a.state && collapsed.has(w.id) ? h("span", { class: "rollup", style: `color: var(--${w.rolled})`, title: `A delegated task is ${glyphs[w.rolled][2].toLowerCase()}` }, glyphs[w.rolled][0]) : null,
          asks ? h("span", { class: "tag warn" }, `▲ ${asks}`) : null,
          w.archived ? h("span", { class: "tag" }, "archived") : null,
          w.orphanedParent ? h("span", { class: "dir" }, "↳ archived parent") : h("span", { class: "dir", title: projectPath(a) }, projectName(a)),
        ));
      for (let d = 1; d <= depth; d++) el.prepend(h("span", { class: "guide", style: `left:${d * 16 - 2}px` }));
      rowCache.set(w.id, { sig, el });
      return el;
    });
    const tree = $("tree");
    if (rows.length) tree.replaceChildren(...rows);
    else tree.replaceChildren(h("div", { class: "empty-tree" }, attempts.length
      ? "Nothing matches this filter."
      : h("span", {}, "No work yet.", h("br"), "Press ", h("kbd", {}, "N"), " to dispatch your first task.")));
    const count = (f: (w: Work) => boolean) => Array.from(works.values()).filter(f).length;
    $("c-active").textContent = String(count(w => !w.archived && active(w.latest.state)) || "");
    $("c-input").textContent = String(new Set(pending.map(p => p.work)).size || "");
  }
  function toggle(id: string, open?: boolean) {
    if (open ?? collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
    localStorage.setItem("ar:collapsed", JSON.stringify([...collapsed]));
    renderTree();
  }

  async function toggleArchive(workId: string, button?: HTMLButtonElement | null, cleanupWorktree = false) {
    const w = works.get(workId);
    if (!w) return;
    const nextArchived = !w.archived;
    await run(button ?? null, async () => {
      try {
        await api("/api/archive", {
          work: workId,
          archived: nextArchived,
          ...(cleanupWorktree && nextArchived ? { cleanup_worktree: true } : {}),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!msg.includes("Unknown operation archive")) throw error;
      }
      if (nextArchived) archivedSet.add(workId);
      else archivedSet.delete(workId);
      localStorage.setItem("ar:archived", JSON.stringify([...archivedSet]));
      build();
      if (nextArchived && selectedWork === workId && filter !== "archived" && !query) {
        const nextRoot = roots.find(r => !r.archived);
        if (nextRoot) select(nextRoot.id);
        else render();
      } else {
        render();
      }
    });
  }

  // --- Top bar and inspector --------------------------------------------------------------

  function renderSummary() {
    const n = (states: State[]) => attempts.filter(a => states.includes(a.state)).length;
    const item = (state: State, count: number, label: string) => h("span", {}, glyph(state), h("b", {}, String(count)), label);
    $("summary").replaceChildren(
      item("running", n(["running", "queued"]), "running"),
      item("waiting_on_child", n(["waiting_on_child"]), "waiting"),
      item("submitted", n(["submitted"]), "done"),
    );
    const attention = $<HTMLButtonElement>("attention");
    attention.hidden = !pending.length;
    attention.textContent = `▲ ${pending.length} need${pending.length === 1 ? "s" : ""} input`;
    document.title = pending.length ? `(${pending.length}) Agent Room` : "Agent Room";
  }

  const inboxCards = new Map<string, HTMLElement>();
  function askText(p: { question: string; details: any }) {
    const tool = p.details?.tool;
    return tool?.tool_name ? `${tool.tool_name}\n${JSON.stringify(tool.input, null, 2)}` : p.question;
  }
  function renderInbox() {
    $("inbox-section").hidden = !pending.length;
    $("inbox-count").textContent = String(pending.length);
    for (const [id, el] of inboxCards) if (!pending.some(p => p.id === id)) { el.remove(); inboxCards.delete(id); }
    for (const p of pending) {
      let el = inboxCards.get(p.id);
      if (!el) {
        const source = attempts.find(a => a.id === p.attempt);
        const parent = source?.parent ? attempts.find(a => a.id === source.parent) : undefined;
        el = h("div", { class: "ask" },
          h("div", { class: "k" }, h("b", {}, p.kind === "permission" ? "Permission" : p.kind === "question" ? "Question" : "Form"),
            h("span", {}, source?.target ?? ""),
            h("button", { type: "button", class: "linkish", onclick: () => select(p.work, p.attempt) }, "Open →")),
          parent ? h("div", { class: "k", title: parent.goal }, `↳ delegated by ${parent.target}: ${parent.goal.slice(0, 50)}`) : null,
          h("div", { class: `q${p.kind === "permission" ? " cmd" : ""}` }, p.kind === "permission" ? askText(p) : p.question),
          answerControls(p));
        inboxCards.set(p.id, el);
        $("inbox").append(el);
      }
      el.classList.toggle("here", p.attempt === selectedAttempt);
      (el.querySelector(".k .linkish") as HTMLElement).hidden = p.attempt === selectedAttempt;
    }
  }

  function renderInspector() {
    const w = selectedWork ? works.get(selectedWork) : undefined;
    const a = w?.attempts.find(x => x.id === selectedAttempt) ?? w?.latest;
    $("insp-empty").hidden = !!a || !!pending.length;
    $("details-section").hidden = !a;
    $("kids-section").hidden = !w?.children.length;
    if (!w || !a) return;
    const copy = (text: string, label: string) => {
      const b = h("button", { type: "button", class: "copy", title: label, "aria-label": label, onclick: () => void copyText(text, b) }, svgUse("copy-icon", 11));
      return b;
    };
    const lineage = resolveParentLineage(w, a, attempts, works, attemptWork);
    const mcps = a.mcps ?? [];
    const rows: [string, Node | string, boolean?][] = [
      ["Attempt", h("span", {}, a.id.slice(8, 16), copy(a.id, "Copy attempt ID")), true],
      ["Work", h("span", {}, w.id.slice(5, 13), copy(w.id, "Copy work ID")), true],
      ["Room", h("span", {}, a.room.replace(/^room:/, "").slice(0, 8), copy(a.room, "Copy room ID")), true],
      ...(lineage ? [["Delegated by", h("button", {
        type: "button", class: "linkish", style: "margin-top:0;text-align:left",
        title: lineage.parentAttempt.goal,
        onclick: () => select(lineage.parentWork.id, lineage.parentAttempt.id),
      }, `↑ ${lineage.parentAttempt.target}: ${lineage.parentAttempt.goal.slice(0, 56)}`)] as [string, Node]] : []),
      ["Agent", a.target], ["Model", a.model ?? "harness default"], ["Effort", a.effort ?? "default"],
      ["Permissions", permissionLabel[a.permissions] ?? a.permissions],
      ["Shared MCPs", mcps.length ? mcps.join(", ") : "none", mcps.length > 0],
      ...(a.source_cwd
        ? [
            ["Source directory", h("span", { title: a.source_cwd }, a.source_cwd), true] as [string, Node, boolean],
            ["Worktree", h("span", { title: a.cwd }, a.cwd, copy(a.cwd, "Copy worktree path")), true] as [string, Node, boolean],
          ]
        : [["Directory", h("span", { title: a.cwd }, a.cwd), true] as [string, Node, boolean]]),
      ["Started", a.started ? new Date(a.started).toLocaleString() : "—"],
      ["Last activity", !a.updated ? "—" : rel(a.updated) === "now" ? "just now" : `${rel(a.updated)} ago`],
      ["Session", a.has_session ? (a.resumable ? "saved · resumable" : "saved") : "not started"],
    ];
    $("details").replaceChildren(...rows.flatMap(([k, v, mono]) => [h("dt", {}, k), h("dd", { class: mono ? "mono" : "" }, v)]));
    $("kids-count").textContent = String(w.children.length);
    $("kids").replaceChildren(...w.children.map(c => h("button", { type: "button", class: "kid", onclick: () => select(c.id) },
      glyph(c.rolled), h("span", { title: c.latest.goal }, c.latest.goal), h("span", { class: "tag" }, c.latest.target))));
  }

  // --- Selected task: header, tabs and dock -----------------------------------------------

  function current() {
    const w = selectedWork ? works.get(selectedWork) : undefined;
    return { w, a: w?.attempts.find(x => x.id === selectedAttempt) ?? w?.latest };
  }
  function renderTask() {
    const { w, a } = current();
    $("task").hidden = !a;
    $("welcome").hidden = !!a;
    $("feed").hidden = !a;
    $("dock").hidden = !a;
    if (!w || !a) return;

    const lineageEl = $("task-lineage");
    const lineage = resolveParentLineage(w, a, attempts, works, attemptWork);
    if (lineage) {
      lineageEl.hidden = false;
      lineageEl.replaceChildren(h("button", {
        type: "button", class: "crumb", title: lineage.parentAttempt.goal,
        onclick: () => select(lineage.parentWork.id, lineage.parentAttempt.id),
      }, `↑ Delegated by ${lineage.parentAttempt.target}: ${lineage.parentAttempt.goal}`));
    } else {
      lineageEl.hidden = true;
      lineageEl.replaceChildren();
    }

    $("task-goal").textContent = a.goal;
    $("task-goal").title = a.goal;
    const [, , label] = glyphs[a.state];
    const mcps = a.mcps ?? [];
    $("chips").replaceChildren(
      h("span", { class: "chip state", style: `--c: var(--${a.state})` }, h("span", { class: "dot" }), label),
      h("span", { class: "chip" }, h("b", {}, a.target), a.model ? ` · ${a.model}` : ""),
      ...(a.effort ? [h("span", { class: "chip" }, `effort ${a.effort}`)] : []),
      h("span", { class: "chip" }, permissionLabel[a.permissions] ?? a.permissions),
      ...mcps.map(m => h("span", { class: "chip mcp", title: `Shared MCP server: ${m}` }, `mcp: ${m}`)),
      h("span", { class: "chip path", title: projectPath(a) }, shortenHome(projectPath(a))),
      ...(a.source_cwd ? [h("span", { class: "chip worktree", title: a.cwd }, "isolated worktree")] : []),
      ...(w.archived ? [h("span", { class: "chip" }, "Archived")] : []),
    );
    const retryable = ["failed", "cancelled", "unknown"].includes(a.state);
    const archivable = finished(a.state) || a.state === "idle" || w.archived;
    const controls: HTMLElement[] = [
      h("button", { type: "button", class: "btn", title: "Hand off to another agent (⇧H)", onclick: () => openDispatch({ work: w.id }) }, "Hand off"),
      h("button", { type: "button", class: "btn", title: retryable ? "Retry with prefilled settings (⇧R)" : "Duplicate as new work (⇧R)",
        onclick: () => openDispatch(retryable ? { work: w.id, from: a } : { from: a }) }, retryable ? "Retry" : "Duplicate"),
    ];
    if (archivable) {
      controls.push(h("button", {
        type: "button", class: "btn", title: `${w.archived ? "Unarchive" : "Archive"} work (⇧E)`,
        onclick: (e: Event) => void toggleArchive(w.id, e.currentTarget as HTMLButtonElement),
      }, w.archived ? "Unarchive" : "Archive"));
    }
    if (!finished(a.state)) controls.push(h("button", { type: "button", class: "btn danger", title: "Cancel (⇧X)", onclick: (e: Event) => cancel(e.currentTarget as HTMLButtonElement) }, "Cancel"));
    $("controls").replaceChildren(...controls);
    $("tabs").replaceChildren(...(w.attempts.length > 1 ? w.attempts.map((x, i) =>
      h("button", { type: "button", role: "tab", "aria-selected": String(x.id === a.id), onclick: () => select(w.id, x.id) }, glyph(x.state), `#${i + 1} ${x.target}`)) : []));
    renderDock(a);
  }

  let dockMode = "";
  let loadedDockChoice = "";
  async function loadDockChoices(target: string, model = "") {
    const targetEl = document.getElementById("dock-target") as HTMLSelectElement | null;
    const modelEl = document.getElementById("dock-model") as HTMLInputElement | null;
    const effortEl = document.getElementById("dock-effort") as HTMLInputElement | null;
    if (!targetEl || !modelEl || !effortEl) return;
    const key = JSON.stringify([target, model]);
    loadedDockChoice = key;
    try {
      const info = await fetchChoices(target, model);
      if (targetEl.value !== target || modelEl.value.trim() !== model) return;
      const models: string[] = info.available?.model?.values ?? [];
      const efforts: string[] = info.available?.effort?.values ?? [];
      if (!model) {
        targetModels.set(target, models);
        $("dock-models").replaceChildren(...models.map(v => h("option", { value: v })));
        modelEl.placeholder = info.available?.model?.default ?? "model";
      }
      $("dock-efforts").replaceChildren(...efforts.map(v => h("option", { value: v })));
      effortEl.placeholder = info.available?.effort?.default ?? "effort";
    } catch {
      loadedDockChoice = "";
    }
  }
  function syncDockModelChoices() {
    const targetEl = document.getElementById("dock-target") as HTMLSelectElement | null;
    const modelEl = document.getElementById("dock-model") as HTMLInputElement | null;
    if (!targetEl || !modelEl) return;
    const target = targetEl.value, val = modelEl.value.trim();
    if (!target) return;
    if ((val === "" || targetModels.get(target)?.includes(val)) && JSON.stringify([target, val]) !== loadedDockChoice) {
      void loadDockChoices(target, val);
    }
  }
  function renderDock(a: Row) {
    const mode = ["submitted"].includes(a.state) && a.resumable ? "reopen"
      : a.state === "unknown" && a.has_session ? "resume"
      : finished(a.state) ? "handoff" : a.state === "running" ? "queue" : "follow";
    const labels: Record<string, [string, string]> = {
      follow: ["Follow-up · starts the agent's next turn", `Message ${a.target}…`],
      queue: ["Follow-up · queued after the current turn", `Message ${a.target}…`],
      reopen: ["Follow-up · reopens the saved session", `Continue with ${a.target}…`],
      resume: ["Resume · reconnects the interrupted session", "Prompt to resume with…"],
      handoff: ["Hand off · starts a new attempt on this work", "What should the next agent do?"],
    };
    $("dock-mode").textContent = labels[mode][0];
    const input = $<HTMLTextAreaElement>("dock-input");
    input.placeholder = labels[mode][1];
    if (mode === dockMode) return;
    dockMode = mode;
    loadedDockChoice = "";
    const extra: HTMLElement[] = [];
    if (mode === "handoff") {
      const targetSelect = h("select", { id: "dock-target", "aria-label": "Agent", onchange: () => {
        ($<HTMLInputElement>("dock-model")).value = "";
        ($<HTMLInputElement>("dock-effort")).value = "";
        loadedDockChoice = "";
        void loadDockChoices(targetSelect.value);
      } }, ...targets.map(name => h("option", { value: name, selected: name === a.target }, name)));
      const modelInput = h("input", { id: "dock-model", list: "dock-models", "aria-label": "Model", placeholder: "model", autocomplete: "off",
        oninput: syncDockModelChoices, onchange: syncDockModelChoices });
      const effortInput = h("input", { id: "dock-effort", list: "dock-efforts", "aria-label": "Effort", placeholder: "effort", autocomplete: "off" });
      extra.push(targetSelect, modelInput, effortInput);
    }
    extra.push(h("button", { class: "btn primary", id: "dock-send" }, mode === "resume" ? "Resume" : mode === "handoff" ? "Hand off" : "Send"));
    $("dock-extra").replaceChildren(h("div", { class: "dock-controls" }, ...extra));
    if (mode === "handoff") {
      const initialTarget = (document.getElementById("dock-target") as HTMLSelectElement | null)?.value;
      if (initialTarget) void loadDockChoices(initialTarget);
    }
  }
  async function sendDock() {
    const { w, a } = current();
    const input = $<HTMLTextAreaElement>("dock-input");
    const text = input.value.trim();
    if (!w || !a || !text) return;
    await run($("dock-send") as HTMLButtonElement, async () => {
      let next = a.id;
      if (dockMode === "resume") await api("/api/resume", { attempt: a.id, text });
      else if (dockMode === "handoff") {
        const model = ($<HTMLInputElement>("dock-model").value.trim()) || undefined;
        const effort = ($<HTMLInputElement>("dock-effort").value.trim()) || undefined;
        const inheritedMcps = a.mcps ?? w.latest.mcps;
        next = (await api<Receipt>("/api/dispatch", {
          target: $<HTMLSelectElement>("dock-target").value, goal: text, work: w.id, model, effort,
          ...(inheritedMcps?.length ? { mcps: inheritedMcps } : {}), timeout_ms: 0,
        })).attempt;
      } else await api("/api/post", { to: a.id, text });
      input.value = "";
      autosize(input);
      await loadBoard();
      select(w.id, next);
    });
  }
  async function cancel(button?: HTMLButtonElement) {
    const { a } = current();
    if (!a || finished(a.state) || !confirm(`Cancel ${a.target}'s attempt?`)) return;
    await run(button ?? null, async () => { await api("/api/cancel", { attempt: a.id }); await loadBoard(); });
  }
  function autosize(t: HTMLTextAreaElement) {
    t.style.height = "auto";
    t.style.height = Math.min(t.scrollHeight, 200) + "px";
  }

  // --- Answers ----------------------------------------------------------------------------

  function answerControls(p: Pending): HTMLElement {
    const send = async (root: HTMLElement, answer: unknown) => {
      const controls = [...root.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("button, input, textarea, select")];
      controls.forEach(e => (e.disabled = true));
      try {
        await api("/api/answer", { interaction: p.id, answer });
        await loadBoard();
      } catch (error) {
        controls.forEach(e => (e.disabled = false));
        toast(error);
      }
    };
    if (p.kind === "permission") {
      const stack = h("div", { class: "actions answer-stack" });
      const row = h("div", { class: "actions" });
      const options = sortPermissionOptions((p.details?.options ?? []) as PermissionOption[]);
      const noteInput = h("input", {
        type: "text", class: "perm-note", "aria-label": "Optional note",
        placeholder: "Optional note if rejecting (steers agent)…",
      }) as HTMLInputElement;
      const submitOption = (o: PermissionOption) => {
        const note = noteInput.value.trim();
        void send(stack, { option: o.optionId, ...(note ? { note } : {}) });
      };
      for (const o of options) row.append(h("button", {
        type: "button",
        class: o.buttonClass,
        onclick: () => submitOption(o),
      }, o.name));
      noteInput.addEventListener("keydown", e => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        const rejectOpt = options.find(o => o.kind?.startsWith("reject") || o.optionId === "deny" || o.optionId === "no");
        if (noteInput.value.trim() && rejectOpt) submitOption(rejectOpt);
      });
      stack.append(row, noteInput);
      return stack;
    }
    if (p.kind === "question" && p.details?.choices?.length) {
      const stack = h("div", { class: "actions answer-stack" });
      const row = h("div", { class: "actions" });
      for (const c of p.details.choices) {
        row.append(h("button", { type: "button", class: "btn", onclick: () => void send(stack, { value: c }) }, c));
      }
      const customInput = h("input", {
        type: "text", "aria-label": "Custom answer", placeholder: "Other / custom answer…",
      }) as HTMLInputElement;
      const customForm = h("form", {
        class: "inline-answer",
        onsubmit: (e: Event) => {
          e.preventDefault();
          const val = customInput.value.trim();
          if (val) void send(stack, { value: val });
        },
      }, customInput, h("button", { type: "submit", class: "btn" }, "Send"));
      stack.append(row, customForm);
      return stack;
    }
    const box = h("div", { class: "actions" });
    const props: Record<string, any> = p.kind === "form" ? p.details?.schema?.properties ?? {} : {};
    const flat = p.kind === "form" && Object.keys(props).length > 0 && Object.values(props).every((s: any) => ["string", "number", "integer", "boolean"].includes(s.type));
    const form = h("form", { style: "width:100%" });
    if (p.kind === "question") form.append(h("label", { class: "field" }, h("textarea", { name: "value", rows: 2, required: true, placeholder: "Your answer" })));
    else if (flat) for (const [name, s] of Object.entries<any>(props)) {
      const control = s.enum ? h("select", { name }, ...s.enum.map((v: string) => h("option", { value: v }, v)))
        : s.type === "boolean" ? h("input", { type: "checkbox", name, style: "width:auto" })
        : h("input", { name, type: s.type === "string" ? "text" : "number", required: p.details.schema.required?.includes(name) });
      form.append(h("label", { class: "field" }, s.title ?? s.description ?? name, control));
    } else form.append(h("label", { class: "field" }, "Response (JSON)",
      h("textarea", { name: "json", rows: 4, required: true, class: "mono", placeholder: JSON.stringify(p.details?.schema ?? p.details).slice(0, 200) })));
    form.append(h("div", { class: "actions" }, h("button", { class: "btn primary" }, "Send answer")));
    form.onsubmit = (e: Event) => {
      e.preventDefault();
      const data = new FormData(form);
      if (p.kind === "question") return void send(box, { value: data.get("value") });
      if (!flat) {
        try { return void send(box, JSON.parse(String(data.get("json")))); } catch (error) { return toast(error); }
      }
      void send(box, Object.fromEntries(Object.entries<any>(props).map(([name, s]) => [name,
        s.type === "boolean" ? data.has(name) : ["number", "integer"].includes(s.type) ? (data.get(name) === "" ? undefined : Number(data.get(name))) : data.get(name)])));
    };
    box.append(form);
    return box;
  }

  // --- Live stream ------------------------------------------------------------------------

  function inline(text: string, into: HTMLElement) {
    for (const part of text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\s][^*\n]*\*|\[[^\]\n]+\]\([^)\s]+\))/)) {
      if (part.startsWith("`") && part.endsWith("`") && part.length > 1) into.append(h("code", {}, part.slice(1, -1)));
      else if (part.startsWith("**") && part.endsWith("**") && part.length > 3) into.append(inline(part.slice(2, -2), h("strong")));
      else if (part.startsWith("*") && part.endsWith("*") && part.length > 2) into.append(inline(part.slice(1, -1), h("em")));
      else if (/^\[.+\]\(.+\)$/.test(part)) {
        const [, label, href] = part.match(/^\[(.+)\]\((.+)\)$/)!;
        into.append(/^https?:/.test(href!) ? h("a", { href, target: "_blank", rel: "noreferrer" }, label) : h("span", { class: "ref", title: href }, label));
      } else if (part) into.append(part);
    }
    return into;
  }
  function markdown(src: string, into: HTMLElement) {
    into.replaceChildren();
    const lines = src.replace(/\r/g, "").split("\n");
    for (let i = 0; i < lines.length;) {
      const line = lines[i]!;
      if (line.trimStart().startsWith("```")) {
        const body: string[] = [];
        for (i++; i < lines.length && !lines[i]!.trimStart().startsWith("```"); i++) body.push(lines[i]!);
        i++;
        into.append(h("pre", {}, h("code", {}, body.join("\n"))));
      } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        into.append(h("hr"));
        i++;
      } else if (/^>\s?/.test(line)) {
        const quote = h("blockquote");
        for (let first = true; i < lines.length && /^>\s?/.test(lines[i]!); i++, first = false) {
          if (!first) quote.append(h("br"));
          inline(lines[i]!.replace(/^>\s?/, ""), quote);
        }
        into.append(quote);
      } else if (/^#{1,6}\s/.test(line)) {
        into.append(inline(line.replace(/^#+\s*/, ""), h(/^#{1,2}\s/.test(line) ? "h3" : "h4")));
        i++;
      } else if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
        const list = h(/^\s*\d/.test(line) ? "ol" : "ul");
        for (; i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i]!); i++)
          list.append(inline(lines[i]!.replace(/^\s*([-*+]|\d+[.)])\s+/, ""), h("li")));
        into.append(list);
      } else if (/^\s*\|.*\|\s*$/.test(line)) {
        const table = h("table");
        for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!); i++) {
          const cells = lines[i]!.trim().slice(1, -1).split("|").map(c => c.trim());
          if (cells.every(c => /^:?-+:?$/.test(c))) continue;
          table.append(h("tr", {}, ...cells.map(c => inline(c, h(table.rows.length ? "td" : "th")))));
        }
        into.append(h("div", { style: "overflow-x:auto" }, table));
      } else if (!line.trim()) i++;
      else {
        const p = h("p");
        for (let first = true; i < lines.length && lines[i]!.trim() && !/^(\s*([-*+]|\d+[.)])\s+|#{1,6}\s|\s*```|\s*\||>)/.test(lines[i]!); i++, first = false) {
          if (!first) p.append(h("br"));
          inline(lines[i]!, p);
        }
        into.append(p);
      }
    }
    return into;
  }

  type ToolEntry = { li: HTMLElement; st: HTMLElement; title: HTMLElement; detailCode?: HTMLElement; detailText: string };
  type Block = { kind: string; el: HTMLElement; buf: string; body?: HTMLElement; tools?: Map<string, ToolEntry>; count?: number };
  let streamAbort: AbortController | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let streamFor: string | undefined;
  let open: Block | undefined;
  let lastText = "", needWho = true, stick = true, flushQueued = false;
  let lastTurnEnded: { attemptId: string; actions: HTMLElement } | undefined;
  const cards = new Map<string, HTMLElement>();
  let files: { id: string; filename: string; size: number }[] = [];

  function openStream(id: string) {
    if (streamFor === id) return;
    streamAbort?.abort();
    clearTimeout(settle);
    streamFor = id;
    open = undefined;
    lastText = "";
    needWho = true;
    lastTurnEnded = undefined;
    cards.clear();
    files = [];
    renderFiles();
    $("plan").hidden = true;
    const feed = $("feed");
    feed.replaceChildren();
    feed.classList.add("replay");
    stick = true;
    $("live-pill").hidden = true;
    const controller = new AbortController();
    streamAbort = controller;
    let lastId: string | undefined;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const connect = () => sse(`/events/${encodeURIComponent(id)}`, controller.signal, m => {
      if (m.id) lastId = m.id;
      handle(m);
      clearTimeout(quiet);
      quiet = setTimeout(() => feed.classList.remove("replay"), 400);
    }, lastId).then(
      () => { if (!controller.signal.aborted) setTimeout(connect, 1500); },
      error => { if (!controller.signal.aborted) { toast(error); setTimeout(connect, 3000); } });
    connect();
  }
  function agent() {
    const { a } = current();
    return a ? `${a.target}${a.model ? ` · ${a.model}` : ""}` : "agent";
  }
  function add(el: HTMLElement) {
    $("feed").append(el);
    follow();
    return el;
  }
  function who(label: string, time?: string, color = "var(--accent)") {
    return h("div", { class: "who" }, h("span", { style: `color:${color}` }, "◆"), h("b", {}, label), time ? h("time", {}, clock(time)) : null);
  }
  function close() {
    clearTimeout(settle);
    if (!open) return;
    if (open.kind === "text") {
      lastText = open.buf.trim();
      markdown(open.buf, open.body!);
      open.body!.classList.remove("live");
    } else if (open.kind === "thought" && !open.buf.trim()) open.el.remove();
    else if (open.kind === "thought") {
      (open.el as HTMLDetailsElement).open = false;
      open.el.querySelector(".tail")!.textContent = `${open.buf.length.toLocaleString()} chars`;
      open.body!.textContent = open.buf;
    }
    open = undefined;
  }
  function flush() {
    flushQueued = false;
    clearTimeout(settle);
    if (open?.kind === "text") {
      const block = open;
      block.body!.textContent = block.buf;
      block.body!.classList.add("live");
      settle = setTimeout(() => {
        markdown(block.buf, block.body!);
        lastText = block.buf.trim();
        if (current().a?.state !== "running") block.body!.classList.remove("live");
      }, 200);
    }
    if (open?.kind === "thought") {
      open.el.querySelector(".tail")!.textContent = open.buf.slice(-140).replace(/\s+/g, " ");
      open.body!.textContent = open.buf;
    }
    follow();
  }
  function queueFlush() {
    if (flushQueued) return;
    flushQueued = true;
    requestAnimationFrame(flush);
  }
  function begin(kind: string) {
    if (open?.kind === kind) return open;
    close();
    if (needWho) { add(who(agent())); needWho = false; }
    if (kind === "text") {
      const body = h("div", { class: "prose live" });
      open = { kind, el: add(h("div", { class: "block" }, body)), body, buf: "" };
    } else if (kind === "thought") {
      const body = h("div", { class: "text" });
      const el = h("details", { class: "block thought", open: true },
        h("summary", {}, h("span", { class: "chev", "aria-hidden": "true" }, "▶"), h("span", {}, "Thinking"), h("span", { class: "tail" })), body);
      open = { kind, el: add(el), body, buf: "" };
    } else {
      const list = h("ul");
      const el = h("details", { class: "block tools" },
        h("summary", {}, h("span", { class: "chev", "aria-hidden": "true" }, "▶"), h("span", { class: "current" }), h("span", { class: "n" })), list);
      open = { kind, el: add(el), body: list, buf: "", tools: new Map(), count: 0 };
    }
    return open;
  }
  function toolRow(block: Block, data: { id?: string; name?: string; kind?: string; title?: string; status?: string; detail?: string }) {
    const key = data.id ?? `#${block.tools!.size}`;
    let entry = block.tools!.get(key);
    if (!entry) {
      const st = h("span", { class: "st" });
      const title = h("span", { class: "tool-title" });
      const li = h("li", {}, st, title);
      entry = { li, st, title, detailText: "" };
      block.tools!.set(key, entry);
      block.body!.append(li);
    }
    const incomingDetail = typeof data.detail === "string" ? data.detail.trim() : "";
    if (incomingDetail) {
      if (!entry.detailCode) {
        const detailCode = h("code");
        const detailsEl = h("details", { class: "tool-item" },
          h("summary", {}, entry.st, entry.title, h("span", { class: "chev", "aria-hidden": "true" }, "▶")),
          h("pre", { class: "tool-detail", tabindex: 0 }, detailCode));
        entry.li.classList.add("has-detail");
        entry.li.replaceChildren(detailsEl);
        entry.detailCode = detailCode;
      }
      if (!entry.detailText) entry.detailText = incomingDetail;
      else if (!entry.detailText.includes(incomingDetail)) entry.detailText = `${entry.detailText}\n\n${incomingDetail}`;
      entry.detailCode.textContent = entry.detailText;
    }
    const status = data.status ?? (data.id ? "pending" : "called");
    entry.st.className = `st ${status}`;
    entry.st.textContent = status === "completed" ? "✓" : status === "failed" ? "✕" : status === "called" ? "•" : "◌";
    const label = data.title ?? data.name;
    if (label) { entry.title.textContent = label; entry.title.title = label; }
    const all = [...block.tools!.values()];
    const done = all.filter(t => t.st.classList.contains("completed")).length;
    block.el.querySelector(".current")!.textContent = entry.title.textContent;
    const tracked = all.some(t => !t.st.classList.contains("called"));
    block.el.querySelector(".n")!.textContent = `${all.length} tool${all.length === 1 ? "" : "s"}${tracked ? ` · ${done} done` : ""}`;
  }
  function card(kind: string, state: State, title: string, time?: string, ...body: (Node | null)[]) {
    return h("div", { class: `block card ${kind}`, style: `--c: var(--${state})` },
      h("div", { class: "head" }, glyph(state), title, time ? h("time", {}, clock(time)) : null), ...body);
  }
  function clearLastTurnEnded() {
    if (lastTurnEnded) {
      lastTurnEnded.actions.remove();
      lastTurnEnded = undefined;
    }
  }
  function handle({ event, data, time }: Message) {
    switch (event) {
      case "prompt": {
        close();
        clearLastTurnEnded();
        const text = String(data);
        const system = text.startsWith("[Agent Room · ");
        const [shown, rest] = stripPrompt(text);
        const first = !$("feed").querySelector(".prompt");
        const body = h("div", { class: `body${system ? " system" : ""}` }, shown);
        const more = rest ? h("button", { type: "button", class: "linkish", onclick: () => { body.textContent = text; more!.remove(); } }, "Show full prompt") : null;
        add(h("div", { class: "block prompt" }, who(system ? "Agent Room" : first ? "Assignment" : "Follow-up", time, system ? "var(--waiting_on_child)" : "var(--ink-3)"), body, more));
        needWho = true;
        break;
      }
      case "text": begin("text").buf += data; queueFlush(); break;
      case "thought": begin("thought").buf += data; queueFlush(); break;
      case "tool": toolRow(begin("tools"), data); follow(); break;
      case "plan": renderPlan(data); break;
      case "state": if (data !== "running") $("feed").querySelectorAll(".prose.live").forEach(e => e.classList.remove("live")); break;
      case "needs_input": {
        close();
        const p = pending.find(x => x.id === data.interaction);
        const permission = data.kind === "permission";
        const el = card("ask", "needs_input", permission ? "Permission request" : "Question", time,
          h(permission ? "pre" : "div", { class: permission ? "cmd" : "prose" }, permission ? askText({ question: data.text, details: data }) : data.text),
          p ? answerControls(p) : h("div", { class: "resolved" }, "Answered"));
        cards.set(data.interaction, el);
        add(el);
        syncCards();
        needWho = true;
        break;
      }
      case "answered": {
        const el = cards.get(data.interaction);
        cards.delete(data.interaction);
        const note = data.answer?.note ? ` (${data.answer.note})` : "";
        const answer = (data.answer?.option ?? data.answer?.value ?? JSON.stringify(data.answer)) + note;
        el?.lastElementChild?.replaceWith(h("div", { class: "resolved" }, `Answered · ${answer}`));
        break;
      }
      case "submitted": {
        close();
        clearLastTurnEnded();
        const artifacts: typeof files = data.artifacts ?? [];
        files.push(...artifacts);
        renderFiles();
        const same = String(data.text).trim() === lastText;
        const wsSummary = summarizeWorkspaceChanges(data?.workspace);
        add(card("submitted", "submitted", "Submitted", time,
          same ? h("div", { class: "resolved" }, "The answer above was submitted.") : markdown(String(data.text), h("div", { class: "prose" })),
          wsSummary ? h("details", { class: "ws-changes" },
            h("summary", {}, h("span", { class: "chev", "aria-hidden": "true" }, "▶"), h("span", {}, wsSummary.label)),
            h("pre", { class: "ws-diff", tabindex: 0 }, h("code", {}, wsSummary.detail)),
          ) : null,
          h("div", { class: "actions" },
            h("button", { type: "button", class: "btn", onclick: (e: Event) => {
              const btn = e.currentTarget as HTMLElement;
              void copyText(String(data.text), btn).then(() => { btn.textContent = "Copied"; setTimeout(() => { btn.textContent = "Copy answer"; }, 1600); });
            } }, "Copy answer"),
            ...artifacts.map(f => h("button", { type: "button", class: "btn artifact", onclick: () => void openPreview(f) }, `◰ ${f.filename}`)))));
        needWho = true;
        break;
      }
      case "turn_ended": {
        close();
        clearLastTurnEnded();
        const raw = String(data?.text ?? "");
        const cleanRaw = !raw.startsWith("Turn ended:") ? raw.trim() : "";
        if (cleanRaw && cleanRaw !== lastText) add(h("div", { class: "block" }, markdown(raw, h("div", { class: "prose" }))));
        const replyText = cleanRaw || lastText;
        const targetAttemptId = streamFor ?? "";
        const actions = h("div", { class: "turn-actions", hidden: true },
          replyText ? h("button", {
            type: "button", class: "btn primary",
            onclick: (e: Event) => void run(e.currentTarget as HTMLButtonElement, async () => {
              await api("/api/submit", { attempt: targetAttemptId, text: replyText });
              await loadBoard();
            }),
          }, "Accept as submission") : null,
          h("button", {
            type: "button", class: "btn",
            onclick: (e: Event) => void run(e.currentTarget as HTMLButtonElement, async () => {
              await api("/api/post", { to: targetAttemptId, text: "Please call submit with your final answer and any relevant workspace files." });
              await loadBoard();
            }),
          }, "Ask to submit"),
        );
        add(h("div", { class: "block turn-ended" },
          h("div", { class: "divider" }, `Turn ended · ${String(data?.stopReason ?? "").replace(/_/g, " ")} · not submitted`),
          actions));
        lastTurnEnded = { attemptId: targetAttemptId, actions };
        syncCards();
        needWho = true;
        break;
      }
      case "failed": case "cancelled": case "unknown": {
        close();
        clearLastTurnEnded();
        const titles: Record<string, string> = { failed: "Failed", cancelled: "Cancelled", unknown: "Interrupted" };
        add(card(event, event as State, titles[event]!, time, h("pre", { class: "cmd" }, String(data?.text ?? ""))));
        needWho = true;
        break;
      }
    }
  }
  function syncCards() {
    for (const [id, el] of cards) {
      const p = pending.find(x => x.id === id);
      const slot = el.lastElementChild!;
      if (p && !slot.classList.contains("actions")) slot.replaceWith(answerControls(p));
      else if (!p && slot.classList.contains("actions")) slot.replaceWith(h("div", { class: "resolved" }, "Answered"));
    }
    if (lastTurnEnded) {
      const { w, a } = current();
      const recoverable = Boolean(w && a && a.id === lastTurnEnded.attemptId && w.latest.id === a.id && a.state === "idle");
      lastTurnEnded.actions.hidden = !recoverable;
    }
  }
  function renderPlan(entries: { content: string; status: string }[]) {
    const plan = $("plan") as HTMLDetailsElement;
    const done = entries.filter(e => e.status === "completed").length;
    const now = entries.find(e => e.status === "in_progress") ?? entries.find(e => e.status !== "completed");
    plan.hidden = !entries.length;
    const wasOpen = plan.open;
    plan.replaceChildren(
      h("summary", {}, h("span", { class: "chev", "aria-hidden": "true" }, "▶"), h("b", {}, `Plan ${done}/${entries.length}`),
        h("span", { class: "bar" }, h("i", { style: `width:${entries.length ? (done / entries.length) * 100 : 0}%` })),
        h("span", { style: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, now?.content ?? "Complete")),
      h("ol", {}, ...entries.map(e => h("li", { class: e.status }, e.content))));
    plan.open = wasOpen;
  }
  function renderFiles() {
    $("files-section").hidden = !files.length;
    $("files").replaceChildren(...files.map(f => h("button", { type: "button", class: "kid", onclick: () => void openPreview(f) },
      h("span", { "aria-hidden": "true" }, "◰"), h("span", { title: f.filename }, f.filename), h("span", { class: "muted" }, formatBytes(f.size)))));
  }
  function triggerBlobDownload(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const link = h("a", { href: url, download: filename });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function download(f: { id: string; filename: string }) {
    const r = await fetch("/artifacts/" + encodeURIComponent(f.id), { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) return toast("File unavailable");
    triggerBlobDownload(await r.blob(), f.filename);
  }

  // --- Artifact preview dialog ------------------------------------------------------------

  let previewAbort: AbortController | undefined;
  let previewObjectUrl: string | undefined;
  function cleanupPreview() {
    previewAbort?.abort();
    previewAbort = undefined;
    if (previewObjectUrl) {
      URL.revokeObjectURL(previewObjectUrl);
      previewObjectUrl = undefined;
    }
  }
  $("preview").addEventListener("close", cleanupPreview);

  async function openPreview(f: { id: string; filename: string; size?: number }) {
    cleanupPreview();
    const dialog = $<HTMLDialogElement>("preview");
    const titleEl = $("preview-title");
    const metaEl = $("preview-meta");
    const bodyEl = $("preview-body");
    const viewBtn = $<HTMLButtonElement>("preview-view");
    const copyBtn = $<HTMLButtonElement>("preview-copy");
    const dlBtn = $<HTMLButtonElement>("preview-download");

    titleEl.textContent = f.filename;
    titleEl.title = f.filename;
    metaEl.textContent = formatBytes(f.size);
    viewBtn.hidden = true;
    copyBtn.hidden = true;
    copyBtn.textContent = "Copy";
    let cachedBlob: Blob | undefined;
    dlBtn.onclick = () => cachedBlob ? triggerBlobDownload(cachedBlob, f.filename) : void download(f);

    const kind = classifyArtifact(f.filename);
    const maxInlineBytes = 512 * 1024;
    const maxTextBytes = 2 * 1024 * 1024;
    if ((kind === "unknown" && f.size && f.size > maxInlineBytes) || (kind !== "image" && f.size && f.size > maxTextBytes)) {
      bodyEl.replaceChildren(h("div", { class: "preview-binary" },
        h("div", {}, `${f.filename} (${formatBytes(f.size)}) is too large for inline preview.`),
        h("button", { type: "button", class: "btn primary", onclick: () => void download(f) }, "↓ Download file")));
      if (!dialog.open) dialog.showModal();
      return;
    }

    bodyEl.replaceChildren(h("div", { class: "muted" }, "Loading artifact…"));
    if (!dialog.open) dialog.showModal();

    const controller = new AbortController();
    previewAbort = controller;
    try {
      const r = await fetch("/artifacts/" + encodeURIComponent(f.id), {
        headers: { Authorization: "Bearer " + token },
        signal: controller.signal,
      });
      if (!r.ok) throw Error("File unavailable");
      const blob = await r.blob();
      if (controller.signal.aborted) return;
      cachedBlob = blob;
      metaEl.textContent = formatBytes(blob.size);

      if (kind === "image" || blob.type.startsWith("image/")) {
        previewObjectUrl = URL.createObjectURL(blob);
        bodyEl.replaceChildren(h("div", { class: "preview-img-wrap" }, h("img", { src: previewObjectUrl, alt: f.filename })));
        return;
      }

      if ((kind === "text" || kind === "markdown" || blob.size <= maxInlineBytes) && blob.size <= maxTextBytes) {
        const text = decodeUtf8Text(new Uint8Array(await blob.arrayBuffer()));
        if (controller.signal.aborted) return;
        if (text !== null) {
          copyBtn.hidden = false;
          copyBtn.onclick = () => {
            void copyText(text, copyBtn).then(() => {
              copyBtn.textContent = "Copied";
              setTimeout(() => { copyBtn.textContent = "Copy"; }, 1600);
            });
          };
          const renderRaw = () => h("pre", { class: "preview-code", role: "region", "aria-labelledby": "preview-title", tabindex: 0 }, h("code", {}, text));
          if (kind === "markdown") {
            let rawMode = false;
            viewBtn.hidden = false;
            const syncMdView = () => {
              viewBtn.textContent = rawMode ? "Rendered" : "Raw";
              bodyEl.replaceChildren(rawMode ? renderRaw() : markdown(text, h("div", { class: "prose" })));
            };
            viewBtn.onclick = () => { rawMode = !rawMode; syncMdView(); };
            syncMdView();
          } else {
            bodyEl.replaceChildren(renderRaw());
          }
          return;
        }
      }

      bodyEl.replaceChildren(h("div", { class: "preview-binary" },
        h("div", {}, `Binary file · ${formatBytes(blob.size)}`),
        h("button", { type: "button", class: "btn primary", onclick: () => triggerBlobDownload(blob, f.filename) }, "↓ Download file")));
    } catch (error) {
      if (controller.signal.aborted) return;
      bodyEl.replaceChildren(h("div", { class: "preview-binary" },
        h("div", {}, error instanceof Error ? error.message : String(error))));
    }
  }

  function follow() {
    const s = $("stream");
    if (stick) s.scrollTop = s.scrollHeight;
    else $("live-pill").hidden = false;
  }
  $("stream").addEventListener("scroll", () => {
    const s = $("stream");
    stick = s.scrollHeight - s.scrollTop - s.clientHeight < 48;
    if (stick) $("live-pill").hidden = true;
  });
  $("live-pill").onclick = () => { stick = true; follow(); $("live-pill").hidden = true; };

  // --- Loading and selection --------------------------------------------------------------

  let loading: Promise<void> | undefined, again = false;
  function loadBoard(): Promise<void> {
    again = true;
    return loading ??= (async () => {
      while (again) {
        again = false;
        const path = initialCwd ? `/board?cwd=${encodeURIComponent(initialCwd)}` : "/board";
        const board = await api<BoardPayload>(path);
        initialCwd = undefined;
        attempts = board.attempts;
        pending = board.pending;
        if (board.sharedMcps) sharedMcps = board.sharedMcps;
        if (Array.isArray(board.archived)) {
          archivedSet = new Set(board.archived);
          localStorage.setItem("ar:archived", JSON.stringify(board.archived));
        }
        build();
        if (!selectedWork || !works.has(selectedWork)) {
          selectedWork = (roots.find(r => !r.archived) ?? roots[0])?.id;
        }
        const w = selectedWork ? works.get(selectedWork) : undefined;
        if (w && !w.attempts.some(a => a.id === selectedAttempt)) selectedAttempt = w.latest.id;
        syncHistory("replace");
        render();
        syncCards();
      }
    })().finally(() => (loading = undefined));
  }
  function render() {
    renderTree();
    renderSummary();
    renderTask();
    renderInbox();
    renderInspector();
    if (selectedAttempt) openStream(selectedAttempt);
  }
  function select(work: string, attempt?: string, opts: { history?: "push" | "replace" | "none"; persist?: boolean } = {}) {
    const w = works.get(work);
    if (!w) return;
    for (let p = w.parent ? works.get(attemptWork.get(w.parent) ?? "") : undefined; p; p = p.parent ? works.get(attemptWork.get(p.parent) ?? "") : undefined) {
      collapsed.delete(p.id);
    }
    const resolvedAttempt = (attempt && w.attempts.some(x => x.id === attempt)) ? attempt : w.latest.id;
    const changed = selectedWork !== work || selectedAttempt !== resolvedAttempt;
    selectedWork = work;
    selectedAttempt = resolvedAttempt;
    if (opts.persist ?? true) localStorage.setItem("ar:work", work);
    const historyMode = opts.history ?? "push";
    if (historyMode === "push") syncHistory(changed ? "push" : "replace");
    else if (historyMode === "replace") syncHistory("replace");
    $("app").classList.add("reading");
    render();
    document.querySelector(".row[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }
  window.addEventListener("popstate", () => {
    const params = new URL(location.href).searchParams;
    const wId = params.get("work") || undefined;
    const aId = params.get("attempt") || undefined;
    if (wId && works.has(wId)) select(wId, aId, { history: "none", persist: false });
  });

  function nextPending() {
    if (!pending.length) return;
    const i = pending.findIndex(p => p.attempt === selectedAttempt);
    const p = pending[(i + 1) % pending.length]!;
    select(p.work, p.attempt);
    const app = $("app");
    app.classList.remove("no-insp");
    app.classList.add("show-insp");
    const feedCard = cards.get(p.id);
    const inboxCard = inboxCards.get(p.id);
    feedCard?.scrollIntoView({ block: "center" });
    inboxCard?.scrollIntoView({ block: "nearest" });
    const focusContainer = feedCard ?? inboxCard;
    const firstControl = focusContainer?.querySelector<HTMLElement>(".actions button, .actions input, .actions textarea, .actions select");
    firstControl?.focus();
  }
  function move(step: number) {
    const list = visible();
    const i = list.findIndex(([w]) => w.id === selectedWork);
    const next = list[Math.max(0, Math.min(list.length - 1, i + step))];
    if (next) select(next[0].id);
  }
  function attemptStep(step: number) {
    const { w, a } = current();
    if (!w || !a) return;
    const next = w.attempts[w.attempts.indexOf(a) + step];
    if (next) select(w.id, next.id);
  }

  // --- Dispatch dialog --------------------------------------------------------------------

  const describe = new Map<string, Promise<any>>();
  const targetModels = new Map<string, string[]>();
  const cwdMcpCache = new Map<string, string[]>();
  let loadedChoice = "";
  let choiceNote = "Model and effort values load from the agent.";
  let cwdMcpTimer: ReturnType<typeof setTimeout> | undefined;
  let dialogPrefilledMcps: string[] = [];

  function syncDispatchNote(form: HTMLFormElement) {
    const target = (form.elements.namedItem("target") as HTMLSelectElement | null)?.value ?? "";
    const perms = (form.querySelector("input[name=permissions]:checked") as HTMLInputElement | null)?.value ?? "ask";
    const w = form.work.value ? works.get(form.work.value) : undefined;
    const isolated = w ? Boolean(w.latest.source_cwd) : Boolean((form.elements.namedItem("worktree") as HTMLInputElement | null)?.checked);
    const warn = readOnlyWarning(target, perms, isolated);
    const note = $("dispatch-note");
    note.textContent = warn ?? choiceNote;
    note.classList.toggle("warn", Boolean(warn) && !isolated);
    note.classList.toggle("ok", Boolean(warn) && isolated);
  }

  function currentCheckedMcps(form: HTMLFormElement): string[] {
    return [...form.querySelectorAll<HTMLInputElement>('input[name="mcps"]:checked')].map(i => i.value);
  }

  function renderMcpPills(available: string[], selected: Iterable<string>) {
    const selectedSet = new Set(selected);
    const allServers = [...new Set([...available, ...selectedSet])];
    const field = $("mcp-field");
    field.hidden = allServers.length === 0;
    $("dispatch-mcps").replaceChildren(...allServers.map(server =>
      h("label", { class: "mcp-pill" },
        h("input", { type: "checkbox", name: "mcps", value: server, checked: selectedSet.has(server) }),
        h("span", {}, server))));
  }

  function scheduleCwdMcpDiscovery(dir: string) {
    clearTimeout(cwdMcpTimer);
    const trimmed = dir.trim();
    if (!trimmed.startsWith("/")) return;
    const cached = cwdMcpCache.get(trimmed);
    if (cached) {
      const form = $<HTMLFormElement>("dispatch-form");
      renderMcpPills([...new Set([...sharedMcps, ...cached, ...dialogPrefilledMcps])], currentCheckedMcps(form));
      return;
    }
    cwdMcpTimer = setTimeout(async () => {
      try {
        const res = await api<BoardPayload>(`/board?cwd=${encodeURIComponent(trimmed)}`);
        const discovered = res.sharedMcps ?? [];
        cwdMcpCache.set(trimmed, discovered);
        const dialog = $<HTMLDialogElement>("dispatch");
        const form = $<HTMLFormElement>("dispatch-form");
        const w = form.work.value ? works.get(form.work.value) : undefined;
        const activeDir = (form.cwd as HTMLInputElement).value.trim() || (w ? projectPath(w.latest) : "");
        if (!dialog.open || activeDir !== trimmed) return;
        renderMcpPills([...new Set([...sharedMcps, ...discovered, ...dialogPrefilledMcps])], currentCheckedMcps(form));
      } catch {}
    }, 220);
  }

  function fetchChoices(target: string, model = "") {
    const key = JSON.stringify([target, model]);
    let req = describe.get(key);
    if (!req) {
      req = api("/api/targets", model ? { target, model } : { target, full: true }).catch(error => {
        describe.delete(key);
        throw error;
      });
      describe.set(key, req);
    }
    return req;
  }
  async function loadChoices(target: string, model = "") {
    const form = $<HTMLFormElement>("dispatch-form");
    const targetSelect = form.elements.namedItem("target") as HTMLSelectElement;
    const modelInput = form.elements.namedItem("model") as HTMLInputElement;
    const effortInput = form.elements.namedItem("effort") as HTMLInputElement;
    const key = JSON.stringify([target, model]);
    loadedChoice = key;
    choiceNote = model ? `Loading effort options for ${model}…` : `Loading ${target}'s models…`;
    syncDispatchNote(form);
    try {
      const info = await fetchChoices(target, model);
      if (targetSelect.value !== target || modelInput.value.trim() !== model) return;
      const models: string[] = info.available?.model?.values ?? [];
      const efforts: string[] = info.available?.effort?.values ?? [];
      if (!model) {
        targetModels.set(target, models);
        $("models").replaceChildren(...models.map(v => h("option", { value: v })));
        modelInput.placeholder = info.available?.model?.default ?? "harness default";
      }
      $("efforts").replaceChildren(...efforts.map(v => h("option", { value: v })));
      effortInput.placeholder = info.available?.effort?.default ?? "default";
      choiceNote = model
        ? `${model} · ${efforts.length ? efforts.join(", ") : "no effort setting"}`
        : models.length ? `${models.length} models · ${efforts.length ? efforts.join(", ") : "no effort setting"}` : "Model and effort are free text for this agent.";
      syncDispatchNote(form);
    } catch (error) {
      loadedChoice = "";
      choiceNote = `Couldn't load ${target}'s models: ${error instanceof Error ? error.message : error}`;
      syncDispatchNote(form);
    }
  }
  function openDispatch(prefill: { work?: string; from?: Row } = {}) {
    const dialog = $<HTMLDialogElement>("dispatch");
    const form = $<HTMLFormElement>("dispatch-form");
    const w = prefill.work ? works.get(prefill.work) : undefined;
    const from = prefill.from;
    form.reset();
    form.work.value = w?.id ?? "";
    $("dispatch-title").textContent = from
      ? `${w ? "Retry" : "Duplicate"} · ${from.goal.slice(0, 48)}`
      : w ? `Hand off · ${w.latest.goal.slice(0, 48)}` : "Dispatch work";
    const selectEl = form.elements.namedItem("target") as HTMLSelectElement;
    selectEl.replaceChildren(...targets.map(name => h("option", { value: name }, name)));
    const preferred = from ? from.target : w ? targets.find(name => name !== w.latest.target) : localStorage.getItem("ar:target");
    if (preferred && targets.includes(preferred)) selectEl.value = preferred;
    const dirs = [...new Set([...readJsonList("ar:dirs"), ...attempts.map(a => projectPath(a))])].slice(0, 12);
    $("dirs").replaceChildren(...dirs.map(d => h("option", { value: d })));
    const cwd = form.cwd as HTMLInputElement;
    cwd.required = !w;
    cwd.value = w ? "" : (from ? projectPath(from) : dirs[0] ?? "");
    cwd.placeholder = w ? `${projectPath(w.latest)} (${w.latest.source_cwd ? "isolated worktree inherited" : "inherited"})` : "/path/to/project";
    $("worktree-field").hidden = Boolean(w);
    $<HTMLInputElement>("dispatch-worktree").checked = !w && Boolean(from?.source_cwd);
    const modelInput = form.elements.namedItem("model") as HTMLInputElement;
    const effortInput = form.elements.namedItem("effort") as HTMLInputElement;
    const goalInput = form.goal as HTMLTextAreaElement;
    if (from) {
      goalInput.value = from.goal;
      if (from.model) modelInput.value = from.model;
      if (from.effort) effortInput.value = from.effort;
    }
    const perms = from?.permissions ?? w?.latest.permissions;
    if (perms) {
      const permRadio = form.querySelector(`input[name=permissions][value=${perms}]`) as HTMLInputElement | null;
      if (permRadio) permRadio.checked = true;
    }
    const preselectedMcps = from?.mcps ?? w?.latest.mcps ?? [];
    dialogPrefilledMcps = [...preselectedMcps];
    const effectiveDir = cwd.value.trim() || (w ? projectPath(w.latest) : "");
    const cachedDirMcps = effectiveDir ? (cwdMcpCache.get(effectiveDir) ?? []) : [];
    renderMcpPills([...new Set([...sharedMcps, ...cachedDirMcps, ...dialogPrefilledMcps])], preselectedMcps);
    if (effectiveDir) scheduleCwdMcpDiscovery(effectiveDir);

    dialog.showModal();
    goalInput.focus();
    loadedChoice = "";
    if (selectEl.value) {
      if (from?.model) {
        void fetchChoices(selectEl.value).then(info => {
          const models: string[] = info.available?.model?.values ?? [];
          targetModels.set(selectEl.value, models);
          $("models").replaceChildren(...models.map(v => h("option", { value: v })));
          modelInput.placeholder = info.available?.model?.default ?? "harness default";
        }).catch(() => {});
        void loadChoices(selectEl.value, from.model);
      } else void loadChoices(selectEl.value);
    } else {
      choiceNote = "No installed targets. Run agent-room targets --all to see configured targets.";
      syncDispatchNote(form);
    }
  }
  function syncModelChoices(form: HTMLFormElement) {
    const target = (form.elements.namedItem("target") as HTMLSelectElement).value;
    const val = (form.elements.namedItem("model") as HTMLInputElement).value.trim();
    if (!target) return;
    if ((val === "" || targetModels.get(target)?.includes(val)) && JSON.stringify([target, val]) !== loadedChoice) {
      void loadChoices(target, val);
    }
  }
  $<HTMLFormElement>("dispatch-form").addEventListener("change", e => {
    const form = e.currentTarget as HTMLFormElement;
    const name = (e.target as HTMLElement).getAttribute("name");
    if (name === "target") {
      (form.elements.namedItem("model") as HTMLInputElement).value = "";
      (form.elements.namedItem("effort") as HTMLInputElement).value = "";
      loadedChoice = "";
      syncDispatchNote(form);
      void loadChoices((e.target as HTMLSelectElement).value);
    } else if (name === "model") {
      syncModelChoices(form);
    } else if (name === "permissions" || name === "worktree") {
      syncDispatchNote(form);
    } else if (name === "cwd") {
      scheduleCwdMcpDiscovery((e.target as HTMLInputElement).value);
    }
  });
  $<HTMLFormElement>("dispatch-form").addEventListener("input", e => {
    const name = (e.target as HTMLElement).getAttribute("name");
    if (name === "model") syncModelChoices(e.currentTarget as HTMLFormElement);
    else if (name === "cwd") scheduleCwdMcpDiscovery((e.target as HTMLInputElement).value);
  });
  $<HTMLFormElement>("dispatch-form").addEventListener("submit", e => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const fd = new FormData(form);
    const getStr = (k: string) => String(fd.get(k) ?? "");
    const mcps = fd.getAll("mcps").map(String).filter(Boolean);
    const includeMcps = !$("mcp-field").hidden || mcps.length > 0;
    const target = getStr("target"), goal = getStr("goal"), cwd = getStr("cwd"), work = getStr("work");
    const model = getStr("model"), effort = getStr("effort"), permissions = getStr("permissions");
    const worktree = !work && fd.has("worktree");
    void run($("dispatch-send") as HTMLButtonElement, async () => {
      const receipt = await api<Receipt>("/api/dispatch", {
        target, goal, cwd: cwd || undefined, work: work || undefined,
        model: model || undefined, effort: effort || undefined, permissions: permissions || undefined,
        ...(worktree ? { worktree: true } : {}),
        ...(includeMcps ? { mcps } : {}), timeout_ms: 0,
      });
      localStorage.setItem("ar:target", target);
      if (cwd) localStorage.setItem("ar:dirs", JSON.stringify([cwd, ...readJsonList("ar:dirs").filter(d => d !== cwd)].slice(0, 8)));
      $<HTMLDialogElement>("dispatch").close();
      await loadBoard();
      select(receipt.work, receipt.attempt);
    });
  });

  // --- Command palette --------------------------------------------------------------------

  type Command = { group: string; label: string; hint?: string; run: () => void };
  let commands: Command[] = [], shown: Command[] = [], cursor = 0;
  function paletteCommands(): Command[] {
    const { w, a } = current();
    const theme = (t: string) => () => setTheme(t);
    const archivable = Boolean(w && a && (finished(a.state) || a.state === "idle" || w.archived));
    return [
      { group: "Actions", label: "Dispatch new work", hint: "N", run: () => openDispatch() },
      ...(w ? [{ group: "Actions", label: "Hand off selected work", hint: "⇧H", run: () => openDispatch({ work: w.id }) }] : []),
      ...(w && a ? [{ group: "Actions", label: ["failed", "cancelled", "unknown"].includes(a.state) ? "Retry selected attempt" : "Duplicate selected attempt", hint: "⇧R",
        run: () => openDispatch(["failed", "cancelled", "unknown"].includes(a.state) ? { work: w.id, from: a } : { from: a }) }] : []),
      ...(archivable && w ? [{ group: "Actions", label: `${w.archived ? "Unarchive" : "Archive"} selected work`, hint: "⇧E",
        run: () => void toggleArchive(w.id) }] : []),
      ...(archivable && w && !w.archived && w.latest.source_cwd ? [{
        group: "Actions",
        label: "Archive and clean up isolated worktree",
        run: () => {
          if (confirm("Archive this work and delete its isolated Git worktree directory?")) {
            void toggleArchive(w.id, null, true);
          }
        },
      }] : []),
      ...(a ? [{ group: "Actions", label: "Copy room ID", hint: a.room.replace(/^room:/, "").slice(0, 8),
        run: () => void copyText(a.room) }] : []),
      ...(a && !finished(a.state) ? [{ group: "Actions", label: `Cancel ${a.target}'s attempt`, hint: "⇧X", run: () => void cancel() }] : []),
      ...(pending.length ? [{ group: "Actions", label: "Jump to next question", hint: "G", run: nextPending }] : []),
      { group: "Actions", label: "Toggle thoughts", hint: "T", run: toggleThoughts },
      { group: "Actions", label: "Toggle inspector", hint: "\\", run: toggleInspector },
      ...pending.map(p => ({ group: "Needs input", label: p.question.split("\n")[0]!.slice(0, 90), hint: p.kind, run: () => select(p.work, p.attempt) })),
      ...Array.from(works.values()).reverse().map(x => ({ group: "Work", label: x.latest.goal.split("\n")[0]!,
        hint: `${x.latest.target} · ${glyphs[x.latest.state][2]}${x.archived ? " · archived" : ""}`, run: () => select(x.id) })),
      { group: "Preferences", label: "Theme: system", run: theme("auto") }, { group: "Preferences", label: "Theme: dark", run: theme("dark") },
      { group: "Preferences", label: "Theme: light", run: theme("light") },
      { group: "Preferences", label: "Keyboard shortcuts", hint: "?", run: () => $<HTMLDialogElement>("help").showModal() },
    ];
  }
  function renderPalette() {
    const q = $<HTMLInputElement>("palette-input").value.trim().toLowerCase();
    shown = commands.map(c => [c, fuzzy(`${c.label} ${c.hint ?? ""}`, q)] as const).filter(([, s]) => s > 0)
      .toSorted((x, y) => (q ? y[1] - x[1] : 0)).map(([c]) => c).slice(0, 60);
    cursor = Math.min(cursor, Math.max(0, shown.length - 1));
    const items: HTMLElement[] = [];
    let group = "";
    shown.forEach((c, i) => {
      if (c.group !== group) { group = c.group; items.push(h("li", { class: "group" }, group)); }
      items.push(h("li", { class: "item", role: "option", "aria-selected": String(i === cursor),
        onmousemove: () => moveCursor(i), onclick: () => choose(i) },
        h("span", { class: "label" }, c.label), c.hint ? h("span", { class: "hint" }, c.hint) : null));
    });
    if (!shown.length) items.push(h("li", { class: "group" }, "No matches"));
    $("palette-list").replaceChildren(...items);
    $("palette-list").querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }
  function moveCursor(i: number) {
    cursor = i;
    const items = $("palette-list").querySelectorAll("li.item");
    items.forEach((el, j) => el.setAttribute("aria-selected", String(j === i)));
    items[i]?.scrollIntoView({ block: "nearest" });
  }
  function openPalette() {
    if (document.querySelector("dialog[open]")) return;
    commands = paletteCommands();
    cursor = 0;
    $<HTMLInputElement>("palette-input").value = "";
    renderPalette();
    $<HTMLDialogElement>("palette").showModal();
  }
  function choose(i: number) {
    const c = shown[i];
    $<HTMLDialogElement>("palette").close();
    c?.run();
  }
  $("palette-input").addEventListener("input", () => { cursor = 0; renderPalette(); });
  $("palette-input").addEventListener("keydown", e => {
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) { moveCursor(Math.min(shown.length - 1, cursor + 1)); e.preventDefault(); }
    else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) { moveCursor(Math.max(0, cursor - 1)); e.preventDefault(); }
    else if (e.key === "Enter") { choose(cursor); e.preventDefault(); }
  });

  // --- Preferences and keyboard -----------------------------------------------------------

  function setTheme(theme: string) {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("ar:theme", theme);
  }
  setTheme(localStorage.getItem("ar:theme") ?? "auto");
  function toggleThoughts() { $("feed").classList.toggle("hide-thoughts"); }
  function toggleInspector() {
    const app = $("app");
    if (matchMedia("(max-width: 1100px)").matches) app.classList.toggle("show-insp");
    else localStorage.setItem("ar:insp", String(!app.classList.toggle("no-insp")));
  }
  if (localStorage.getItem("ar:insp") === "false") $("app").classList.add("no-insp");

  $("theme").onclick = () => {
    const order = ["auto", "dark", "light"];
    setTheme(order[(order.indexOf(document.documentElement.dataset.theme ?? "auto") + 1) % 3]!);
  };
  $("insp-toggle").onclick = toggleInspector;
  $("back").onclick = () => $("app").classList.remove("reading");

  const supportsClosedBy = "closedBy" in HTMLDialogElement.prototype;
  for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog")) {
    for (const closeBtn of dialog.querySelectorAll(".esc")) {
      closeBtn.addEventListener("click", () => dialog.close());
    }
    if (!supportsClosedBy && dialog.getAttribute("closedby") === "any") {
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", e => {
        pressedOutside = isPointerOutsideRect(e, dialog.getBoundingClientRect());
      });
      dialog.addEventListener("pointerup", e => {
        if (pressedOutside && isPointerOutsideRect(e, dialog.getBoundingClientRect())) dialog.close();
        pressedOutside = false;
      });
    }
  }

  $("dispatch-open").onclick = () => openDispatch();
  $("palette-open").onclick = openPalette;
  $("attention").onclick = nextPending;
  $("search").addEventListener("input", e => { query = (e.target as HTMLInputElement).value.trim().toLowerCase(); renderTree(); });
  $("filters").addEventListener("click", e => {
    const b = (e.target as HTMLElement).closest("button");
    if (!b || !b.dataset.filter) return;
    setFilterButton(b.dataset.filter);
    renderTree();
  });
  const dockInput = $<HTMLTextAreaElement>("dock-input");
  dockInput.addEventListener("input", () => autosize(dockInput));
  $<HTMLFormElement>("dock-form").addEventListener("submit", e => { e.preventDefault(); void sendDock(); });

  document.addEventListener("keydown", e => {
    const target = e.target as HTMLElement;
    const typing = target.closest("input, textarea, select, [contenteditable]");
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); return; }
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      const form = target.closest("form");
      if (form) { e.preventDefault(); form.requestSubmit(); }
      return;
    }
    if (e.key === "Escape" && typing && !document.querySelector("dialog[open]")) { target.blur(); return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]")) return;
    const keys: Record<string, () => void> = {
      j: () => move(1), k: () => move(-1),
      h: () => selectedWork && toggle(selectedWork, false), l: () => selectedWork && toggle(selectedWork, true),
      "[": () => attemptStep(-1), "]": () => attemptStep(1),
      n: () => openDispatch(), H: () => selectedWork && openDispatch({ work: selectedWork }),
      R: () => { const { w, a } = current(); if (w && a) openDispatch(["failed", "cancelled", "unknown"].includes(a.state) ? { work: w.id, from: a } : { from: a }); },
      E: () => { const { w, a } = current(); if (w && a && (finished(a.state) || a.state === "idle" || w.archived)) void toggleArchive(w.id); },
      X: () => void cancel(),
      c: () => dockInput.focus(), g: nextPending, G: nextPending, t: toggleThoughts, "/": () => $("search").focus(),
      "\\": toggleInspector, "?": () => $<HTMLDialogElement>("help").showModal(),
      Escape: () => $("app").classList.remove("reading", "show-insp"),
    };
    const action = keys[e.key];
    if (action) { e.preventDefault(); action(); }
  });

  // --- Start ------------------------------------------------------------------------------

  function watchBoard() {
    const conn = $("conn");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const nudge = () => { clearTimeout(timer); timer = setTimeout(() => loadBoard().catch(toast), 60); };
    sse("/board/events", new AbortController().signal, () => { conn.classList.add("live"); conn.title = "Live"; nudge(); }).then(
      () => { conn.classList.remove("live"); setTimeout(watchBoard, 1500); },
      () => { conn.classList.remove("live"); conn.title = "Reconnecting…"; setTimeout(watchBoard, 3000); });
  }
  async function start() {
    if (!token) throw Error("Run agent-room board and open the private link it prints.");
    targets = await api<string[]>("/api/targets", {});
    await loadBoard();
    watchBoard();
    setInterval(() => { if (!document.hidden) loadBoard().catch(toast); }, 20000);
  }
  start().catch(toast);
}

if (typeof document !== "undefined") bootBrowser();
