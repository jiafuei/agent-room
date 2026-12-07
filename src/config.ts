import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

export const home = resolve(process.env.AGENT_ROOM_HOME ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "agent-room"));
export const port = Number(process.env.AGENT_ROOM_PORT ?? 47198);
export const origin = `http://127.0.0.1:${port}`;
export const tokenPath = join(home, "token");
export const profile = z.object({
  driver: z.enum(["acp", "claude"]).default("acp"),
  command: z.string(), args: z.array(z.string()).default([]),
  authMethod: z.string().optional(), mcp: z.enum(["http", "stdio", "none"]).default("http"),
  model: z.string().optional(), effort: z.string().optional(),
  // Environment for every launch of this harness.
  env: z.record(z.string(), z.string()).default({}),
  // Environment for read-only attempts that makes the harness ask before writing, so Room can refuse.
  readOnlyEnv: z.record(z.string(), z.string()).default({}),
});
export type Profile = z.infer<typeof profile>;
export function profiles(): Record<string, Profile> {
  const file = join(home, "profiles.json");
  const builtIn: Record<string, Partial<Profile>> = {
    agy: { command: "agy", args: ["acp", "--process-per-session"] },
    opencode: { command: "opencode", args: ["acp"],
      readOnlyEnv: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { edit: "deny", bash: "deny" } }) } },
    claude: { command: "claude", driver: "claude" },
    cursor: { command: "agent", args: ["acp"], authMethod: "cursor_login", mcp: "stdio" },
    openclaw: { command: "openclaw", args: ["acp"], mcp: "none" },
  };
  // profiles.json can add a profile or override fields of a built-in one, such as its default model.
  const custom: Record<string, Partial<Profile>> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  for (const [name, fields] of Object.entries(custom)) builtIn[name] = { ...builtIn[name], ...fields };
  return z.record(z.string(), profile).parse(builtIn);
}
export function installed(command: string) {
  return Bun.which(command) !== null;
}
