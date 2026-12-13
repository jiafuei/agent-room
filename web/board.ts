import type { Attempt, Receipt, State } from "../src/api.ts";

type Row = Pick<Attempt, "id" | "work" | "room" | "target" | "goal" | "state" | "cwd" | "parent" | "model" | "effort" | "permissions"> & {
  resumable: number; has_session: number; started: string | null; updated: string | null;
};
type Pending = { id: string; attempt: string; work: string; kind: string; question: string; details: any };
type Work = { id: string; attempts: Row[]; latest: Row; parent: string | null; children: Work[]; rolled: State; archived: boolean };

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

if (location.hash.length > 1) {
  sessionStorage.setItem("room", location.hash.slice(1));
  history.replaceState(null, "", location.pathname);
}
const metaToken = document.querySelector('meta[name="room-token"]')?.getAttribute("content");
if (metaToken) sessionStorage.setItem("room", metaToken);
const token = sessionStorage.getItem("room");

// --- State glyphs ------------------------------------------------------------------------

const glyphs: Record<State, [string, boolean, string]> = {
  queued: ["◌", false, "Queued"], running: ["◉", true, "Running"], needs_input: ["▲", true, "Needs input"],
  waiting_on_child: ["◎", false, "Waiting on child"], idle: ["○", false, "Idle"], submitted: ["●", false, "Submitted"],
  failed: ["✕", false, "Failed"], cancelled: ["⊘", false, "Cancelled"], unknown: ["?", false, "Interrupted"],
};
const priority: State[] = ["needs_input", "running", "queued", "waiting_on_child", "failed", "unknown", "idle", "submitted", "cancelled"];
const active = (s: State) => ["queued", "running", "needs_input", "waiting_on_child"].includes(s);
const finished = (s: State) => ["submitted", "failed", "cancelled", "unknown"].includes(s);
function glyph(state: State) {
  const [char, pulse, label] = glyphs[state] ?? ["·", false, state];
  return h("span", { class: `glyph${pulse ? " pulse" : ""}`, style: `--c: var(--${state})`, title: label, "aria-label": label }, char);
}
function rel(iso: string | null | undefined) {
  if (!iso) return "";
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 45) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}
const clock = (iso?: string | null) => iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
const base = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
const permissionLabel: Record<string, string> = { ask: "Ask me", read_only: "Read-only", allow_all: "Approve all" };

// --- API ----------------------------------------------------------------------------------

async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Authorization: "Bearer " + token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(path, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw Error((await r.json()).error);
  return r.json();
}
type Message = { event: string; data: any; id?: string; time?: string };
// EventSource cannot send the bearer token, so read the event stream with fetch.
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
let toastTimer: Timer | undefined;
function toast(error: unknown) {
  const t = $("toast");
  t.textContent = error instanceof Error ? error.message : String(error);
  // A popover sits in the top layer, so errors show above open dialogs too; reopening raises it over newer ones.
  if (t.matches(":popover-open")) t.hidePopover();
  t.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.hidePopover(), 7000);
}
async function run(button: HTMLButtonElement | null, fn: () => Promise<unknown>) {
  if (button) button.disabled = true;
  try { await fn(); } catch (e) { toast(e); } finally { if (button) button.disabled = false; }
}

// --- Board model --------------------------------------------------------------------------

let attempts: Row[] = [];
let pending: Pending[] = [];
let works = new Map<string, Work>();
let roots: Work[] = [];
let targets: string[] = [];
const attemptWork = new Map<string, string>();
const collapsed = new Set<string>(JSON.parse(localStorage.getItem("ar:collapsed") ?? "[]"));
let filter = "all", query = "";
let selectedWork: string | undefined = localStorage.getItem("ar:work") ?? undefined;
let selectedAttempt: string | undefined;

