import { createHash } from "node:crypto";
import { join, resolve, isAbsolute, relative, basename } from "node:path";
import { realpath, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { Artifact } from "./api.ts";
import { newId } from "./storage.ts";

function inside(root: string, path: string) {
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`Path is outside the workspace: ${path}`);
}
export async function attach(home: string, cwd: string, paths: string[]): Promise<Artifact[]> {
  const refs: Artifact[] = [];
  if (!paths.length) return refs;
  const dir = join(home, "blobs");
  await mkdir(dir, { recursive: true });
  for (const name of paths) {
    const file = await realpath(resolve(cwd, name));
    inside(await realpath(cwd), file);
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
