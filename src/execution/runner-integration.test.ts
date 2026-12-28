import { test } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import { executeCode } from "./runner.js";
import { createPolicySnapshot } from "../policy.js";
import type { UpstreamEntry } from "../upstream.js";

const realTest = (name: string, fn: () => Promise<void>) =>
  test(name, { skip: process.env.KZ_RUN_CONTAINER_TESTS !== "1" }, fn);
const image = process.env.KZ_SANDBOX_IMAGE ?? "";
const policy = createPolicySnapshot({ allow: [{ server: "s", tool: "tool" }] });
function resolveTool(client: unknown) {
  const entry: UpstreamEntry = {
    name: "s", original: { name: "tool" }, client: client as Client, limits: {},
  };
  return (server: string, tool: string) =>
    server === "s" && tool === "tool" ? entry : undefined;
}

realTest(
  "runner retains sanitized recoverable warning and permits subsequent call",
  async () => {
    let calls = 0;
    const client = {
      callTool: async () =>
        ++calls === 1
          ? {
              isError: true,
              content: [{ type: "text", text: "private-error" }],
              _meta: { token: "private-token" },
            }
          : { content: [{ type: "text", text: "ok" }] },
    };
    const result = await executeCode({
      image,
      executionId: "runner-recover",
      script:
        "try { await mcp.call('s', 'tool', {}); } catch {} return await mcp.call('s', 'tool', {});",
      policy,
      resolveTool: resolveTool(client),
    });
    assert.equal(result.output.status, "succeeded");
    assert.equal(result.state.callsCount, 2);
    assert.equal(result.state.aggregateBytes, result.trace.totalBytes);
    assert.equal(result.state.terminal, false);
    assert.equal(result.state.status, result.output.status);
    assert.deepEqual(
      result.trace.records.map((r) => r.status),
      ["error", "success"],
    );
    assert.equal(result.trace.records[0].error?.code, "TOOL_ERROR");
    assert.equal(JSON.stringify(result.trace).includes("private-error"), false);
    assert.equal(JSON.stringify(result.trace).includes("private-token"), false);
    assert.equal(result.output.warnings?.length, 1);
  },
);

realTest(
  "runner fails closed when script returns with an outstanding call",
  async () => {
    const result = await executeCode({
      image,
      executionId: "runner-unawaited",
      script: "mcp.call('s', 'tool', {}); return 'ok';",
      policy,
      resolveTool: resolveTool({
        callTool: async () => {
          await new Promise((resolve) => setTimeout(resolve, 500));
          return {
            isError: true,
            content: [{ type: "text", text: "late error" }],
          };
        },
      }),
    });
    assert.equal(result.output.status, "failed");
    assert.equal(result.state.terminal, true);
    assert.equal(result.state.activeConcurrency, 0);
    assert.equal(result.state.callsCount, 1);
    assert.equal(result.trace.status, result.output.status);
  },
);

realTest(
  "runner treats broker queue overflow as fatal despite caught errors",
  async () => {
    const result = await executeCode({
      image,
      executionId: "runner-queue-overflow",
      script:
        "await Promise.allSettled(Array.from({length: 3}, () => mcp.call('s', 'tool', {}))); return 'success';",
      policy,
      quotas: { maxConcurrency: 1 },
      maxQueueSize: 1,
      resolveTool: resolveTool({
        callTool: async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return { content: [] };
        },
      }),
    });
    assert.equal(result.output.status, "failed");
    assert.equal(result.output.error?.code, "QUOTA_EXCEEDED");
    assert.equal(result.state.terminal, true);
  },
);

realTest(
  "runner treats sandbox pending overflow as fatal despite caught errors",
  async () => {
    const result = await executeCode({
      image,
      executionId: "runner-pending-overflow",
      script:
        "await Promise.allSettled(Array.from({length: 3}, () => mcp.call('s', 'tool', {}))); return 'success';",
      policy,
      maxPendingCalls: 2,
      quotas: { maxConcurrency: 1 },
      resolveTool: resolveTool({
        callTool: async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return { content: [] };
        },
      }),
    });
    assert.equal(result.output.status, "failed");
    assert.equal(result.output.error?.code, "QUOTA_EXCEEDED");
    assert.equal(result.state.terminal, true);
  },
);

realTest("runner cannot turn caught malformed call into success", async () => {
  const result = await executeCode({
    image,
    executionId: "runner-malformed",
    script:
      "try { await mcp.call('s', 'tool', 'bad'); } catch {} return 'success';",
    policy,
    resolveTool: resolveTool({ callTool: async () => ({ content: [] }) }),
  });
  assert.equal(result.output.status, "failed");
  assert.equal(result.output.error?.code, "TRANSPORT_ERROR");
  assert.equal(result.state.terminal, true);
  assert.equal(result.state.callsCount, 0);
});

realTest("runner cannot turn caught policy denial into success", async () => {
  const result = await executeCode({
    image,
    executionId: "runner-policy",
    script:
      "try { await mcp.call('s', 'tool', {}); } catch {} return 'success';",
    policy: createPolicySnapshot({ allow: [] }),
    resolveTool: () => undefined,
  });
  assert.equal(result.output.status, "blocked");
  assert.equal(result.state.status, result.output.status);
  assert.equal(result.state.terminal, true);
  assert.equal(result.state.callsCount, 1);
  assert.equal(result.trace.records.length, 1);
  assert.equal(result.trace.status, result.output.status);
});

realTest("runner fails on uncaught MCP tool error", async () => {
  const result = await executeCode({
    image,
    executionId: "runner-uncaught",
    script: "return await mcp.call('s', 'tool', {});",
    policy,
    resolveTool: resolveTool({
      callTool: async () => ({
        isError: true,
        content: [{ type: "text", text: "failed" }],
      }),
    }),
  });
  assert.equal(result.output.status, "failed");
  assert.equal(result.trace.records[0].error?.code, "TOOL_ERROR");
  assert.equal(result.state.callsCount, 1);
  assert.equal(result.state.status, "failed");
  assert.equal(result.state.aggregateBytes, result.trace.totalBytes);
});

realTest("runner fails on trace quota exceeded", async () => {
  const result = await executeCode({
    image,
    executionId: "runner-trace-quota",
    script: "return await mcp.call('s', 'tool', {});",
    policy,
    resolveTool: resolveTool({
      callTool: async () => ({ content: [{ type: "text", text: "data" }] }),
    }),
    quotas: { maxTraceBytes: 1 },
  });
  assert.notEqual(result.output.status, "succeeded");
  assert.equal(result.output.error?.code, "QUOTA_EXCEEDED");
  assert.equal(result.state.status, "failed");
  assert.equal(result.state.terminal, true);
  assert.equal(result.state.callsCount, 1);
});

realTest("runner enforces final output quota", async () => {
  const result = await executeCode({
    image,
    executionId: "runner-output-quota",
    script: "return 'too long output string';",
    policy,
    resolveTool: () => undefined,
    quotas: { maxOutputBytes: 4 },
  });
  assert.notEqual(result.output.status, "succeeded");
  assert.equal(result.output.error?.code, "QUOTA_EXCEEDED");
});
