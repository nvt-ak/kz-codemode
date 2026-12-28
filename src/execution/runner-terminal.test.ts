import { test } from "node:test";
import assert from "node:assert/strict";
import { executeCodeWithDependencies } from "./runner.js";
import { createPolicySnapshot } from "../policy.js";
import type { UpstreamEntry } from "../upstream.js";
import { Client } from "@modelcontextprotocol/client";

const policy = createPolicySnapshot({ allow: [{ server: "s", tool: "tool" }] });

function createTestResolver(client: Client) {
  const entry: UpstreamEntry = {
    name: "s", original: { name: "tool" }, client, limits: {},
  };
  return (server: string, tool: string) =>
    server === "s" && tool === "tool" ? entry : undefined;
}

function createPendingClient(upstreamGate: Promise<void>): Client {
  const client = new Client({ name: "fixture", version: "1" });
  client.callTool = async (_params, options) => {
    const signal = options?.signal;
    await Promise.race([
      upstreamGate,
      new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]);
    return { content: [{ type: "text", text: "ok" }] };
  };
  return client;
}

test("runner timed_out output, state, and trace match with pending host calls while upstream remains unresolved", async () => {
  let releaseGate!: () => void;
  const upstreamGate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const client = createPendingClient(upstreamGate);

  try {
    const result = await executeCodeWithDependencies(
      {
        executionId: "exec-timeout-pending",
        script: "await mcp.call('s', 'tool', {});",
        policy,
        resolveTool: createTestResolver(client),
        image: "dummy",
      },
      {
        runInContainer: async (opts) => {
          if (opts.onCall) {
            opts.onCall({
              executionId: "exec-timeout-pending",
              server: "s",
              tool: "tool",
              arguments: {},
            }).catch(() => {});
          }
          return {
            status: "timed_out",
            truncations: [],
            totalBytes: 0,
            error: {
              code: "TIMEOUT",
              message: "Timed out",
            },
          };
        },
      },
    );

    assert.equal(result.output.status, "timed_out");
    assert.equal(result.state.status, "timed_out");
    assert.equal(result.trace.status, "timed_out");
    assert.equal(result.state.terminal, true);
    assert.equal(result.state.activeConcurrency, 0);
  } finally {
    releaseGate();
  }
});

test("runner cancelled output, state, and trace match with pending host calls while upstream remains unresolved", async () => {
  let releaseGate!: () => void;
  const upstreamGate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const client = createPendingClient(upstreamGate);

  try {
    const result = await executeCodeWithDependencies(
      {
        executionId: "exec-cancelled-pending",
        script: "await mcp.call('s', 'tool', {});",
        policy,
        resolveTool: createTestResolver(client),
        image: "dummy",
      },
      {
        runInContainer: async (opts) => {
          if (opts.onCall) {
            opts.onCall({
              executionId: "exec-cancelled-pending",
              server: "s",
              tool: "tool",
              arguments: {},
            }).catch(() => {});
          }
          return {
            status: "cancelled",
            truncations: [],
            totalBytes: 0,
            error: {
              code: "CANCELLED",
              message: "Cancelled",
            },
          };
        },
      },
    );

    assert.equal(result.output.status, "cancelled");
    assert.equal(result.state.status, "cancelled");
    assert.equal(result.trace.status, "cancelled");
    assert.equal(result.state.terminal, true);
    assert.equal(result.state.activeConcurrency, 0);
  } finally {
    releaseGate();
  }
});

test("runner converts container rejection into a failed terminal execution and drains pending calls", async () => {
  let releaseGate!: () => void;
  const upstreamGate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const client = createPendingClient(upstreamGate);
  try {
    const result = await executeCodeWithDependencies(
      {
        executionId: "exec-rejected-pending",
        script: "await mcp.call('s', 'tool', {});",
        policy,
        resolveTool: createTestResolver(client),
        image: "dummy",
      },
      {
        runInContainer: async (opts) => {
          opts.onCall?.({
            executionId: "exec-rejected-pending",
            server: "s",
            tool: "tool",
            arguments: {},
          }).catch(() => {});
          throw new Error("container transport failed");
        },
      },
    );
    assert.equal(result.output.status, "failed");
    assert.equal(result.output.error?.code, "TRANSPORT_ERROR");
    assert.equal(result.output.error?.message, "container transport failed");
    assert.equal(result.state.status, "failed");
    assert.equal(result.state.terminal, true);
    assert.equal(result.state.activeConcurrency, 0);
    assert.equal(result.trace.status, "failed");
  } finally {
    releaseGate();
  }
});

test("runner preserves broker policy failure precedence over timeout", async () => {
  const restrictedPolicy = createPolicySnapshot({ allow: [] });

  const client = new Client({ name: "fixture", version: "1" });

  const result = await executeCodeWithDependencies(
    {
      executionId: "exec-policy-precedence",
      script: "await mcp.call('s', 'tool', {});",
      policy: restrictedPolicy,
      resolveTool: createTestResolver(client),
      image: "dummy",
    },
    {
      runInContainer: async (opts) => {
        if (opts.onCall) {
          try {
            await opts.onCall({
              executionId: "exec-policy-precedence",
              server: "s",
              tool: "tool",
              arguments: {},
            });
          } catch {}
        }
        return {
          status: "timed_out",
          truncations: [],
          totalBytes: 0,
          error: {
            code: "TIMEOUT",
            message: "Timed out",
          },
        };
      },
    },
  );

  assert.equal(result.output.status, "blocked");
  assert.equal(result.state.status, "blocked");
  assert.equal(result.trace.status, "blocked");
  assert.equal(result.state.terminal, true);
  assert.equal(result.state.activeConcurrency, 0);
});
