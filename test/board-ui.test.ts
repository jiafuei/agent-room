import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  buildWorkTree,
  classifyArtifact,
  decodeUtf8Text,
  formatBytes,
  formatShortcutLabel,
  glyphs,
  isApplePlatform,
  isPointerOutsideRect,
  parseStartupUrl,
  projectName,
  projectPath,
  readOnlyWarning,
  resolveParentLineage,
  selectionUrl,
  shortenHome,
  sortPermissionOptions,
  stripPrompt,
  summarizeWorkspaceChanges,
  visibleWorks,
  type Pending,
  type Row,
} from "../web/board.ts";

const boardHtmlUrl = new URL("../web/board.html", import.meta.url);
const boardTsUrl = new URL("../web/board.ts", import.meta.url);

function makeRow(overrides: Partial<Row> & Pick<Row, "id" | "work">): Row {
  return {
    room: "room:12345678-abcd",
    target: "claude",
    goal: `Goal for ${overrides.id}`,
    state: "submitted",
    cwd: "/repo/app",
    parent: null,
    model: null,
    effort: null,
    permissions: "ask",
    resumable: 1,
    has_session: 1,
    started: "2026-12-22T09:00:00.000Z",
    updated: "2026-12-22T09:05:00.000Z",
    ...overrides,
  };
}

test("web/board.ts transpiles cleanly for browser with zero runtime module imports", async () => {
  const source = await Bun.file(boardTsUrl).text();
  const transpiled = new Bun.Transpiler({ loader: "ts", target: "browser" }).transformSync(source);
  assert.ok(transpiled.length > 1000);
  // /board.js is served standalone without bundling ../src/*; any leftover runtime import would 404 in the browser.
  assert.equal(/^\s*import\s/m.test(transpiled), false, "transpiled /board.js must not contain runtime import statements");

  // Importing the transpiled browser module in a non-DOM context must evaluate cleanly without throwing.
  const dataUrl = `data:text/javascript;base64,${Buffer.from(transpiled, "utf8").toString("base64")}`;
  const mod = await import(dataUrl);
  assert.equal(typeof mod.parseStartupUrl, "function");
  assert.equal(typeof mod.buildWorkTree, "function");
  assert.equal(typeof mod.sortPermissionOptions, "function");
  assert.equal(typeof mod.projectName, "function");
  assert.equal(typeof mod.summarizeWorkspaceChanges, "function");
});

