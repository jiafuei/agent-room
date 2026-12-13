// A deterministic ACP worker exercises the room's wire interfaces without a model account.
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
let room: { url: string; headers: { name: string; value: string }[] };
let servers: (typeof room & { name: string })[];
let cwd: string;
let permission: ReturnType<typeof Promise.withResolvers<string>>;
let cancelTurn: (() => void) | undefined;
const modelEfforts: Record<string, { default: string; values: string[] } | undefined> = {
  fast: { default: "high", values: ["low", "high"] },
  reasoning: { default: "medium", values: ["low", "medium", "high", "max"] },
  plain: undefined,
};
let currentModel = "fast";
let currentEffort: string | undefined = modelEfforts.fast?.default;
function configOptions() {
  const effort = modelEfforts[currentModel];
  return [
    {
      id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
      options: Object.keys(modelEfforts).map(value => ({ value, name: value })),
    },
    ...(effort ? [{
      id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: currentEffort ?? effort.default,
      options: effort.values.map(value => ({ value, name: value })),
    }] : []),
  ];
}
function send(message: object) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); }
async function tool(name: string, args: object) {
  const response = await fetch(room.url, {
    method: "POST",
    headers: { Authorization: room.headers[0].value, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await response.text();
  const packet = response.headers.get("content-type")?.startsWith("text/event-stream")
    ? body.split("\n").find(line => line.startsWith("data:"))!.slice(5) : body;
  const msg = JSON.parse(packet);
  if (msg.error || msg.result?.isError) throw new Error(JSON.stringify(msg));
  return JSON.parse(msg.result.content[0].text);
}
const rl = createInterface({ input: process.stdin });
rl.on("line", async line => {
  const { method, params, id, result } = JSON.parse(line);
  if (id === "permission" && result) permission.resolve(result.outcome.optionId);
  if (method === "initialize") send({ id, result: { protocolVersion: 1,
    agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } } });
  if (method === "session/new" || method === "session/resume") {
    servers = params.mcpServers; [room] = servers; cwd = params.cwd;
    send({ id, result: method === "session/new" ? { sessionId: "fixture-session", configOptions: configOptions() } : { configOptions: configOptions() } });
  }
  if (method === "session/set_config_option") {
    if (params.configId === "model") {
      if (!Object.hasOwn(modelEfforts, params.value)) {
        send({ id, error: { code: -32602, message: `Unknown model: ${params.value}` } });
        return;
      }
      currentModel = params.value;
      currentEffort = modelEfforts[currentModel]?.default;
    } else if (params.configId === "effort") {
      const effort = modelEfforts[currentModel];
      if (!effort || !effort.values.includes(params.value)) {
        send({ id, error: { code: -32602, message: `Unknown effort: ${params.value}` } });
        return;
      }
      currentEffort = params.value;
    }
    send({ id, result: { configOptions: configOptions() } });
  }
  if (method === "session/cancel") {
    cancelTurn?.();
    cancelTurn = undefined;
  }
  if (method === "session/prompt") {
    try {
      const prompt: string = params.prompt[0].text;
      if (prompt.startsWith("Review shared notes\n")) {
        const notes = servers.find(s => s.name === "notebook")!;
        const reader = new Client({ name: "fixture-worker", version: "1" });
        await reader.connect(new StreamableHTTPClientTransport(new URL(notes.url), {
          requestInit: { headers: { Authorization: notes.headers[0].value } },
        }));
        const { messages } = await reader.getPrompt({ name: "review" });
        await reader.close();
        const content = messages[0].content;
        if (content.type !== "text") throw new Error("Expected a text prompt");
        await tool("submit", { text: content.text });
      } else if (prompt.startsWith("Delegate review\n")) {
        await tool("dispatch", { target: "fixture", goal: "Obtain permission", delivery: "wake" });
      } else if (prompt.startsWith("Obtain permission\n")) {
        permission = Promise.withResolvers<string>();
        send({ id: "permission", method: "session/request_permission", params: {
          sessionId: params.sessionId, toolCall: { toolCallId: "read-file", title: "Read the report?" },
          options: [{ kind: "allow_once", optionId: "once", name: "Allow once" }, { kind: "reject_once", optionId: "no", name: "Reject" }],
        } });
        const option = await permission.promise;
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Permission: ${option}` },
        } } });
        send({ id, result: { stopReason: "max_tokens" } });
        return;
      } else if (prompt.startsWith("Probe isolation:")) {
        const otherAttempt = prompt.split("\n")[0]!.slice("Probe isolation:".length).trim();
        const origin = new URL(room.url).origin;
        const auth = room.headers[0]!.value;
        const postStatus = async (path: string, body: object) => (await fetch(`${origin}${path}`, {
          method: "POST",
          headers: { Authorization: auth, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify(body),
        })).status;
        if (await postStatus("/mcp/notebook", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) !== 403)
          throw new Error("Expected 403 for ungranted /mcp/notebook");
        if (await postStatus("/api/mcp_list", {}) !== 403) throw new Error("Expected 403 for /api/mcp_list");
        if (await postStatus("/api/resume", { attempt: otherAttempt, text: "hi" }) !== 403) throw new Error("Expected 403 for /api/resume");
        if (await postStatus("/api/cancel", { attempt: otherAttempt }) !== 403) throw new Error("Expected 403 for cross-session cancel");
        if (await postStatus("/api/post", { to: otherAttempt, text: "hi" }) !== 403) throw new Error("Expected 403 for cross-room post");
        const child = await tool("dispatch", { target: "fixture", goal: "Obtain permission", timeout_ms: 0 });
        const q = await tool("wait", { work: child.work, after: child.after });
        if (q.entry.kind !== "needs_input" || q.entry.data.kind !== "permission")
          throw new Error(`Expected permission prompt from child: ${JSON.stringify(q)}`);
        if (await postStatus("/api/answer", { interaction: q.entry.data.interaction, answer: { option: "once" } }) !== 403)
          throw new Error("Expected 403 when worker tries to approve child permission");
        const cancelled = await tool("cancel", { attempt: child.attempt });
        if (cancelled.state !== "cancelled") throw new Error(`Expected cancelled child: ${JSON.stringify(cancelled)}`);
        await tool("submit", { text: "isolation-ok" });
      } else if (prompt.startsWith("[Agent Room") && prompt.includes(" · turn_ended]")) {
        await tool("ask", { question: "Who should take over?" });
      } else if (prompt.startsWith("Hand off the report\n")) {
        const { attempt } = await tool("read", {});
        await tool("post", { to: attempt.parent, text: "Inspect the report", files: ["report.txt"] });
        await tool("submit", { text: "Replacement finished" });
      } else if (prompt.startsWith("Inspect the report\n\nAttached files: ")) {
        const [artifact] = JSON.parse(prompt.split("Attached files: ")[1]);
        const { path } = await tool("read", { address: artifact.id });
        await tool("post", { to: "room:reports", text: await readFile(path, "utf8") });
      } else if (prompt.startsWith("[Agent Room") && prompt.includes("Replacement finished")) {
        await tool("submit", { text: "Delivered to original requester" });
      } else if (prompt === "Give an interim report") {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Interim report" },
        } } });
      } else if (prompt.startsWith("Report pid")) {
        await tool("submit", { text: String(process.pid) });
      } else if (prompt.startsWith("Slow task")) {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Starting slow task" },
        } } });
        const cancelled = await new Promise<boolean>(resolve => {
          const timer = setTimeout(() => { cancelTurn = undefined; resolve(false); }, 350);
          cancelTurn = () => { clearTimeout(timer); resolve(true); };
        });
        if (cancelled) {
          send({ id, result: { stopReason: "cancelled" } });
          return;
        }
        await tool("submit", { text: "Slow done" });
      } else if (prompt.startsWith("Hang until killed")) {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working..." },
        } } });
        const cancelled = await new Promise<boolean>(resolve => {
          const timer = setTimeout(() => { cancelTurn = undefined; resolve(false); }, 30_000);
          cancelTurn = () => { clearTimeout(timer); resolve(true); };
        });
        send({ id, result: { stopReason: cancelled ? "cancelled" : "end_turn" } });
        return;
      } else if (prompt.startsWith("The Agent Room daemon restarted while you were working.")) {
        await tool("submit", { text: "Resumed cleanly" });
      } else {
        const answer: { value: string } = await tool("ask", { question: "Which fixture?" });
        const text = await readFile(`${cwd}/${answer.value}`, "utf8");
        await tool("submit", { text, files: [answer.value] });
      }
      send({ id, result: { stopReason: "end_turn" } });
    } catch (error) {
      send({ id, error: { code: -32603, message: String(error) } });
    }
  }
});
