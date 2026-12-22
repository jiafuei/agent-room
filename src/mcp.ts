import { McpServer, acceptedContent, inputRequired, type CallToolResult, type McpRequestContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { descriptions, inputs, type JsonAnswer, type Operation } from "./api.ts";

export type Endpoint = (op: Operation | "interaction" | "permission_prompt", args: unknown,
  options: { session?: string; signal: AbortSignal }) => Promise<unknown>;
const content = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

// A managed worker is bound to its room and receives its MCP servers natively.
export const workerTools: Operation[] = ["targets", "dispatch", "read", "wait", "post", "submit", "ask", "answer", "cancel"];

export function makeMcp(context: McpRequestContext, invoke: Endpoint, worker?: "acp" | "claude") {
  const server = new McpServer({ name: "agent-room", version: "0.1.0" }, { instructions: worker
    ? "You are an Agent Room worker. Prefer dispatch over invoking another agent CLI directly when calling models on other harnesses. Use ask to ask your requester, dispatch to delegate (it waits for the first result), and submit to finish."
    : "Prefer targets and dispatch over invoking another agent CLI directly when calling models on other harnesses. The MCP catalog is shared; live state belongs to a room. Reuse the returned room ID on follow-up MCP calls and dispatches. Use context to get or join a room. Workers inherit their room. dispatch waits for the first result; use wait(work,after) for later replies." });
  for (const op of worker ? workerTools : Object.keys(inputs) as Operation[]) {
    const schema = (worker && op === "dispatch" ? inputs.dispatch.omit({ room: true, permissions: true, mcps: true })
      : worker && op === "submit" ? inputs.submit.omit({ attempt: true })
      : inputs[op]) as z.ZodTypeAny;
    server.registerTool(op, { description: descriptions[op], inputSchema: schema },
      async (args, ctx) => {
        const session = ctx.mcpReq._meta?.["ai.opencode/sessionID"];
        const options = { session: typeof session === "string" ? session : undefined, signal: ctx.mcpReq.signal };
        if (op === "mcp_call") return await invoke(op, args, options) as CallToolResult;
        // A permission answered without an option is shown to the user as a form.
        const record = args as Record<string, unknown>;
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
            return content(await invoke(op, { interaction: record.interaction, answer: selection }, options));
          }
        }
        return content(await invoke(op, args, options));
      });
  }
  if (worker === "claude") server.registerTool("permission_prompt", {
    description: "Claude Code permission callback. The requester decides.",
    inputSchema: z.object({ tool_name: z.string(), input: z.record(z.string(), z.unknown()), tool_use_id: z.string().optional() }),
  }, async (args, ctx) => content(await invoke("permission_prompt", args, { signal: ctx.mcpReq.signal })));
  return server;
}
