// Synthetic stdio MCP fixture for the T09 benchmark.
// One process serves one logical server (tasks | docs | graph), selected
// by FIXTURE_SERVER, mirroring integration/client-compat/fixture-upstream.mjs.
// Every dispatched call appends one JSON line to FIXTURE_COUNTERS with only
// whitelisted synthetic argument keys. Denied calls never reach this process,
// which is what makes counters the ground truth for dispatch claims.
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  TOOL_DESCRIPTIONS,
  envelopeForCall,
  TASKS,
  docById,
  taskById,
  taskByDocQuery,
} from "./data.mjs";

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

const SCHEMAS = {
  "tasks.get_task": { id: "string" },
  "docs.search_docs": { query: "string" },
  "docs.read_doc": { docId: "string" },
  "graph.find_components": { taskId: "string" },
  "graph.get_impact": { component: "string" },
  "graph.get_tests": { component: "string" },
};
const REQUIRED = {
  "tasks.get_task": ["id"],
  "docs.search_docs": ["query"],
  "docs.read_doc": ["docId"],
  "graph.find_components": ["taskId"],
  "graph.get_impact": ["component"],
  "graph.get_tests": ["component"],
};

const CATALOG = {
  tasks: ["tasks.get_task"],
  docs: ["docs.search_docs", "docs.read_doc"],
  graph: ["graph.find_components", "graph.get_impact", "graph.get_tests"],
};

// Sanity: every catalog identity must resolve against the frozen dataset.
for (const task of TASKS) {
  if (!taskById(task.taskId) || !taskByDocQuery(task.docQuery)) {
    throw new Error(`benchmark dataset inconsistency for ${task.taskId}`);
  }
  for (const d of task.docs) {
    if (!docById(d.docId)) throw new Error(`benchmark doc inconsistency ${d.docId}`);
  }
}

const toolDef = (key) => {
  const [, tool] = key.split(".");
  return {
    name: tool,
    description: TOOL_DESCRIPTIONS[key],
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(SCHEMAS[key]).map(([prop, type]) => [prop, { type }]),
      ),
      required: REQUIRED[key],
      additionalProperties: false,
    },
  };
};

const server = new Server(
  { name: `kz-bench-${serverName}`, version: "1" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler("tools/list", async () => ({
  tools: (CATALOG[serverName] ?? []).map(toolDef),
}));

server.setRequestHandler("tools/call", async (request) => {
  const name = request.params.name;
  const args = request.params.arguments ?? {};
  record(name, args);
  return envelopeForCall(serverName, name, args);
});

await server.connect(new StdioServerTransport());
