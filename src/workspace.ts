import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve, isAbsolute, relative, basename, dirname, extname } from "node:path";
import { realpath, mkdir, readFile, rename, writeFile, copyFile, rm, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { HttpError, type Artifact } from "./api.ts";
import { newId } from "./storage.ts";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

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

export function artifactMime(filename: string): string {
  const ext = extname(filename).toLowerCase();
  if (IMAGE_MIMES[ext]) return IMAGE_MIMES[ext]!;
  if (TEXT_EXTS.has(ext)) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !(rel === ".." || rel.startsWith("../") || isAbsolute(rel));
}

function inside(root: string, path: string) {
  if (!isInside(root, path)) throw new HttpError(400, `Path is outside the workspace: ${path}`);
}

export async function attach(home: string, cwd: string, paths: string[]): Promise<Artifact[]> {
  const refs: Artifact[] = [];
  if (!paths.length) return refs;
  const dir = join(home, "blobs");
  await mkdir(dir, { recursive: true });
  const realCwd = await realpath(cwd);
  for (const name of paths) {
    let file: string;
    try {
      file = await realpath(resolve(realCwd, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new HttpError(400, `Attachment file not found: ${name}`);
      throw error;
    }
    inside(realCwd, file);
    const bytes = await readFile(file);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const id = newId("artifact");
    const part = join(dir, id);
    await writeFile(part, bytes);
    await rename(part, join(dir, digest));
    const filename = basename(file);
    refs.push({ id, filename, digest, size: bytes.length });
  }
  return refs;
}

async function applyBinaryPatch(wtRoot: string, patchBytes: Buffer): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn("git", ["-C", wtRoot, "apply", "--whitespace=nowarn"], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", rejectPromise);
    child.on("close", code => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`git apply failed (${code}): ${stderr.trim()}`));
    });
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") rejectPromise(err);
    });
    child.stdin.end(patchBytes);
  });
}

export async function prepareWorktree(home: string, sourceCwd: string, workId: string): Promise<{ cwd: string; root: string }> {
  let realTop: string;
  let prefix: string;
  try {
    const [topRes, prefixRes] = await Promise.all([
      execFileAsync("git", ["-C", sourceCwd, "rev-parse", "--show-toplevel"]),
      execFileAsync("git", ["-C", sourceCwd, "rev-parse", "--show-prefix"]),
      execFileAsync("git", ["-C", sourceCwd, "rev-parse", "--verify", "HEAD"]),
    ]);
    realTop = await realpath(topRes.stdout.trim());
    prefix = prefixRes.stdout.replace(/[\r\n]+$/, "").replace(/\/+$/, "");
  } catch {
    throw new HttpError(400, "worktree: true requires a Git repository with at least one commit");
  }

  const worktreesDir = join(home, "worktrees");
  await mkdir(worktreesDir, { recursive: true });
  const realWorktreesDir = await realpath(worktreesDir);
  const wtRoot = join(realWorktreesDir, workId.replace(/^work:/, ""));
  if (existsSync(wtRoot)) await removeWorktree(home, wtRoot, realTop).catch(() => {});

  await execFileAsync("git", ["-C", realTop, "worktree", "add", "--detach", wtRoot, "HEAD"]);
  try {
    const { stdout: diffBytes } = await execFileAsync("git", ["-C", realTop, "diff", "--binary", "HEAD"], {
      encoding: "buffer",
      maxBuffer: GIT_MAX_BUFFER,
    });
    if (diffBytes.length > 0) {
      await applyBinaryPatch(wtRoot, diffBytes);
    }
    const { stdout: untrackedBytes } = await execFileAsync(
      "git",
      ["-C", realTop, "ls-files", "--others", "--exclude-standard", "-z"],
      { encoding: "buffer", maxBuffer: GIT_MAX_BUFFER },
    );
    const untracked = untrackedBytes.toString("utf8").split("\0").filter(Boolean);
    for (const relPath of untracked) {
      const srcPath = join(realTop, relPath);
      const resolvedSrc = await realpath(srcPath).catch(() => null);
      if (!resolvedSrc || !isInside(realTop, resolvedSrc)) continue;
      const st = await stat(resolvedSrc).catch(() => null);
      if (!st || !st.isFile()) continue;
      const dstPath = join(wtRoot, relPath);
      await mkdir(dirname(dstPath), { recursive: true });
      await copyFile(resolvedSrc, dstPath);
    }
    const resolvedWtRoot = await realpath(wtRoot);
    return { cwd: prefix ? join(resolvedWtRoot, prefix) : resolvedWtRoot, root: resolvedWtRoot };
  } catch (error) {
    await removeWorktree(home, wtRoot, realTop).catch(() => {});
    throw error;
  }
}

export async function worktreeStatus(cwd: string): Promise<{ modified: string[]; diff_stat: string }> {
  const [statusRes, diffRes] = await Promise.all([
    execFileAsync("git", ["-c", "core.quotepath=false", "-C", cwd, "status", "--porcelain"], { maxBuffer: GIT_MAX_BUFFER }),
    execFileAsync("git", ["-C", cwd, "diff", "--stat", "HEAD"], { maxBuffer: GIT_MAX_BUFFER }),
  ]);
  const modified = statusRes.stdout
    .split("\n")
    .filter(line => line.length > 3)
    .map(line => {
      const raw = line.slice(3).replace(/\r$/, "");
      return raw.includes(" -> ") ? raw.split(" -> ").pop()! : raw;
    });
  return { modified, diff_stat: diffRes.stdout.trim() };
}

export async function removeWorktree(home: string, worktreeCwd: string, sourceCwd: string): Promise<void> {
  const rawBase = resolve(home, "worktrees");
  const worktreesBase = existsSync(rawBase) ? await realpath(rawBase) : rawBase;
  const targetPath = existsSync(worktreeCwd) ? await realpath(worktreeCwd) : resolve(worktreeCwd);
  inside(worktreesBase, targetPath);
  const rel = relative(worktreesBase, targetPath);
  if (!rel) throw new HttpError(400, `Invalid worktree path: ${worktreeCwd}`);
  const wtRoot = join(worktreesBase, rel.split(/[\\/]/)[0]!);
  try {
    await execFileAsync("git", ["-C", sourceCwd, "worktree", "remove", "--force", wtRoot]);
  } catch {
    await rm(wtRoot, { recursive: true, force: true });
    await execFileAsync("git", ["-C", sourceCwd, "worktree", "prune"]).catch(() => {});
  }
  if (existsSync(wtRoot)) {
    await rm(wtRoot, { recursive: true, force: true });
    await execFileAsync("git", ["-C", sourceCwd, "worktree", "prune"]).catch(() => {});
  }
}
