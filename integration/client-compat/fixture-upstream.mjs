// Synthetic stdio MCP fixture for T08 client-compatibility runs.
// One process serves one logical server, selected by FIXTURE_SERVER
// (tasks | docs | graph). Every tool call appends one JSON line to the
// file named by FIXTURE_COUNTERS; only whitelisted synthetic argument
// keys are recorded. No credentials, no network, no host data.
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const serverName = process.env.FIXTURE_SERVER ?? "tasks";
const countersPath = process.env.FIXTURE_COUNTERS;
const ARG_KEYS = ["id", "query", "docId", "component", "taskId"];

function record(tool, args) {
  if (!countersPath) return;
  const picked = {};
  for (const key of ARG_KEYS) {
    if (args && typeof args[key] === "string") picked[key] = args[key];
  }
  appendFileSync(
    countersPath,
    JSON.stringify({ server: serverName, tool, args: picked }) + "\n",
  );
}

const text = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
const tool = (name, description, properties, required) => ({
  name,
  description,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(properties).map(([key, type]) => [key, { type }]),
    ),
    required,
    additionalProperties: false,
  },
});

const CATALOG = {
  tasks: [
    tool(
      "get_task",
      "Get a synthetic task by id for the client-compatibility workflow",
      { id: "string" },
      ["id"],
    ),
  ],
  docs: [
    tool(
      "search_docs",
      "Search synthetic documents by query",
      { query: "string" },
      ["query"],
    ),
    tool(
      "read_doc",
      "Read one synthetic document by id; DOC-MISSING returns a tool error",
      { docId: "string" },
      ["docId"],
    ),
  ],
  graph: [
    tool(
      "find_components",
      "Find synthetic code components for a task",
      { taskId: "string" },
      ["taskId"],
    ),
    tool(
      "get_impact",
      "Get synthetic impact for a component",
      { component: "string" },
      ["component"],
    ),
    tool(
      "get_tests",
      "Get synthetic tests for a component",
      { component: "string" },
      ["component"],
    ),
    tool(
      "probe_slow",
      "Synthetic slow tool that emits progress notifications when requested",
      {},
      [],
    ),
  ],
};

const server = new Server(
  { name: `kz-fixture-${serverName}`, version: "1" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler("tools/list", async () => ({
  tools: CATALOG[serverName] ?? [],
}));

server.setRequestHandler("tools/call", async (request, context) => {
  const name = request.params.name;
  const args = request.params.arguments ?? {};
  record(name, args);

  if (serverName === "tasks" && name === "get_task") {
    if (args.id !== "TASK-001")
      return { content: [{ type: "text", text: "unknown synthetic task" }], isError: true };
    return {
      ...text({
        taskId: "TASK-001",
        title: "Synthetic cutover task",
        docQuery: "cutover",
        componentHint: "COMP-A",
      }),
      structuredContent: { taskId: "TASK-001" },
      _meta: { fixture: serverName },
    };
  }

  if (serverName === "docs" && name === "search_docs") {
    return text({
      results: [
        { docId: "DOC-A", title: "Cutover runbook" },
        { docId: "DOC-B", title: "Cutover checklist" },
      ],
    });
  }
  if (serverName === "docs" && name === "read_doc") {
    if (args.docId === "DOC-MISSING")
      return { content: [{ type: "text", text: "synthetic missing doc" }], isError: true };
    if (args.docId !== "DOC-A" && args.docId !== "DOC-B")
      return { content: [{ type: "text", text: "unknown synthetic doc" }], isError: true };
    return {
      ...text({
        docId: args.docId,
        title: args.docId === "DOC-A" ? "Cutover runbook" : "Cutover checklist",
        body: `SYNTHETIC-BODY-${args.docId}`,
      }),
      structuredContent: { docId: args.docId, ok: true },
      _meta: { fixture: serverName },
    };
  }

  if (serverName === "graph" && name === "find_components") {
    return {
      ...text({ components: ["COMP-A", "COMP-B"] }),
      structuredContent: { components: ["COMP-A", "COMP-B"] },
      _meta: { fixture: serverName },
    };
  }
  if (serverName === "graph" && name === "get_impact") {
    return {
      ...text({ component: args.component, impacted: ["svc-a", "svc-b"] }),
      structuredContent: { component: args.component, impacted: ["svc-a", "svc-b"] },
      _meta: { fixture: serverName },
    };
  }
  if (serverName === "graph" && name === "get_tests") {
    return {
      ...text({
        component: args.component,
        tests: [`test_${String(args.component).toLowerCase().replace(/[^a-z0-9]/g, "_")}`],
      }),
      structuredContent: { component: args.component, ok: true },
      _meta: { fixture: serverName },
    };
  }
  if (serverName === "graph" && name === "probe_slow") {
    const token = context.mcpReq._meta?.progressToken;
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (context.mcpReq.signal.aborted) break;
      if (token !== undefined)
        await context.mcpReq.notify({
          method: "notifications/progress",
          params: { progressToken: token, progress: i + 1, total: 5 },
        });
    }
    return text({ done: true });
  }

  return { content: [{ type: "text", text: "unknown fixture tool" }], isError: true };
});

await server.connect(new StdioServerTransport());
