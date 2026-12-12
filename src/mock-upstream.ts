import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
const server = new Server(
  { name: "fixture", version: "1" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler("tools/list", async (request) =>
  request.params?.cursor
    ? {
        tools: [
          { name: "second".repeat(100), inputSchema: { type: "object" } },
        ],
      }
    : {
        tools: [
          {
            name: "first",
            description: "example fixture",
            inputSchema: {
              type: "object",
              properties: { value: { type: "string" } },
              required: ["value"],
            },
          },
        ],
        nextCursor: "page2",
      },
);
server.setRequestHandler("tools/call", async (request, context) => {
  const token = context.mcpReq._meta?.progressToken;
  if (token !== undefined)
    await context.mcpReq.notify({
      method: "notifications/progress",
      params: { progressToken: token, progress: 1, total: 2 },
    });
  return {
    content: [{ type: "text", text: String(request.params.arguments?.value) }],
    structuredContent: { ok: true },
    isError: true,
    _meta: {
      fixture: true,
      receivedMeta: context.mcpReq._meta?.custom ?? null,
    },
  };
});
await server.connect(new StdioServerTransport());