test("web/board.html satisfies CSP, modal dialog accessibility, overscroll CSS, and DOM ID contracts", async () => {
  const html = await Bun.file(boardHtmlUrl).text();
  const tsSource = await Bun.file(boardTsUrl).text();

  const ids = new Set<string>();
  const scripts: { src?: string; type?: string; inlineText: string }[] = [];
  const inlineHandlers: string[] = [];
  const dialogs: {
    id: string;
    closedby: string | null;
    labelledBy: string | null;
    label: string | null;
    role: string | null;
    ariaModal: string | null;
    closeButtons: number;
  }[] = [];
  let styleText = "";
  let worktreeCheckbox: { id: string | null; name: string | null; type: string | null; inForm: boolean } | undefined;
  let worktreeLabelText = "";
  let inDispatchForm = false;

  const rewriter = new HTMLRewriter()
    .on("form#dispatch-form", {
      element(el) {
        inDispatchForm = true;
        el.onEndTag(() => {
          inDispatchForm = false;
        });
      },
    })
    .on("#worktree-field input#dispatch-worktree", {
      element(el) {
        worktreeCheckbox = {
          id: el.getAttribute("id"),
          name: el.getAttribute("name"),
          type: el.getAttribute("type"),
          inForm: inDispatchForm,
        };
      },
    })
    .on('#worktree-field label[for="dispatch-worktree"]', {
      text(chunk) {
        worktreeLabelText += chunk.text;
      },
    })
    .on("*", {
      element(el) {
        const id = el.getAttribute("id");
        if (id) ids.add(id);
        for (const [attr] of el.attributes) {
          if (attr.toLowerCase().startsWith("on")) inlineHandlers.push(`${el.tagName}[${attr}]`);
        }
      },
    })
    .on("style", {
      text(chunk) {
        styleText += chunk.text;
      },
    })
    .on("script", {
      element(el) {
        scripts.push({
          src: el.getAttribute("src") ?? undefined,
          type: el.getAttribute("type") ?? undefined,
          inlineText: "",
        });
      },
      text(chunk) {
        const current = scripts.at(-1);
        if (current) current.inlineText += chunk.text;
      },
    })
    .on("dialog", {
      element(el) {
        dialogs.push({
          id: el.getAttribute("id") ?? "",
          closedby: el.getAttribute("closedby"),
          labelledBy: el.getAttribute("aria-labelledby"),
          label: el.getAttribute("aria-label"),
          role: el.getAttribute("role"),
          ariaModal: el.getAttribute("aria-modal"),
          closeButtons: 0,
        });
      },
    })
    .on("dialog button.esc", {
      element(el) {
        const current = dialogs.at(-1);
        if (current && el.getAttribute("type") === "button" && (el.getAttribute("aria-label") ?? "").trim()) {
          current.closeButtons++;
        }
      },
    });

  await rewriter.transform(new Response(html)).text();

  // CSP script-src 'self' invariants: only external /board.js module, no inline scripts or on* attributes.
  assert.deepEqual(inlineHandlers, []);
  assert.deepEqual(scripts, [{ src: "/board.js", type: "module", inlineText: "" }]);

  // Modal <dialog> Modern Web Guidance invariants.
  assert.deepEqual(dialogs.map(d => d.id), ["dispatch", "palette", "help", "preview"]);
  for (const dlg of dialogs) {
    assert.equal(dlg.closedby, "any", `<dialog id="${dlg.id}"> must declare closedby="any"`);
    assert.equal(dlg.role, null, `<dialog id="${dlg.id}"> must not add redundant role="dialog"`);
    assert.equal(dlg.ariaModal, null, `<dialog id="${dlg.id}"> must not add redundant aria-modal`);
    assert.ok(Boolean(dlg.labelledBy || dlg.label), `<dialog id="${dlg.id}"> needs aria-labelledby or aria-label`);
    if (dlg.labelledBy) {
      assert.ok(ids.has(dlg.labelledBy), `<dialog id="${dlg.id}"> aria-labelledby="${dlg.labelledBy}" target missing`);
    }
    assert.ok(dlg.closeButtons >= 1, `<dialog id="${dlg.id}"> needs a visible type="button" .esc close button`);
  }

  // Modal overscroll containment CSS rules.
  assert.match(styleText, /dialog:modal\s*\{[^}]*overscroll-behavior:\s*contain/);
  assert.match(styleText, /dialog::backdrop\s*\{[^}]*overflow:\s*hidden/);
  assert.match(styleText, /dialog::backdrop\s*\{[^}]*overscroll-behavior:\s*contain/);

  // Dispatch dialog isolated Git worktree checkbox accessibility & FormData wiring.
  assert.deepEqual(worktreeCheckbox, {
    id: "dispatch-worktree",
    name: "worktree",
    type: "checkbox",
    inForm: true,
  });
  assert.equal(
    worktreeLabelText.replace(/\s+/g, " ").trim(),
    "Isolate in Git worktree (copies uncommitted files; keeps live checkout untouched)",
  );

  // Every $("id") / $<...>("id") lookup in web/board.ts must exist in web/board.html or be created via h(..., { id }).
  const dynamicIds = new Set([...tsSource.matchAll(/\bid:\s*"([^"]+)"/g)].map(m => m[1]!));
  const referencedIds = [...tsSource.matchAll(/\$(?:<[^>]+>)?\("([^"]+)"\)/g)].map(m => m[1]!);
  assert.ok(referencedIds.length >= 25);
  for (const refId of referencedIds) {
    assert.ok(
      ids.has(refId) || dynamicIds.has(refId),
      `web/board.ts references $("#${refId}") which is neither in web/board.html nor created dynamically`,
    );
  }
});

test("parseStartupUrl and selectionUrl handle ?cwd= prefill, #token stripping, and deep-link history", () => {
  const firstRun = parseStartupUrl(
    "http://127.0.0.1:47198/?cwd=%2Fhome%2Fdev%2Fproject#board-secret",
    ["/older/repo", "/home/dev/project"],
    "work:fallback",
  );
  assert.equal(firstRun.hashToken, "board-secret");
  assert.equal(firstRun.cwd, "/home/dev/project");
  assert.deepEqual(firstRun.dirs, ["/home/dev/project", "/older/repo"]);
  assert.equal(firstRun.work, "work:fallback");
  assert.equal(firstRun.attempt, undefined);
  assert.equal(firstRun.cleanRelativeUrl, "/");
  assert.equal(firstRun.changed, true);

  // Deep-link ?work=&attempt= survives #hash and ?cwd= stripping and overrides localStorage fallback.
  const deepLink = parseStartupUrl(
    "http://127.0.0.1:47198/?cwd=%2Fsrv%2Fapi&work=work%3A42&attempt=att%3A99#tok",
    [],
    "work:stale",
  );
  assert.equal(deepLink.work, "work:42");
  assert.equal(deepLink.attempt, "att:99");
  assert.equal(deepLink.cleanRelativeUrl, "/?work=work%3A42&attempt=att%3A99");
  assert.equal(deepLink.changed, true);

  // Clean deep-link without hash or cwd needs no history replacement.
  const clean = parseStartupUrl("http://127.0.0.1:47198/?work=work%3A1&attempt=att%3A2", ["/a"], null);
  assert.equal(clean.changed, false);
  assert.equal(clean.work, "work:1");
  assert.equal(clean.attempt, "att:2");

  // selectionUrl updates and clears query params cleanly.
  assert.equal(
    selectionUrl("http://127.0.0.1:47198/", "work:abc", "att:123"),
    "/?work=work%3Aabc&attempt=att%3A123",
  );
  assert.equal(
    selectionUrl("http://127.0.0.1:47198/?work=work%3Aabc&attempt=att%3A123", "work:def"),
    "/?work=work%3Adef",
  );
  assert.equal(
    selectionUrl("http://127.0.0.1:47198/?work=work%3Aabc&attempt=att%3A123", undefined, undefined),
    "/",
  );
});

test("buildWorkTree, visibleWorks, and resolveParentLineage handle lineage, rollups, and archiving filters", () => {
  // /board returns rows ordered newest-first (ORDER BY rowid DESC).
  const parentA2 = makeRow({
    id: "att:p2", work: "work:parent", target: "codex", goal: "Ship feature",
    state: "waiting_on_child", updated: "2026-12-22T10:10:00.000Z", mcps: ["github"],
  });
  const parentA1 = makeRow({
    id: "att:p1", work: "work:parent", target: "claude", goal: "Draft plan",
    state: "submitted", updated: "2026-12-22T10:00:00.000Z",
  });
  const childA1 = makeRow({
    id: "att:c1", work: "work:child", target: "agy", goal: "Audit SQL migrations",
    parent: "att:p1", state: "running", updated: "2026-12-22T10:12:00.000Z",
  });
  const archivedDone = makeRow({
    id: "att:arch", work: "work:archived", target: "claude", goal: "Old refactor",
    state: "submitted", updated: "2026-12-22T08:00:00.000Z",
  });
  const orphanChild = makeRow({
    id: "att:orphan", work: "work:orphan", target: "claude", goal: "Subtask with evicted parent",
    parent: "att:evicted", state: "idle", updated: "2026-12-22T09:30:00.000Z",
  });

  const pending: Pending[] = [
    { id: "int:1", attempt: "att:c1", work: "work:child", kind: "question", question: "Which schema?", details: {} },
  ];
  const archivedSet = new Set(["work:archived"]);
  const { works, roots, attemptWork } = buildWorkTree(
    [childA1, parentA2, parentA1, orphanChild, archivedDone],
    pending,
    archivedSet,
  );

  const parentWork = works.get("work:parent")!;
  const childWork = works.get("work:child")!;
  const orphanWork = works.get("work:orphan")!;
  const archWork = works.get("work:archived")!;

  // Attempts within a work are chronological (#1 oldest -> latest newest).
  assert.deepEqual(parentWork.attempts.map(a => a.id), ["att:p1", "att:p2"]);
  assert.equal(parentWork.latest.id, "att:p2");
  // Pending question on child rolls needs_input up to parent root.
  assert.equal(childWork.rolled, "needs_input");
  assert.equal(parentWork.rolled, "needs_input");
  // Evicted parent is marked orphanedParent, not user-archived.
  assert.equal(orphanWork.orphanedParent, true);
  assert.equal(orphanWork.archived, false);
  assert.equal(archWork.archived, true);

  // Parent lineage resolves to the exact parent attempt (att:p1) that delegated childWork.
  const lineage = resolveParentLineage(childWork, childA1, [childA1, parentA2, parentA1], works, attemptWork);
  assert.equal(lineage?.parentWork.id, "work:parent");
  assert.equal(lineage?.parentAttempt.id, "att:p1");
  assert.equal(resolveParentLineage(orphanWork, orphanChild, [orphanChild], works, attemptWork), undefined);

  // Archived work is hidden from all/active/done when not searching, shown in archived filter and search.
  const idsIn = (f: string, q = "", collapsed = new Set<string>()) =>
    visibleWorks(roots, f, q, collapsed).map(([w]) => w.id);

  assert.deepEqual(idsIn("all"), ["work:parent", "work:child", "work:orphan"]);
  assert.deepEqual(idsIn("all", "", new Set(["work:parent"])), ["work:parent", "work:orphan"]);
  assert.deepEqual(idsIn("active"), ["work:parent", "work:child"]);
  assert.deepEqual(idsIn("done"), ["work:orphan"]);
  assert.deepEqual(idsIn("archived"), ["work:archived"]);
  assert.deepEqual(idsIn("all", "old refactor"), ["work:archived"]);
  assert.deepEqual(idsIn("all", "github"), ["work:parent"]);
  assert.deepEqual(idsIn("all", "migrations", new Set(["work:parent"])), ["work:parent", "work:child"]);
});

test("artifact classification and strict UTF-8 / binary detection", () => {
  assert.equal(classifyArtifact("screenshot.PNG"), "image");
  assert.equal(classifyArtifact("diagram.webp"), "image");
  assert.equal(classifyArtifact("notes/summary.md"), "markdown");
  assert.equal(classifyArtifact("changes.diff"), "text");
  assert.equal(classifyArtifact("src/board.ts"), "text");
  assert.equal(classifyArtifact("Dockerfile"), "text");
  assert.equal(classifyArtifact("archive.tar.gz"), "unknown");

  const validBytes = new TextEncoder().encode("Hello 🚀 — diff line\n+added\n");
  assert.equal(decodeUtf8Text(validBytes), "Hello 🚀 — diff line\n+added\n");

  // NUL byte indicates binary payload even if otherwise ASCII.
  assert.equal(decodeUtf8Text(new Uint8Array([0x68, 0x69, 0x00, 0x7a])), null);
  // Invalid UTF-8 sequence is rejected by fatal TextDecoder.
  assert.equal(decodeUtf8Text(new Uint8Array([0xff, 0xfe, 0xfd])), null);

  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2 KB");
  assert.equal(formatBytes(2 * 1024 * 1024), "2.0 MB");
});

test("ergonomic helpers: idle label, read-only warning, platform shortcuts, outside rect, stripPrompt", () => {
  assert.equal(glyphs.idle[2], "Idle · unsubmitted");

  assert.equal(
    readOnlyWarning("agy", "read_only"),
    "Note: agy refuses shell commands in read-only mode, but can still edit files without asking — or enable Git worktree isolation.",
  );
  assert.equal(
    readOnlyWarning("openclaw", "read_only", false),
    "Note: openclaw refuses shell commands in read-only mode, but can still edit files without asking — or enable Git worktree isolation.",
  );
  assert.equal(
    readOnlyWarning("agy", "read_only", true),
    "Isolated Git worktree enabled: live project directory stays untouched.",
  );
  assert.equal(
    readOnlyWarning("openclaw", "read_only", true),
    "Isolated Git worktree enabled: live project directory stays untouched.",
  );
  assert.equal(readOnlyWarning("agy", "ask", true), null);
  assert.equal(readOnlyWarning("claude", "read_only", true), null);

  assert.equal(isApplePlatform({ platform: "MacIntel" }), true);
  assert.equal(isApplePlatform({ userAgentData: { platform: "macOS" } }), true);
  assert.equal(isApplePlatform({ platform: "Linux x86_64" }), false);

  assert.equal(formatShortcutLabel("⌘K", true), "⌘K");
  assert.equal(formatShortcutLabel("⌘K", false), "Ctrl+K");
  assert.equal(formatShortcutLabel("⌘↵", false), "Ctrl+↵");
  assert.equal(formatShortcutLabel("⌘", false), "Ctrl");
  assert.equal(formatShortcutLabel("⇧E", false), "⇧E");

  const rect = { left: 100, top: 50, right: 500, bottom: 350 };
  assert.equal(isPointerOutsideRect({ clientX: 250, clientY: 200 }, rect), false);
  assert.equal(isPointerOutsideRect({ clientX: 100, clientY: 50 }, rect), false);
  assert.equal(isPointerOutsideRect({ clientX: 99, clientY: 200 }, rect), true);
  assert.equal(isPointerOutsideRect({ clientX: 250, clientY: 351 }, rect), true);

  const [goalOnly, trailer] = stripPrompt("Fix bug\n\nYour Agent Room assignment is work:123 (att:1)");
  assert.equal(goalOnly, "Fix bug");
  assert.match(trailer, /Your Agent Room assignment is/);
});

test("worktree lineage display, search matching, workspace diff summary, and multi-option permission sorting", () => {
  const isolatedRow = makeRow({
    id: "att:wt1",
    work: "work:wt",
    cwd: "/home/dev/.agent-room/worktrees/88f3c12a-9b10-4d0c-9f00-112233445566",
    source_cwd: "/home/dev/git/agent-room",
  });
  const directRow = makeRow({
    id: "att:dir1",
    work: "work:dir",
    cwd: "/home/dev/git/service-api",
    source_cwd: null,
  });

  // Worktree tasks surface real source repo path/name rather than internal worktree UUID directory.
  assert.equal(projectPath(isolatedRow), "/home/dev/git/agent-room");
  assert.equal(projectName(isolatedRow), "agent-room");
  assert.equal(shortenHome(projectPath(isolatedRow)), "~/git/agent-room");
  assert.equal(projectPath(directRow), "/home/dev/git/service-api");
  assert.equal(projectName(directRow), "service-api");

  // Search filter matches source_cwd even when cwd is an isolated worktree UUID directory.
  const { roots } = buildWorkTree([isolatedRow, directRow], [], new Set());
  assert.deepEqual(
    visibleWorks(roots, "all", "agent-room", new Set()).map(([w]) => w.id),
    ["work:wt"],
  );

  // Submission workspace change summaries handle empty, diff_stat + untracked, and untracked-only payloads.
  assert.equal(summarizeWorkspaceChanges(undefined), null);
  assert.equal(summarizeWorkspaceChanges({ isolated: true, modified: [] }), null);

  const singleUntracked = summarizeWorkspaceChanges({
    isolated: true,
    modified: ["test/new-flow.test.ts"],
    diff_stat: "",
  });
  assert.deepEqual(singleUntracked, {
    label: "1 changed file in isolated worktree",
    detail: "test/new-flow.test.ts",
  });

  const mixedDiff = summarizeWorkspaceChanges({
    isolated: true,
    modified: ["web/board.ts", "test/new-flow.test.ts"],
    diff_stat: " web/board.ts | 14 +++++++++++---\n 1 file changed, 11 insertions(+), 3 deletions(-)",
  });
  assert.equal(mixedDiff?.label, "2 changed files in isolated worktree");
  assert.match(mixedDiff?.detail ?? "", /web\/board\.ts \| 14/);
  assert.match(mixedDiff?.detail ?? "", /Added \/ untracked:\ntest\/new-flow\.test\.ts/);

  // Multi-option permission sorting: unknown/missing kinds fall back to 99 (never -1 before allow_once),
  // multiple allow_always options preserve order with standard .btn, only first allow_once gets .primary,
  // and reject* options get .danger.
  const sorted = sortPermissionOptions([
    { optionId: "mystery", name: "Ask supervisor", kind: "custom_escalate" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
    { optionId: "allow_tool", name: "Always allow Edit", kind: "allow_always" },
    { optionId: "allow_all", name: "Allow all tools for this attempt", kind: "allow_always" },
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "allow_alt", name: "Allow once (alt)", kind: "allow_once" },
    { optionId: "untyped", name: "Untyped fallback" },
    { optionId: "ban", name: "Always deny", kind: "reject_always" },
  ]);

  assert.deepEqual(
    sorted.map(o => [o.optionId, o.buttonClass]),
    [
      ["allow", "btn primary"],
      ["allow_alt", "btn"],
      ["allow_tool", "btn"],
      ["allow_all", "btn"],
      ["deny", "btn danger"],
      ["ban", "btn danger"],
      ["mystery", "btn"],
      ["untyped", "btn"],
    ],
  );
});
