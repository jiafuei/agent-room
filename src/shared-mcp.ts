import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { Client, SSEClientTransport, StreamableHTTPClientTransport, type CallToolRequest } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Server } from "@modelcontextprotocol/server";
import { HttpError } from "./api.ts";
import { home, origin } from "./config.ts";

type Definition = {
  type?: string; command?: string | string[]; args?: string[]; cwd?: string;
  url?: string; serverUrl?: string; headers?: Record<string, string>;
  env?: Record<string, string>; environment?: Record<string, string>;
  disabled?: boolean; enabledTools?: string[]; disabledTools?: string[];
  protocol?: "auto" | "legacy" | "2026-07-28"; authProviderType?: string;
};
type Manifest = {
  mcpServers?: Record<string, Definition>; mcp?: { servers?: Record<string, Definition> };
  projects?: Record<string, { mcpServers?: Record<string, Definition> }>;
};
type Source = { definition: Definition; directory: string };

type ConnectionEntry = { source: Source; lastUsed: number; promise: Promise<Upstream> };

function defaultFiles() {
  const user = homedir();
  const config = process.env.XDG_CONFIG_HOME ?? join(user, ".config");
  const openCode = process.env.OPENCODE_CONFIG_DIR ?? join(config, "opencode");
  const codexHome = process.env.CODEX_HOME ?? join(user, ".codex");
  return [
    join(user, ".cursor/mcp.json"), join(config, "Claude/claude_desktop_config.json"),
    ...(process.platform === "darwin" ? [join(user, "Library/Application Support/Claude/claude_desktop_config.json")] : []),
    process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : join(user, ".claude.json"),
    join(codexHome, "config.toml"),
    join(user, ".gemini/config/mcp_config.json"),
    join(openCode, "opencode.json"), join(openCode, "opencode.jsonc"),
    ...(process.env.OPENCODE_CONFIG ? [process.env.OPENCODE_CONFIG] : []),
    join(home, "mcp.json"),
  ].filter(file => existsSync(file));
}

function expand(value: string) {
  return value.replace(/\{env:([\w]+)\}|\$\{([\w]+)\}/g, (_, a, b) => {
    const name = a ?? b;
    if (process.env[name] === undefined) throw new Error(`Set ${name} in the agent-room serve environment`);
    return process.env[name]!;
  });
}
function values(record: Record<string, string> = {}) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, expand(value)]));
}

function projectFiles(directory: string) {
  return [".mcp.json", ".cursor/mcp.json", ".codex/config.toml", ".agents/mcp_config.json", "opencode.json", "opencode.jsonc",
    ".opencode/opencode.json", ".opencode/opencode.jsonc"].map(name => join(directory, name)).filter(file => existsSync(file));
}

function parseManifest(path: string, text: string): Manifest {
  if (!text) return {};
  if (!path.endsWith(".toml")) return Bun.JSONC.parse(text) as Manifest;
  const raw = Bun.TOML.parse(text) as { mcp_servers?: Record<string, Record<string, unknown>> };
  if (!raw.mcp_servers || typeof raw.mcp_servers !== "object") return {};
  const mcpServers: Record<string, Definition> = {};
  for (const [name, s] of Object.entries(raw.mcp_servers)) {
    if (!s || typeof s !== "object") continue;
    const headers: Record<string, string> = {};
    if (s.http_headers && typeof s.http_headers === "object") {
      for (const [k, v] of Object.entries(s.http_headers as Record<string, unknown>)) if (typeof v === "string") headers[k] = v;
    }
    if (s.env_http_headers && typeof s.env_http_headers === "object") {
      for (const [k, v] of Object.entries(s.env_http_headers as Record<string, unknown>)) if (typeof v === "string") headers[k] = `\${${v}}`;
    }
    if (typeof s.bearer_token_env_var === "string" && s.bearer_token_env_var) {
      headers.Authorization = `Bearer \${${s.bearer_token_env_var}}`;
    }
    mcpServers[name] = {
      ...(typeof s.command === "string" || Array.isArray(s.command) ? { command: s.command as string | string[] } : {}),
      ...(Array.isArray(s.args) ? { args: s.args.map(String) } : {}),
      ...(typeof s.cwd === "string" ? { cwd: s.cwd } : {}),
      ...(typeof s.url === "string" ? { url: s.url } : {}),
      ...(s.env && typeof s.env === "object" ? { env: Object.fromEntries(Object.entries(s.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])) } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(s.enabled === false || s.disabled === true ? { disabled: true } : {}),
      ...(Array.isArray(s.enabled_tools) ? { enabledTools: s.enabled_tools.map(String) } : {}),
      ...(Array.isArray(s.disabled_tools) ? { disabledTools: s.disabled_tools.map(String) } : {}),
    };
  }
  return { mcpServers };
}

