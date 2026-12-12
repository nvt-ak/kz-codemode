import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
const server = new Server(
  { name: "fixture", version: "1" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler("tools/list", async (request) =>
  process.env.FIXTURE_CYCLE === "yes"
    ? { tools: [], nextCursor: request.params?.cursor === "a" ? "b" : "a" }
    : request.params?.cursor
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
  if (request.params.arguments?.value === "env") {
    return { content: [{ type: "text", text: JSON.stringify({ secret: process.env.KZ_TEST_SECRET ?? null, allowed: process.env.KZ_TEST_ALLOWED ?? null, configured: process.env.KZ_TEST_CONFIGURED ?? null, home: process.env.HOME ?? null }) }] };
  }
  if (request.params.arguments?.value === "slow") {
    for (let i = 0; i < 10; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      if (context.mcpReq.signal.aborted) break;
      if (token !== undefined) await context.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: i } });
    }
    return { content: [{ type: "text", text: "finished" }] };
  }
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