function build() {
  works = new Map();
  attemptWork.clear();
  for (const a of [...attempts].reverse()) {
    attemptWork.set(a.id, a.work);
    const w = works.get(a.work);
    if (w) { w.attempts.push(a); w.latest = a; }
    else works.set(a.work, { id: a.work, attempts: [a], latest: a, parent: a.parent, children: [], rolled: a.state, archived: false });
  }
  roots = [];
  for (const w of works.values()) {
    const parent = w.parent && works.get(attemptWork.get(w.parent) ?? "");
    if (parent && parent !== w) parent.children.push(w);
    else { w.archived = !!w.parent; roots.push(w); }
  }
  const roll = (w: Work): State => {
    const states = [w.latest.state, ...w.children.map(roll)];
    if (pending.some(p => p.work === w.id)) states.push("needs_input");
    return (w.rolled = priority.find(s => states.includes(s)) ?? w.latest.state);
  };
  roots.forEach(roll);
  const recent = (w: Work) => Date.parse(w.latest.updated ?? w.latest.started ?? "") || 0;
  roots.sort((a, b) => Number(active(b.rolled)) - Number(active(a.rolled)) || recent(b) - recent(a));
}
function matches(w: Work): boolean {
  const own = (filter === "all" || (filter === "active" && active(w.rolled)) || (filter === "input" && w.rolled === "needs_input")
    || (filter === "done" && !active(w.rolled))) && (!query || [w.latest.goal, w.latest.target, w.latest.cwd, w.id, ...w.attempts.map(a => a.target)]
      .some(s => s?.toLowerCase().includes(query)));
  return own || w.children.some(matches);
}
function visible() {
  const list: [Work, number][] = [];
  const walk = (w: Work, depth: number) => {
    if (!matches(w)) return;
    list.push([w, depth]);
    if (!collapsed.has(w.id) || query) for (const c of w.children) walk(c, depth + 1);
  };
  roots.forEach(w => walk(w, 0));
  return list;
}

// --- Work tree ----------------------------------------------------------------------------