function isSelf(name: string, definition: Definition, directory: string) {
  const command = Array.isArray(definition.command) ? definition.command : [definition.command, ...definition.args ?? []];
  const tool = command.indexOf("mcp");
  const url = (definition.url ?? definition.serverUrl)?.split(/[?#]/, 1)[0];
  return name === "agent_room" || url === `${origin}/mcp` || url?.startsWith(`${origin}/mcp/`) ||
    (tool > 0 && (resolve(directory, command[tool - 1]!) === process.argv[1] || basename(command[tool - 1]!) === "agent-room"));
}

// One upstream client belongs to the daemon, never to the frontend that made the call.
export class SharedMcp {
  private connections = new Map<string, Map<string, ConnectionEntry>>();
  private roomDirs = new Map<string, string>();
  private reaper?: Timer;
  constructor(private db: Database, private isRoomActive: (room: string) => boolean = () => false) {
    const idleMs = Number(process.env.AGENT_ROOM_MCP_IDLE_MS ?? 30 * 60_000);
    if (idleMs > 0) {
      this.reaper = setInterval(() => this.reap(idleMs), Math.min(60_000, Math.max(50, Math.floor(idleMs / 2))));
      this.reaper.unref?.();
    }
  }

  private configEntries(projectDir?: string) {
    const baseFiles = process.env.AGENT_ROOM_MCP_CONFIG?.split(delimiter).filter(Boolean) ?? defaultFiles();
    const projFiles = !process.env.AGENT_ROOM_MCP_CONFIG && projectDir && existsSync(projectDir) ? projectFiles(projectDir) : [];
    const sharedFiles = this.db.query<{ path: string }, []>("SELECT path FROM mcp_sources ORDER BY rowid").all()
      .map(s => s.path).filter(path => existsSync(path));
    return [
      ...baseFiles.map(path => ({ path, directory: projectDir ?? process.cwd() })),
      ...projFiles.map(path => ({ path, directory: projectDir! })),
      ...sharedFiles.map(path => ({ path, directory: dirname(path) })),
    ];
  }

  sourcesFor(projectDir?: string): Map<string, Source> {
    const sources = new Map<string, Source>();
    const seen = new Set<string>();
    for (const { path, directory } of this.configEntries(projectDir)) {
      if (seen.has(path)) continue;
      seen.add(path);
      let manifest: Manifest;
      try {
        const text = readFileSync(path, "utf8").trim();
        // AGY creates an empty file when it has no configured servers.
        manifest = parseManifest(path, text);
      } catch (error) {
        console.error(`Ignoring unreadable MCP config ${path}: ${error instanceof Error ? error.message : error}`);
        continue;
      }
      const definitions = manifest.mcp?.servers ?? manifest.mcpServers;
      const local = projectDir ? manifest.projects?.[projectDir]?.mcpServers : undefined;
      for (const [name, definition] of Object.entries({ ...definitions, ...local })) {
        if (isSelf(name, definition, directory)) continue;
        if (definition.disabled) sources.delete(name);
        else sources.set(name, { definition, directory });
      }
    }
    return sources;
  }

  bindRoomDir(room: string, dir?: string) {
    if (dir && isAbsolute(dir)) this.roomDirs.set(room, dir);
  }

  refresh(file?: string, projectDir?: string) {
    if (file) {
      if (!isAbsolute(file)) throw new HttpError(400, "Specify the absolute path to the MCP config");
      const text = readFileSync(file, "utf8").trim();
      const manifest = parseManifest(file, text);
      const definitions = manifest.mcp?.servers ?? manifest.mcpServers;
      const local = projectDir ? manifest.projects?.[projectDir]?.mcpServers : undefined;
      if (!definitions && !local) throw new HttpError(400, `No mcp.servers or mcpServers in ${file}`);
      this.db.prepare("INSERT OR IGNORE INTO mcp_sources(path) VALUES (?)").run(file);
    }
    const cache = new Map<string | undefined, Map<string, Source>>();
    const resolveFor = (dir?: string) => {
      let map = cache.get(dir);
      if (!map) cache.set(dir, map = this.sourcesFor(dir));
      return map;
    };
    for (const [name, rooms] of this.connections) {
      for (const [room, entry] of rooms) {
        const next = resolveFor(this.roomDirs.get(room)).get(name);
        if (isDeepStrictEqual(entry.source, next)) continue;
        rooms.delete(room);
        void entry.promise.then(upstream => upstream.client.close(), () => {});
      }
      if (!rooms.size) this.connections.delete(name);
    }
    return [...resolveFor(projectDir).keys()];
  }

  get(room: string, name: string, projectDir?: string) {
    if (projectDir) this.bindRoomDir(room, projectDir);
    const source = this.sourcesFor(this.roomDirs.get(room)).get(name);
    if (!source) throw new HttpError(404, `Unknown shared MCP server: ${name}`);
    let rooms = this.connections.get(name);
    if (!rooms) this.connections.set(name, rooms = new Map());
    let entry = rooms.get(room);
    if (entry && !isDeepStrictEqual(entry.source, source)) {
      rooms.delete(room);
      void entry.promise.then(upstream => upstream.client.close(), () => {});
      entry = undefined;
    }
    if (entry) {
      entry.lastUsed = Date.now();
      return entry.promise;
    }
    const created: ConnectionEntry = { source, lastUsed: Date.now(), promise: undefined as unknown as Promise<Upstream> };
    const touch = () => { created.lastUsed = Date.now(); };
    created.promise = this.connect(source, touch);
    rooms.set(room, created);
    const forget = () => { if (rooms.get(room) === created) rooms.delete(room); };
    void created.promise.then(({ client }) => { client.onclose = forget; }, forget);
    return created.promise;
  }

  private reap(idleMs: number) {
    const now = Date.now();
    for (const [name, rooms] of this.connections) {
      for (const [room, entry] of rooms) {
        if (now - entry.lastUsed < idleMs || this.isRoomActive(room)) continue;
        rooms.delete(room);
        void entry.promise.then(upstream => upstream.client.close(), () => {});
      }
      if (!rooms.size) this.connections.delete(name);
    }
  }

  stats() {
    let connections = 0;
    for (const rooms of this.connections.values()) connections += rooms.size;
    return { connections, servers: [...this.connections.keys()] };
  }

  private async connect({ definition: def, directory }: Source, onActivity?: () => void): Promise<Upstream> {
    if (def.authProviderType) throw new Error(`Authentication provider ${def.authProviderType} requires the originating harness`);
    const mode = def.protocol === "2026-07-28" ? { pin: def.protocol } : def.protocol ?? "auto";
    const client = new Client({ name: "agent-room", version: "0.1.0" }, { versionNegotiation: { mode } });
    let transport;
    if (def.command) {
      const [command, ...args] = Array.isArray(def.command) ? def.command : [def.command, ...def.args ?? []];
      const cwd = expand(def.cwd ?? ".");
      transport = new StdioClientTransport({ command: expand(command), args: args.map(expand),
        cwd: cwd.startsWith("~/") || cwd === "~" ? resolve(homedir(), cwd.slice(2)) : resolve(directory, cwd),
        env: { ...process.env as Record<string, string>, ...values(def.environment ?? def.env) } });
    } else {
      const url = def.serverUrl ?? def.url;
      if (!url) throw new Error("MCP config must specify a command or a server URL");
      const endpoint = new URL(expand(url));
      const options = { requestInit: { headers: values(def.headers) } };
      transport = def.type === "sse" ? new SSEClientTransport(endpoint, options) : new StreamableHTTPClientTransport(endpoint, options);
    }
    try {
      await client.connect(transport);
      return new Upstream(client, def, onActivity);
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async close() {
    if (this.reaper) clearInterval(this.reaper);
    const connections = [...this.connections.values()].flatMap(rooms => [...rooms.values()]);
    this.connections.clear();
    await Promise.all(connections.map(entry => entry.promise.then(upstream => upstream.client.close(), () => {})));
  }
}

export class Upstream {
  constructor(readonly client: Client, private definition: Definition = {}, private onActivity?: () => void) {}

  private visible(name: string) {
    const { enabledTools, disabledTools } = this.definition;
    return (!enabledTools?.length || enabledTools.includes(name)) && !disabledTools?.includes(name);
  }
  async tools(params?: { cursor?: string }, signal?: AbortSignal) {
    this.onActivity?.();
    const result = await this.client.listTools(params, { signal, cacheMode: "refresh" });
    return { ...result, tools: result.tools.filter(tool => this.visible(tool.name)) };
  }
  call(params: Pick<CallToolRequest["params"], "name" | "arguments">, signal: AbortSignal) {
    this.onActivity?.();
    if (!this.visible(params.name)) throw new Error(`Tool ${params.name} is disabled`);
    return this.client.callTool({ name: params.name, arguments: params.arguments }, { signal });
  }
  async catalog(signal: AbortSignal) {
    this.onActivity?.();
    const c = this.client;
    const [tools, prompts, resources, templates] = await Promise.all([
      this.tools(undefined, signal), c.listPrompts({}, { signal }),
      c.listResources({}, { signal }), c.listResourceTemplates({}, { signal }),
    ]);
    return { instructions: c.getInstructions(), tools: tools.tools, prompts: prompts.prompts,
      resources: resources.resources, resourceTemplates: templates.resourceTemplates };
  }

  // Each downstream gets its own protocol handshake, not its own upstream session.
  proxy(name: string) {
    const c = this.client, caps = c.getServerCapabilities()!;
    const touch = () => this.onActivity?.();
    const server = new Server({ name, version: "0.1.0" }, { instructions: c.getInstructions(), capabilities: {
      ...(caps.tools && { tools: {} }), ...(caps.prompts && { prompts: {} }),
      ...(caps.resources && { resources: {} }), ...(caps.completions && { completions: {} }),
    } });
    if (caps.tools) {
      server.setRequestHandler("tools/list", (req, ctx) => this.tools(req.params, ctx.mcpReq.signal));
      server.setRequestHandler("tools/call", (req, ctx) => this.call(req.params, ctx.mcpReq.signal));
    }
    if (caps.prompts) {
      server.setRequestHandler("prompts/list", (req, ctx) => { touch(); return c.listPrompts(req.params, { signal: ctx.mcpReq.signal }); });
      server.setRequestHandler("prompts/get", (req, ctx) => { touch(); return c.getPrompt({ name: req.params.name, arguments: req.params.arguments }, { signal: ctx.mcpReq.signal }); });
    }
    if (caps.resources) {
      server.setRequestHandler("resources/list", (req, ctx) => { touch(); return c.listResources(req.params, { signal: ctx.mcpReq.signal }); });
      server.setRequestHandler("resources/templates/list", (req, ctx) => { touch(); return c.listResourceTemplates(req.params, { signal: ctx.mcpReq.signal }); });
      server.setRequestHandler("resources/read", (req, ctx) => { touch(); return c.readResource({ uri: req.params.uri }, { signal: ctx.mcpReq.signal }); });
    }
    if (caps.completions) server.setRequestHandler("completion/complete", (req, ctx) => { touch(); return c.complete(req.params, { signal: ctx.mcpReq.signal }); });
    return server;
  }
}
