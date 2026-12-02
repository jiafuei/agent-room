import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const notes: string[] = [];
serveStdio(() => {
  const server = new McpServer({ name: "notebook", version: "1" });
  server.registerTool("append", { inputSchema: z.object({ text: z.string() }) }, ({ text }) => {
    notes.push(text);
    return { content: [{ type: "text", text }], structuredContent: { count: notes.length } };
  });
  server.registerResource("notes", "notes://current", {}, () => ({
    contents: [{ uri: "notes://current", text: notes.join(" ") }],
  }));
  server.registerPrompt("review", {}, () => ({
    messages: [{ role: "user", content: { type: "text", text: `Review: ${notes.join(" ")}` } }],
  }));
  return server;
});