const rowCache = new Map<string, { sig: string; el: HTMLElement }>();
function renderTree() {
  const list = visible();
  const rows = list.map(([w, depth]) => {
    const asks = pending.filter(p => p.work === w.id).length;
    const sig = JSON.stringify([w.latest, w.rolled, depth, w.id === selectedWork, collapsed.has(w.id), w.children.length, w.attempts.length, asks, rel(w.latest.updated), w.archived]);
    const cached = rowCache.get(w.id);
    if (cached?.sig === sig) return cached.el;
    const a = w.latest;
    const kids = w.children.length;
    const el = h("div", { class: "row", role: "treeitem", "aria-selected": String(w.id === selectedWork), style: `--depth:${depth}`,
      "aria-expanded": kids ? String(!collapsed.has(w.id)) : undefined, onclick: () => select(w.id) },
      kids ? h("button", { class: "twist", title: collapsed.has(w.id) ? "Expand" : "Collapse",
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
        w.archived ? h("span", { class: "dir" }, "↳ archived parent") : h("span", { class: "dir", title: a.cwd }, base(a.cwd)),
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
  const count = (f: (w: Work) => boolean) => [...works.values()].filter(f).length;
  $("c-active").textContent = String(count(w => active(w.latest.state)) || "");
  $("c-input").textContent = String(new Set(pending.map(p => p.work)).size || "");
}
function toggle(id: string, open?: boolean) {
  if (open ?? collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
  localStorage.setItem("ar:collapsed", JSON.stringify([...collapsed]));
  renderTree();
}

// --- Top bar and inspector ----------------------------------------------------------------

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

// Cards are kept per interaction, so a half-written answer survives refreshes and selection changes.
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
          h("button", { class: "linkish", onclick: () => select(p.work, p.attempt) }, "Open →")),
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
  const copy = (text: string) => {
    const b = h("button", { class: "copy", title: "Copy", onclick: () => navigator.clipboard.writeText(text) });
    b.innerHTML = '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="5" y="5" width="9" height="9" rx="2"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/></svg>';
    return b;
  };
  const rows: [string, Node | string, boolean?][] = [
    ["Attempt", h("span", {}, a.id.slice(8, 16), copy(a.id)), true],
    ["Work", h("span", {}, w.id.slice(5, 13), copy(w.id)), true],
    ["Agent", a.target], ["Model", a.model ?? "harness default"], ["Effort", a.effort ?? "default"],
    ["Permissions", permissionLabel[a.permissions] ?? a.permissions],
    ["Directory", h("span", { title: a.cwd }, a.cwd), true],
    ["Started", a.started ? new Date(a.started).toLocaleString() : "—"],
    ["Last activity", !a.updated ? "—" : rel(a.updated) === "now" ? "just now" : `${rel(a.updated)} ago`],
    ["Session", a.has_session ? (a.resumable ? "saved · resumable" : "saved") : "not started"],
  ];
  $("details").replaceChildren(...rows.flatMap(([k, v, mono]) => [h("dt", {}, k), h("dd", { class: mono ? "mono" : "" }, v)]));
  $("kids-count").textContent = String(w.children.length);
  $("kids").replaceChildren(...w.children.map(c => h("button", { class: "kid", onclick: () => select(c.id) },
    glyph(c.rolled), h("span", { title: c.latest.goal }, c.latest.goal), h("span", { class: "tag" }, c.latest.target))));
}

// --- Selected task: header, tabs and dock -------------------------------------------------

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
  $("task-goal").textContent = a.goal;
  $("task-goal").title = a.goal;
  const [, , label] = glyphs[a.state];
  $("chips").replaceChildren(
    h("span", { class: "chip state", style: `--c: var(--${a.state})` }, h("span", { class: "dot" }), label),
    h("span", { class: "chip" }, h("b", {}, a.target), a.model ? ` · ${a.model}` : ""),
    ...(a.effort ? [h("span", { class: "chip" }, `effort ${a.effort}`)] : []),
    h("span", { class: "chip" }, permissionLabel[a.permissions] ?? a.permissions),
    h("span", { class: "chip path", title: a.cwd }, a.cwd.replace(/^\/home\/[^/]+/, "~")),
  );
  const retryable = ["failed", "cancelled", "unknown"].includes(a.state);
  const controls: HTMLElement[] = [
    h("button", { class: "btn", title: "Hand off to another agent (⇧H)", onclick: () => openDispatch({ work: w.id }) }, "Hand off"),
    h("button", { class: "btn", title: retryable ? "Retry with prefilled settings (⇧R)" : "Duplicate as new work (⇧R)",
      onclick: () => openDispatch(retryable ? { work: w.id, from: a } : { from: a }) }, retryable ? "Retry" : "Duplicate"),
  ];
  if (!finished(a.state)) controls.push(h("button", { class: "btn danger", title: "Cancel (⇧X)", onclick: (e: Event) => cancel(e.currentTarget as HTMLButtonElement) }, "Cancel"));
  $("controls").replaceChildren(...controls);
  $("tabs").replaceChildren(...(w.attempts.length > 1 ? w.attempts.map((x, i) =>
    h("button", { role: "tab", "aria-selected": String(x.id === a.id), onclick: () => select(w.id, x.id) }, glyph(x.state), `#${i + 1} ${x.target}`)) : []));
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
      next = (await api<Receipt>("/api/dispatch", { target: $<HTMLSelectElement>("dock-target").value, goal: text, work: w.id, model, effort, timeout_ms: 0 })).attempt;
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

// --- Answers ------------------------------------------------------------------------------

function answerControls(p: Pending): HTMLElement {
  const box = h("div", { class: "actions" });
  const send = async (answer: unknown) => {
    const controls = [...box.querySelectorAll<HTMLButtonElement>("button, input, textarea, select")];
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
    const order = ["allow_once", "allow_always", "reject_once", "reject_always"];
    const options = [...p.details.options].sort((x: any, y: any) => order.indexOf(x.kind) - order.indexOf(y.kind));
    for (const o of options) box.append(h("button", {
      class: `btn${o.kind === "allow_once" ? " primary" : o.kind?.startsWith("reject") ? " danger" : ""}`,
      onclick: () => send({ option: o.optionId }) }, o.name));
    return box;
  }
  if (p.kind === "question" && p.details.choices?.length) {
    for (const c of p.details.choices) box.append(h("button", { class: "btn", onclick: () => send({ value: c }) }, c));
    return box;
  }
  const props: Record<string, any> = p.kind === "form" ? p.details.schema?.properties ?? {} : {};
  const flat = p.kind === "form" && Object.keys(props).length > 0 && Object.values(props).every((s: any) => ["string", "number", "integer", "boolean"].includes(s.type));
  const form = h("form", { style: "width:100%" });
  if (p.kind === "question") form.append(h("label", { class: "field" }, h("textarea", { name: "value", rows: 2, required: true, placeholder: "Your answer" })));
  else if (flat) for (const [name, s] of Object.entries<any>(props)) {
    const control = s.enum ? h("select", { name }, ...s.enum.map((v: string) => h("option", { value: v }, v)))
      : s.type === "boolean" ? h("input", { type: "checkbox", name, style: "width:auto" })
      : h("input", { name, type: s.type === "string" ? "text" : "number", required: p.details.schema.required?.includes(name) });
    form.append(h("label", { class: "field" }, s.title ?? s.description ?? name, control));
  } else form.append(h("label", { class: "field" }, "Response (JSON)",
    h("textarea", { name: "json", rows: 4, required: true, class: "mono", placeholder: JSON.stringify(p.details.schema ?? p.details).slice(0, 200) })));
  form.append(h("div", { class: "actions" }, h("button", { class: "btn primary" }, "Send answer")));
  form.onsubmit = (e: Event) => {
    e.preventDefault();
    const data = new FormData(form);
    if (p.kind === "question") return send({ value: data.get("value") });
    if (!flat) {
      try { return send(JSON.parse(String(data.get("json")))); } catch (error) { return toast(error); }
    }
    send(Object.fromEntries(Object.entries<any>(props).map(([name, s]) => [name,
      s.type === "boolean" ? data.has(name) : ["number", "integer"].includes(s.type) ? (data.get(name) === "" ? undefined : Number(data.get(name))) : data.get(name)])));
  };
  box.append(form);
  return box;
}

// --- Live stream --------------------------------------------------------------------------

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
// A small renderer for the Markdown agents usually write: fences, headings, lists, tables, paragraphs.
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

type Block = { kind: string; el: HTMLElement; buf: string; body?: HTMLElement; tools?: Map<string, HTMLElement>; count?: number };
let streamAbort: AbortController | undefined;
let settle: Timer | undefined;
let streamFor: string | undefined;
let open: Block | undefined;
let lastText = "", needWho = true, stick = true, replaying = false, flushQueued = false;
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
  let quiet: Timer | undefined;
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
    // Text can keep arriving after a submission, so format it once the stream goes quiet.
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
      h("summary", {}, h("span", { class: "chev" }, "▶"), h("span", {}, "Thinking"), h("span", { class: "tail" })), body);
    open = { kind, el: add(el), body, buf: "" };
  } else {
    const list = h("ul");
    const el = h("details", { class: "block tools" },
      h("summary", {}, h("span", { class: "chev" }, "▶"), h("span", { class: "current" }), h("span", { class: "n" })), list);
    open = { kind, el: add(el), body: list, buf: "", tools: new Map(), count: 0 };
  }
  return open;
}
function toolRow(block: Block, data: { id?: string; title?: string; status?: string }) {
  const key = data.id ?? `#${block.tools!.size}`;
  let li = block.tools!.get(key);
  if (!li) {
    li = h("li", {}, h("span", { class: "st" }), h("span", {}));
    block.tools!.set(key, li);
    block.body!.append(li);
  }
  const [st, title] = li.children as unknown as HTMLElement[];
  const status = data.status ?? (data.id ? "pending" : "called");
  st.className = `st ${status}`;
  st.textContent = status === "completed" ? "✓" : status === "failed" ? "✕" : status === "called" ? "•" : "◌";
  if (data.title) { title.textContent = data.title; title.title = data.title; }
  const all = [...block.tools!.values()];
  const done = all.filter(l => l.firstElementChild!.classList.contains("completed")).length;
  block.el.querySelector(".current")!.textContent = title.textContent;
  const tracked = all.some(l => !l.firstElementChild!.classList.contains("called"));
  block.el.querySelector(".n")!.textContent = `${all.length} tool${all.length === 1 ? "" : "s"}${tracked ? ` · ${done} done` : ""}`;
}
function stripPrompt(text: string) {
  const cut = text.search(/\n\n(Your Agent Room assignment is |work:[0-9a-f-]{36} \()/);
  return cut > 0 ? [text.slice(0, cut), text.slice(cut)] as const : [text, ""] as const;
}
function card(kind: string, state: State, title: string, time?: string, ...body: (Node | null)[]) {
  return h("div", { class: `block card ${kind}`, style: `--c: var(--${state})` },
    h("div", { class: "head" }, glyph(state), title, time ? h("time", {}, clock(time)) : null), ...body);
}
function handle({ event, data, time }: Message) {
  switch (event) {
    case "prompt": {
      close();
      const text = String(data);
      const system = text.startsWith("[Agent Room · ");
      const [shown, rest] = stripPrompt(text);
      const first = !$("feed").querySelector(".prompt");
      const body = h("div", { class: `body${system ? " system" : ""}` }, shown);
      const more = rest ? h("button", { class: "linkish", onclick: () => { body.textContent = text; more!.remove(); } }, "Show full prompt") : null;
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
      const answer = data.answer?.option ?? data.answer?.value ?? JSON.stringify(data.answer);
      el?.lastElementChild?.replaceWith(h("div", { class: "resolved" }, `Answered · ${answer}`));
      break;
    }
    case "submitted": {
      close();
      const artifacts: typeof files = data.artifacts ?? [];
      files.push(...artifacts);
      renderFiles();
      const same = String(data.text).trim() === lastText;
      add(card("submitted", "submitted", "Submitted", time,
        same ? h("div", { class: "resolved" }, "The answer above was submitted.") : markdown(String(data.text), h("div", { class: "prose" })),
        h("div", { class: "actions" },
          h("button", { class: "btn", onclick: (e: Event) => { navigator.clipboard.writeText(data.text); (e.currentTarget as HTMLElement).textContent = "Copied"; } }, "Copy answer"),
          ...artifacts.map(f => h("button", { class: "btn artifact", onclick: () => download(f) }, `↓ ${f.filename}`)))));
      needWho = true;
      break;
    }
    case "turn_ended": {
      close();
      const text = String(data.text ?? "");
      if (text && text.trim() !== lastText && !text.startsWith("Turn ended:")) add(h("div", { class: "block" }, markdown(text, h("div", { class: "prose" }))));
      add(h("div", { class: "block divider" }, `Turn ended · ${String(data.stopReason ?? "").replace(/_/g, " ")} · not submitted`));
      needWho = true;
      break;
    }
    case "failed": case "cancelled": case "unknown": {
      close();
      const titles: Record<string, string> = { failed: "Failed", cancelled: "Cancelled", unknown: "Interrupted" };
      add(card(event, event as State, titles[event]!, time, h("pre", { class: "cmd" }, String(data.text ?? ""))));
      needWho = true;
      break;
    }
  }
}
// The stream and the board load separately, so a question card may appear before its pending item does.
function syncCards() {
  for (const [id, el] of cards) {
    const p = pending.find(x => x.id === id);
    const slot = el.lastElementChild!;
    if (p && !slot.classList.contains("actions")) slot.replaceWith(answerControls(p));
    else if (!p && slot.classList.contains("actions")) slot.replaceWith(h("div", { class: "resolved" }, "Answered"));
  }
}
function renderPlan(entries: { content: string; status: string }[]) {
  const plan = $("plan") as HTMLDetailsElement;
  const done = entries.filter(e => e.status === "completed").length;
  const now = entries.find(e => e.status === "in_progress") ?? entries.find(e => e.status !== "completed");
  plan.hidden = !entries.length;
  const wasOpen = plan.open;
  plan.replaceChildren(
    h("summary", {}, h("span", { class: "chev" }, "▶"), h("b", {}, `Plan ${done}/${entries.length}`),
      h("span", { class: "bar" }, h("i", { style: `width:${entries.length ? (done / entries.length) * 100 : 0}%` })),
      h("span", { style: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, now?.content ?? "Complete")),
    h("ol", {}, ...entries.map(e => h("li", { class: e.status }, e.content))));
  plan.open = wasOpen;
}
function renderFiles() {
  $("files-section").hidden = !files.length;
  $("files").replaceChildren(...files.map(f => h("button", { class: "kid", onclick: () => download(f) },
    h("span", {}, "↓"), h("span", {}, f.filename), h("span", { class: "muted" }, `${Math.ceil(f.size / 1024)} KB`))));
}
async function download(f: { id: string; filename: string }) {
  const r = await fetch("/artifacts/" + encodeURIComponent(f.id), { headers: { Authorization: "Bearer " + token } });
  if (!r.ok) return toast("File unavailable");
  const link = h("a", { href: URL.createObjectURL(await r.blob()), download: f.filename });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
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

// --- Loading and selection ----------------------------------------------------------------

let loading: Promise<void> | undefined, again = false;
function loadBoard(): Promise<void> {
  again = true;
  return loading ??= (async () => {
    while (again) {
      again = false;
      const board = await api<{ attempts: Row[]; pending: Pending[] }>("/board");
      attempts = board.attempts;
      pending = board.pending;
      build();
      if (!selectedWork || !works.has(selectedWork)) selectedWork = roots[0]?.id;
      const w = selectedWork ? works.get(selectedWork) : undefined;
      if (w && !w.attempts.some(a => a.id === selectedAttempt)) selectedAttempt = w.latest.id;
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
function select(work: string, attempt?: string) {
  const w = works.get(work);
  if (!w) return;
  for (let p = w.parent && works.get(attemptWork.get(w.parent) ?? ""); p; p = p.parent ? works.get(attemptWork.get(p.parent) ?? "") : undefined)
    collapsed.delete(p.id);
  selectedWork = work;
  selectedAttempt = attempt ?? w.latest.id;
  localStorage.setItem("ar:work", work);
  $("app").classList.add("reading");
  render();
  document.querySelector(".row[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
}
function nextPending() {
  if (!pending.length) return;
  const i = pending.findIndex(p => p.attempt === selectedAttempt);
  const p = pending[(i + 1) % pending.length]!;
  select(p.work, p.attempt);
  $("app").classList.add("show-insp");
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

// --- Dispatch dialog ----------------------------------------------------------------------

const describe = new Map<string, Promise<any>>();
const targetModels = new Map<string, string[]>();
let loadedChoice = "";
function fetchChoices(target: string, model = "") {
  const key = JSON.stringify([target, model]);
  let pending = describe.get(key);
  if (!pending) {
    pending = api("/api/targets", model ? { target, model } : { target, full: true }).catch(error => {
      describe.delete(key);
      throw error;
    });
    describe.set(key, pending);
  }
  return pending;
}
async function loadChoices(target: string, model = "") {
  const form = $<HTMLFormElement>("dispatch-form");
  const targetSelect = form.elements.namedItem("target") as HTMLSelectElement;
  const modelInput = form.elements.namedItem("model") as HTMLInputElement;
  const effortInput = form.elements.namedItem("effort") as HTMLInputElement;
  const key = JSON.stringify([target, model]);
  loadedChoice = key;
  const note = $("dispatch-note");
  note.textContent = model ? `Loading effort options for ${model}…` : `Loading ${target}'s models…`;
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
    note.textContent = model
      ? `${model} · ${efforts.length ? efforts.join(", ") : "no effort setting"}`
      : models.length ? `${models.length} models · ${efforts.length ? efforts.join(", ") : "no effort setting"}` : "Model and effort are free text for this agent.";
  } catch (error) {
    loadedChoice = "";
    note.textContent = `Couldn't load ${target}'s models: ${error instanceof Error ? error.message : error}`;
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
  const select = form.elements.namedItem("target") as HTMLSelectElement;
  select.replaceChildren(...targets.map(name => h("option", { value: name }, name)));
  const preferred = from ? from.target : w ? targets.find(name => name !== w.latest.target) : localStorage.getItem("ar:target");
  if (preferred && targets.includes(preferred)) select.value = preferred;
  const dirs = [...new Set([...JSON.parse(localStorage.getItem("ar:dirs") ?? "[]"), ...attempts.map(a => a.cwd)])].slice(0, 12);
  $("dirs").replaceChildren(...dirs.map(d => h("option", { value: d })));
  const cwd = form.cwd as HTMLInputElement;
  cwd.required = !w;
  cwd.value = w ? "" : from?.cwd ?? dirs[0] ?? "";
  cwd.placeholder = w ? `${w.latest.cwd} (inherited)` : "/path/to/project";
  const modelInput = form.elements.namedItem("model") as HTMLInputElement;
  const effortInput = form.elements.namedItem("effort") as HTMLInputElement;
  const goalInput = form.goal as HTMLTextAreaElement;
  if (from) {
    goalInput.value = from.goal;
    if (from.model) modelInput.value = from.model;
    if (from.effort) effortInput.value = from.effort;
  }
  const perms = from?.permissions ?? w?.latest.permissions;
  if (perms) (form.querySelector(`input[name=permissions][value=${perms}]`) as HTMLInputElement).checked = true;
  dialog.showModal();
  goalInput.focus();
  loadedChoice = "";
  if (select.value) {
    if (from?.model) {
      void fetchChoices(select.value).then(info => {
        const models: string[] = info.available?.model?.values ?? [];
        targetModels.set(select.value, models);
        $("models").replaceChildren(...models.map(v => h("option", { value: v })));
        modelInput.placeholder = info.available?.model?.default ?? "harness default";
      }).catch(() => {});
      void loadChoices(select.value, from.model);
    } else void loadChoices(select.value);
  } else $("dispatch-note").textContent = "No installed targets. Run agent-room targets --all to see configured targets.";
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
    void loadChoices((e.target as HTMLSelectElement).value);
  } else if (name === "model") {
    syncModelChoices(form);
  }
});
$<HTMLFormElement>("dispatch-form").addEventListener("input", e => {
  if ((e.target as HTMLElement).getAttribute("name") === "model") syncModelChoices(e.currentTarget as HTMLFormElement);
});
$<HTMLFormElement>("dispatch-form").addEventListener("submit", e => {
  e.preventDefault();
  const form = e.currentTarget as HTMLFormElement;
  const v = Object.fromEntries(new FormData(form)) as Record<string, string>;
  void run($("dispatch-send") as HTMLButtonElement, async () => {
    const receipt = await api<Receipt>("/api/dispatch", {
      target: v.target, goal: v.goal, cwd: v.cwd || undefined, work: v.work || undefined,
      model: v.model || undefined, effort: v.effort || undefined, permissions: v.permissions, timeout_ms: 0,
    });
    localStorage.setItem("ar:target", v.target!);
    if (v.cwd) localStorage.setItem("ar:dirs", JSON.stringify([v.cwd, ...JSON.parse(localStorage.getItem("ar:dirs") ?? "[]").filter((d: string) => d !== v.cwd)].slice(0, 8)));
    $<HTMLDialogElement>("dispatch").close();
    await loadBoard();
    select(receipt.work, receipt.attempt);
  });
});

// --- Command palette ----------------------------------------------------------------------

type Command = { group: string; label: string; hint?: string; run: () => void };
let commands: Command[] = [], shown: Command[] = [], cursor = 0;
function paletteCommands(): Command[] {
  const { w, a } = current();
  const theme = (t: string) => () => setTheme(t);
  return [
    { group: "Actions", label: "Dispatch new work", hint: "N", run: () => openDispatch() },
    ...(w ? [{ group: "Actions", label: "Hand off selected work", hint: "⇧H", run: () => openDispatch({ work: w.id }) }] : []),
    ...(w && a ? [{ group: "Actions", label: ["failed", "cancelled", "unknown"].includes(a.state) ? "Retry selected attempt" : "Duplicate selected attempt", hint: "⇧R",
      run: () => openDispatch(["failed", "cancelled", "unknown"].includes(a.state) ? { work: w.id, from: a } : { from: a }) }] : []),
    ...(a && !finished(a.state) ? [{ group: "Actions", label: `Cancel ${a.target}'s attempt`, hint: "⇧X", run: () => void cancel() }] : []),
    ...(pending.length ? [{ group: "Actions", label: "Jump to next question", hint: "G", run: nextPending }] : []),
    { group: "Actions", label: "Toggle thoughts", hint: "T", run: toggleThoughts },
    { group: "Actions", label: "Toggle inspector", hint: "\\", run: toggleInspector },
    ...pending.map(p => ({ group: "Needs input", label: p.question.split("\n")[0]!.slice(0, 90), hint: p.kind, run: () => select(p.work, p.attempt) })),
    ...[...works.values()].reverse().map(x => ({ group: "Work", label: x.latest.goal.split("\n")[0]!, hint: `${x.latest.target} · ${glyphs[x.latest.state][2]}`, run: () => select(x.id) })),
    { group: "Preferences", label: "Theme: system", run: theme("auto") }, { group: "Preferences", label: "Theme: dark", run: theme("dark") },
    { group: "Preferences", label: "Theme: light", run: theme("light") },
    { group: "Preferences", label: "Keyboard shortcuts", hint: "?", run: () => $<HTMLDialogElement>("help").showModal() },
  ];
}
function fuzzy(text: string, q: string) {
  if (!q) return 1;
  const t = text.toLowerCase();
  if (t.includes(q)) return 2 + (t.startsWith(q) ? 1 : 0);
  let i = 0;
  for (const ch of t) if (ch === q[i]) i++;
  return i === q.length ? 1 : 0;
}
function renderPalette() {
  const q = $<HTMLInputElement>("palette-input").value.trim().toLowerCase();
  shown = commands.map(c => [c, fuzzy(`${c.label} ${c.hint ?? ""}`, q)] as const).filter(([, s]) => s > 0)
    .sort((x, y) => (q ? y[1] - x[1] : 0)).map(([c]) => c).slice(0, 60);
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

// --- Preferences and keyboard -------------------------------------------------------------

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
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("click", e => { if (e.target === dialog) dialog.close(); });
  dialog.querySelector(".esc")?.addEventListener("click", () => dialog.close());
}
$("dispatch-open").onclick = () => openDispatch();
$("palette-open").onclick = openPalette;
$("attention").onclick = nextPending;
$("search").addEventListener("input", e => { query = (e.target as HTMLInputElement).value.trim().toLowerCase(); renderTree(); });
$("filters").addEventListener("click", e => {
  const b = (e.target as HTMLElement).closest("button");
  if (!b) return;
  filter = b.dataset.filter!;
  for (const x of $("filters").querySelectorAll("button")) x.setAttribute("aria-pressed", String(x === b));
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
  if (e.key === "Escape" && typing && !document.querySelector("dialog[open]")) { (target as HTMLElement).blur(); return; }
  if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]")) return;
  const keys: Record<string, () => void> = {
    j: () => move(1), k: () => move(-1),
    h: () => selectedWork && toggle(selectedWork, false), l: () => selectedWork && toggle(selectedWork, true),
    "[": () => attemptStep(-1), "]": () => attemptStep(1),
    n: () => openDispatch(), H: () => selectedWork && openDispatch({ work: selectedWork }),
    R: () => { const { w, a } = current(); if (w && a) openDispatch(["failed", "cancelled", "unknown"].includes(a.state) ? { work: w.id, from: a } : { from: a }); },
    X: () => void cancel(),
    c: () => dockInput.focus(), g: nextPending, t: toggleThoughts, "/": () => $("search").focus(),
    "\\": toggleInspector, "?": () => $<HTMLDialogElement>("help").showModal(),
    Escape: () => $("app").classList.remove("reading", "show-insp"),
  };
  const action = keys[e.key];
  if (action) { e.preventDefault(); action(); }
});

// --- Start --------------------------------------------------------------------------------

function watchBoard() {
  const conn = $("conn");
  let timer: Timer | undefined;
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
  // Keeps relative times fresh and recovers if a change notification was missed.
  setInterval(() => { if (!document.hidden) loadBoard().catch(toast); }, 20000);
}
start().catch(toast);
