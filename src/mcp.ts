import { readFile } from "node:fs/promises";
import { McpServer, acceptedContent, inputRequired, type CallToolResult, type McpRequestContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { descriptions, inputs, type JsonAnswer, type Operation } from "./api.ts";

export type Endpoint = (op: Operation | "interaction" | "permission_prompt", args: unknown,
  options: { session?: string; signal: AbortSignal }) => Promise<unknown>;
const content = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const MAX_INLINE_MCP_IMAGE_BYTES = 5 * 1024 * 1024;

// A managed worker is bound to its room and receives its MCP servers natively.
export const workerTools: Operation[] = ["targets", "dispatch", "read", "wait", "post", "submit", "ask", "answer", "cancel"];
const readOnlyOps = new Set<Operation>(["targets", "context", "mcp_list", "mcp_read", "mcp_prompt", "read", "wait"]);

export function makeMcp(context: McpRequestContext, invoke: Endpoint, worker?: "acp" | "claude" | "codex") {
  const server = new McpServer({ name: "agent-room", version: "0.1.0" }, { instructions: worker
    ? "You are an Agent Room worker. Prefer dispatch over invoking another agent CLI directly when calling models on other harnesses. Use ask to ask your requester, dispatch to delegate (pass timeout_ms: 0 + wait({ works }) for parallel fan-out), read({ address: \"artifact:...\" }) to inspect text or image artifacts inline, and ALWAYS call submit with your final answer and any relevant workspace files before finishing your turn."
    : "Prefer targets({ details: true }) and dispatch over invoking another agent CLI directly when collaborating with models on other harnesses. Use context to get or pin a room ID; the MCP catalog is shared while live state belongs to a room (workers inherit their room). Pass worktree: true on dispatch to isolate parallel edits in a Git worktree. For parallel fan-out, dispatch with timeout_ms: 0 and race results via wait({ works }) (timeouts include live worker progress). Pass timeout_ms on post (accepts work:... or attempt:...), answer, or resume to send a turn and wait for the next reply in one call. Use read({ address: \"artifact:...\" }) to inspect text or image artifacts inline." });
  for (const op of worker ? workerTools : Object.keys(inputs) as Operation[]) {
    const schema = (worker && op === "dispatch" ? inputs.dispatch.omit({ room: true, permissions: true, mcps: true })
      : worker && op === "submit" ? inputs.submit.omit({ attempt: true })
      : inputs[op]) as z.ZodTypeAny;
    const isReadOnly = readOnlyOps.has(op);
    server.registerTool(op, {
      description: descriptions[op],
      inputSchema: schema,
      annotations: {
        readOnlyHint: isReadOnly,
        destructiveHint: false,
        idempotentHint: isReadOnly,
        openWorldHint: op === "mcp_call",
      },
    },
      async (args, ctx) => {
        const session = ctx.mcpReq._meta?.["ai.opencode/sessionID"];
        const options = { session: typeof session === "string" ? session : undefined, signal: ctx.mcpReq.signal };
        if (op === "mcp_call") return await invoke(op, args, options) as CallToolResult;
        // A permission answered without an option is shown to the user as a form.
        const record = (args ?? {}) as Record<string, unknown>;
        if (op === "answer" && typeof record.interaction === "string" && record.answer === undefined) {
          const pending = await invoke("interaction", args, options) as { kind: string; question: string; details: JsonAnswer };
          if (pending.kind === "permission") {
            const choices = pending.details.options as Array<{ optionId: string; name: string }>;
            const schema = z.object({ option: z.enum(choices.map(c => c.optionId)) });
            const message = [pending.question, ...choices.map(c => `${c.optionId}: ${c.name}`)].join("\n");
            const elicitation = server.server.getClientCapabilities()?.elicitation;
            if (!elicitation || (!elicitation.form && (context.era === "legacy" || elicitation.url)))
              throw new Error(`${message}\nThis client cannot show a form. Pass answer: {"option": "<option-id>"}.`);
            let selection;
            if (context.era === "modern") {
              const key = record.interaction;
              if (!ctx.mcpReq.inputResponses?.[key]) return inputRequired({
                inputRequests: { [key]: inputRequired.elicit({ message, requestedSchema: schema }) },
              });
              selection = acceptedContent(ctx.mcpReq.inputResponses, key, schema);
            } else {
              const result = await ctx.mcpReq.elicitInput({ mode: "form", message,
                requestedSchema: { type: "object", properties: { option: { type: "string", enum: choices.map(c => c.optionId) } }, required: ["option"] } },
                { signal: options.signal, timeout: 30 * 60_000 });
              if (result.action === "accept") selection = result.content;
            }
            if (!selection) return content({ pending: record.interaction, note: "No choice made. Answer again with an option." });
            return content(await invoke(op, {
              interaction: record.interaction,
              answer: selection,
              ...(record.timeout_ms !== undefined ? { timeout_ms: record.timeout_ms } : {}),
            }, options));
          }
        }
        const result = await invoke(op, args, options);
        if (op === "read" && (record.offset === undefined || record.offset === 0) && result && typeof result === "object") {
          const art = result as { mime?: unknown; path?: unknown; size?: unknown };
          if (typeof art.mime === "string" && art.mime.startsWith("image/")
            && typeof art.path === "string" && typeof art.size === "number" && art.size <= MAX_INLINE_MCP_IMAGE_BYTES) {
            try {
              const bytes = await readFile(art.path);
              return {
                content: [
                  { type: "text" as const, text: JSON.stringify(result) },
                  { type: "image" as const, data: Buffer.from(bytes).toString("base64"), mimeType: art.mime },
                ],
              };
            } catch {}
          }
        }
        return content(result);
      });
  }
  if (worker === "claude") server.registerTool("permission_prompt", {
    description: "Claude Code permission callback. The requester decides.",
    inputSchema: z.object({ tool_name: z.string(), input: z.record(z.string(), z.unknown()), tool_use_id: z.string().optional() }),
  }, async (args, ctx) => content(await invoke("permission_prompt", args, { signal: ctx.mcpReq.signal })));
  return server;
}
