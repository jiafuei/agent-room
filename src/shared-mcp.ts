import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { Client, SSEClientTransport, StreamableHTTPClientTransport, type CallToolRequest } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Server } from "@modelcontextprotocol/server";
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

function defaultFiles() {
  const user = homedir();
  const config = process.env.XDG_CONFIG_HOME ?? join(user, ".config");
  const openCode = process.env.OPENCODE_CONFIG_DIR ?? join(config, "opencode");
  return [
    join(user, ".cursor/mcp.json"), join(config, "Claude/claude_desktop_config.json"),
    ...(process.platform === "darwin" ? [join(user, "Library/Application Support/Claude/claude_desktop_config.json")] : []),
    process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : join(user, ".claude.json"),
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
  return [".mcp.json", ".cursor/mcp.json", ".agents/mcp_config.json", "opencode.json", "opencode.jsonc",
    ".opencode/opencode.json", ".opencode/opencode.jsonc"].map(name => join(directory, name)).filter(file => existsSync(file));
}

// One upstream client belongs to the daemon, never to the frontend that made the call.
export class SharedMcp {
  private sources = new Map<string, Source>();
  private connections = new Map<string, Map<string, Promise<Upstream>>>();
  constructor(private db: Database) {}

  refresh(file?: string) {
    if (file && !isAbsolute(file)) throw new Error("Specify the absolute path to the MCP config");
    const files = process.env.AGENT_ROOM_MCP_CONFIG?.split(delimiter).filter(Boolean) ?? [...defaultFiles(), ...projectFiles(process.cwd())];
    const shared = this.db.query<{ path: string }, []>("SELECT path FROM mcp_sources ORDER BY rowid").all();
    const sources = new Map<string, Source>();
    for (const path of new Set([...files, ...shared.map(s => s.path).filter(path => existsSync(path)), ...(file ? [file] : [])])) {
      const text = readFileSync(path, "utf8").trim();
      // AGY creates an empty file when it has no configured servers.
      const manifest: Manifest = text ? Bun.JSONC.parse(text) : {};
      const definitions = manifest.mcp?.servers ?? manifest.mcpServers;
      const local = manifest.projects?.[process.cwd()]?.mcpServers;
      if (!definitions && !local && path === file) throw new Error(`No mcp.servers or mcpServers in ${path}`);
      const directory = files.includes(path) ? process.cwd() : dirname(path);
      for (const [name, definition] of Object.entries({ ...definitions, ...local })) {
        const command = Array.isArray(definition.command) ? definition.command : [definition.command, ...definition.args ?? []];
        const tool = command.indexOf("mcp");
        const url = (definition.url ?? definition.serverUrl)?.split(/[?#]/, 1)[0];
        if (name === "agent_room" || url === `${origin}/mcp` || url?.startsWith(`${origin}/mcp/`) ||
            (tool > 0 && (resolve(directory, command[tool - 1]!) === process.argv[1] || basename(command[tool - 1]!) === "agent-room"))) continue;
        if (definition.disabled) sources.delete(name);
        else sources.set(name, { definition, directory });
      }
    }
    for (const [name, rooms] of this.connections) {
      if (isDeepStrictEqual(this.sources.get(name), sources.get(name))) continue;
      this.connections.delete(name);
      for (const connection of rooms.values()) void connection.then(upstream => upstream.client.close(), () => {});
    }
    if (file) this.db.prepare("INSERT OR IGNORE INTO mcp_sources(path) VALUES (?)").run(file);
    this.sources = sources;
    return [...sources.keys()];
  }

  get(room: string, name: string) {
    const source = this.sources.get(name);
    if (!source) throw new Error(`Unknown shared MCP server: ${name}`);
    let rooms = this.connections.get(name);
    if (!rooms) this.connections.set(name, rooms = new Map());
    let connection = rooms.get(room);
    if (!connection) {
      connection = this.connect(source);
      rooms.set(room, connection);
      const forget = () => { if (rooms.get(room) === connection) rooms.delete(room); };
      void connection.then(({ client }) => { client.onclose = forget; }, forget);
    }
    return connection;
  }

  private async connect({ definition: def, directory }: Source): Promise<Upstream> {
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
      return new Upstream(client, def);
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async close() {
    const connections = [...this.connections.values()].flatMap(rooms => [...rooms.values()]);
    await Promise.all(connections.map(connection => connection.then(upstream => upstream.client.close(), () => {})));
  }
}

export class Upstream {
  constructor(readonly client: Client, private definition: Definition = {}) {}

  private visible(name: string) {
    const { enabledTools, disabledTools } = this.definition;
    return (!enabledTools?.length || enabledTools.includes(name)) && !disabledTools?.includes(name);
  }
  async tools(params?: { cursor?: string }, signal?: AbortSignal) {
    const result = await this.client.listTools(params, { signal, cacheMode: "refresh" });
    return { ...result, tools: result.tools.filter(tool => this.visible(tool.name)) };
  }
  call(params: Pick<CallToolRequest["params"], "name" | "arguments">, signal: AbortSignal) {
    if (!this.visible(params.name)) throw new Error(`Tool ${params.name} is disabled`);
    return this.client.callTool({ name: params.name, arguments: params.arguments }, { signal });
  }
  async catalog(signal: AbortSignal) {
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
    const server = new Server({ name, version: "0.1.0" }, { instructions: c.getInstructions(), capabilities: {
      ...(caps.tools && { tools: {} }), ...(caps.prompts && { prompts: {} }),
      ...(caps.resources && { resources: {} }), ...(caps.completions && { completions: {} }),
    } });
    if (caps.tools) {
      server.setRequestHandler("tools/list", (req, ctx) => this.tools(req.params, ctx.mcpReq.signal));
      server.setRequestHandler("tools/call", (req, ctx) => this.call(req.params, ctx.mcpReq.signal));
    }
    if (caps.prompts) {
      server.setRequestHandler("prompts/list", (req, ctx) => c.listPrompts(req.params, { signal: ctx.mcpReq.signal }));
      server.setRequestHandler("prompts/get", (req, ctx) => c.getPrompt({ name: req.params.name, arguments: req.params.arguments }, { signal: ctx.mcpReq.signal }));
    }
    if (caps.resources) {
      server.setRequestHandler("resources/list", (req, ctx) => c.listResources(req.params, { signal: ctx.mcpReq.signal }));
      server.setRequestHandler("resources/templates/list", (req, ctx) => c.listResourceTemplates(req.params, { signal: ctx.mcpReq.signal }));
      server.setRequestHandler("resources/read", (req, ctx) => c.readResource({ uri: req.params.uri }, { signal: ctx.mcpReq.signal }));
    }
    if (caps.completions) server.setRequestHandler("completion/complete", (req, ctx) => c.complete(req.params, { signal: ctx.mcpReq.signal }));
    return server;
  }
}
