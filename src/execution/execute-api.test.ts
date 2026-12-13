import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { createPolicySnapshot } from "../policy.js";
import { startGateway } from "../gateway.js";
import { ContainerRuntime } from "./container-runtime.js";
import {
  handleExecuteToolCall,
  MAX_EXECUTE_ARGS_BYTES,
  MAX_EXECUTE_CODE_BYTES,
  validateExecuteInput,
} from "./execute-api.js";

const enabled = process.env.KZ_RUN_CONTAINER_TESTS === "1";
const image = process.env.KZ_SANDBOX_IMAGE || "kz-codemode-sandbox:latest";
const realTest = (name: string, fn: () => Promise<void>) =>
  test(
    name,
    {
      skip:
        !enabled &&
        "Set KZ_RUN_CONTAINER_TESTS=1 to run Docker execute API tests",
    },
    fn,
  );

test("validateExecuteInput enforces size bounds and rejects unsafe arguments", () => {
  assert.equal(validateExecuteInput(null).ok, false);
  assert.equal(validateExecuteInput({ code: "" }).ok, false);
  assert.equal(
    validateExecuteInput({ code: "return 1;", extra: true }).ok,
    false,
  );
  assert.equal(
    validateExecuteInput({ code: "a".repeat(MAX_EXECUTE_CODE_BYTES + 1) }).ok,
    false,
  );
  assert.equal(
    validateExecuteInput({ code: "return 1;", arguments: [] }).ok,
    false,
  );
  assert.equal(
    validateExecuteInput({
      code: "return 1;",
      arguments: { big: "x".repeat(MAX_EXECUTE_ARGS_BYTES) },
    }).ok,
    false,
  );

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.equal(
    validateExecuteInput({ code: "return 1;", arguments: cyclic }).ok,
    false,
  );

  const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
    string,
    unknown
  >;
  assert.equal(
    validateExecuteInput({ code: "return 1;", arguments: protoPayload }).ok,
    false,
  );

  const valid = validateExecuteInput({
    code: "return args.x;",
    arguments: { x: 42 },
  });
  assert.equal(valid.ok, true);
});

test("handleExecuteToolCall fails closed when gate is unapproved or policy is degraded", async () => {
  const runtime = new ContainerRuntime();
  const unapproved = await handleExecuteToolCall({
    args: { code: "return 1;" },
    policy: () => ({
      degraded: false,
      snapshot: createPolicySnapshot({ allow: [] }),
    }),
    upstreams: new Map(),
    runtime,
    gate: { approved: false, reason: "Unsupported host profile" },
  });
  assert.equal(unapproved.status, "failed");
  assert.equal(unapproved.error?.code, "TRANSPORT_ERROR");
  assert.match(unapproved.error?.message ?? "", /Unsupported host profile/);

  const degraded = await handleExecuteToolCall({
    args: { code: "return 1;" },
    policy: () => ({
      degraded: true,
      snapshot: createPolicySnapshot({ allow: [] }),
    }),
    upstreams: new Map(),
    runtime,
    gate: { approved: true, image: "sandbox-test" },
  });
  assert.equal(degraded.status, "blocked");
  assert.equal(degraded.error?.code, "POLICY_DENIED");
});

test("handleExecuteToolCall preflight reports multiple literal denied tools without mutating policy", async () => {
  const runtime = new ContainerRuntime();
  const snapshot = createPolicySnapshot({
    allow: [{ server: "alpha", tool: "allowed" }],
  });
  const res = await handleExecuteToolCall({
    args: {
      code: `
        await mcp.call("alpha", "allowed", {});
        await mcp.call("alpha", "denied_one", {});
        await mcp.call("beta", "denied_two", {});
        return "ok";
      `,
    },
    policy: () => ({ degraded: false, snapshot }),
    upstreams: new Map(),
    runtime,
    gate: { approved: true, image: "sandbox-test" },
  });
  assert.equal(res.status, "blocked");
  assert.equal(res.error?.code, "POLICY_DENIED");
  const details = res.error?.details as {
    denied: Array<{ server: string; tool: string }>;
    configSuggestions: { policy: { allow: Array<{ server: string; tool: string }> } };
  };
  assert.deepEqual(details.denied, [
    { server: "alpha", tool: "denied_one" },
    { server: "beta", tool: "denied_two" },
  ]);
  assert.deepEqual(details.configSuggestions.policy.allow, details.denied);
  assert.equal(snapshot.evaluate("alpha", "denied_one").allowed, false);
});

test("handleExecuteToolCall preflight reports literal toolRef-object denied tools", async () => {
  const runtime = new ContainerRuntime();
  const snapshot = createPolicySnapshot({
    allow: [{ server: "alpha", tool: "allowed" }],
  });
  const res = await handleExecuteToolCall({
    args: {
      code: `return mcp.text(await mcp.call({ server: "alpha", tool: "denied_one" }, {}));`,
    },
    policy: () => ({ degraded: false, snapshot }),
    upstreams: new Map(),
    runtime,
    gate: { approved: true, image: "sandbox-test" },
  });
  assert.equal(res.status, "blocked");
  const details = res.error?.details as {
    denied: Array<{ server: string; tool: string }>;
  };
  assert.deepEqual(details.denied, [
    { server: "alpha", tool: "denied_one" },
  ]);
});

async function startMockMcpServer(
  port: number,
  tools: Array<{
    name: string;
    handler: (args: Record<string, unknown>) => Promise<{
      isError?: boolean;
      content: Array<{ type: "text"; text: string }>;
    }>;
  }>,
) {
  const http = createServer(async (req, res) => {
    const server = new Server(
      { name: "mock-upstream", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", async () => ({
      tools: tools.map((t) => ({
        name: t.name,
        description: `Mock ${t.name}`,
        inputSchema: { type: "object" as const, properties: {} },
      })),
    }));
    server.setRequestHandler("tools/call", async (request) => {
      const tool = tools.find((t) => t.name === request.params.name);
      if (!tool) throw new Error(`Unknown mock tool ${request.params.name}`);
      return await tool.handler(
        (request.params.arguments as Record<string, unknown>) ?? {},
      );
    });
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
    res.on("close", () => {
      void server.close();
    });
  });
  await new Promise<void>((resolve) => http.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        http.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

test("gateway omits execute when sandbox gate is unapproved and fails closed on direct call", async () => {
  const upstream = await startMockMcpServer(21411, [
    {
      name: "ping",
      handler: async () => ({ content: [{ type: "text", text: "pong" }] }),
    },
  ]);
  const gateway = await startGateway(
    {
      servers: { mock: { transport: "http", url: upstream.url } },
      policy: { allow: [{ server: "mock", tool: "ping" }] },
    },
    21412,
    {
      sandbox: {
        image: "kz-codemode-sandbox:latest",
        verifyGate: async () => ({
          approved: false,
          reason: "Gate failed in test",
        }),
      },
    },
  );
  const client = new Client({ name: "test-client", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1:21412/mcp")),
    );
    const list = await client.listTools();
    assert.deepEqual(
      list.tools.map((t) => t.name),
      ["search", "describe"],
    );
    const direct = await client.callTool({
      name: "execute",
      arguments: { code: "return 1;" },
    });
    assert.equal(direct.isError, true);
    const parsed = JSON.parse(
      (direct.content[0] as { text: string }).text,
    ) as { status: string; error: { code: string } };
    assert.equal(parsed.status, "failed");
    assert.equal(parsed.error.code, "TRANSPORT_ERROR");
    // Unknown describe targets and invalid search arguments surface as
    // errors, never as silent null results.
    await assert.rejects(
      client.callTool({
        name: "describe",
        arguments: { name: "no-such-tool" },
      }),
    );
    await assert.rejects(
      client.callTool({ name: "search", arguments: { query: 42 } }),
    );
  } finally {
    await client.close();
    await gateway.close();
    await upstream.close();
  }
});

test("gateway reports stale labeled containers at startup without deleting them", async () => {
  const gateway = await startGateway({ servers: {} }, 0, {
    sandbox: {
      image: "kz-codemode-sandbox:latest",
      verifyGate: async () => ({
        approved: true,
        profileId: "test-profile",
        imageId: `sha256:${"a".repeat(64)}`,
        platform: "linux/arm64",
        serverVersion: "test",
      }),
      discoverOrphans: async () => ["stale-container-1"],
    },
  });
  try {
    assert.deepEqual(gateway.isolationStatus(), {
      approved: true,
      image: `sha256:${"a".repeat(64)}`,
      expectedImageId: `sha256:${"a".repeat(64)}`,
      orphanedSandboxContainers: ["stale-container-1"],
    });
  } finally {
    await gateway.close();
  }
});

realTest("gateway execute end-to-end: multi-upstream, preflight, try/catch, and hot reload", async () => {
  let secretUpstreamCalls = 0;
  const alpha = await startMockMcpServer(21421, [
    {
      name: "lookup",
      handler: async (args) => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({ id: args.id, name: "item-alpha" }),
          },
        ],
      }),
    },
    {
      name: "flaky",
      handler: async () => ({
        isError: true,
        content: [{ type: "text", text: "temporary-secret-error" }],
      }),
    },
    {
      name: "secret_tool",
      handler: async () => {
        secretUpstreamCalls++;
        return { content: [{ type: "text", text: "secret" }] };
      },
    },
  ]);
  const beta = await startMockMcpServer(21422, [
    {
      name: "enrich",
      handler: async (args) => ({
        content: [{ type: "text", text: `enriched:${args.name}` }],
      }),
    },
    {
      name: "summary",
      handler: async (args) => ({
        content: [{ type: "text", text: `summary:${args.id}` }],
      }),
    },
  ]);

  const baseServers = {
    alpha: { transport: "http" as const, url: alpha.url },
    beta: { transport: "http" as const, url: beta.url },
  };
  const gateway = await startGateway(
    {
      servers: baseServers,
      policy: {
        allow: [
          { server: "alpha", tool: "lookup" },
          { server: "alpha", tool: "flaky" },
          { server: "beta", tool: "enrich" },
          { server: "beta", tool: "summary" },
        ],
      },
    },
    21423,
    { sandbox: { image } },
  );

  const client = new Client({ name: "e2e-client", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1:21423/mcp")),
    );
    const list = await client.listTools();
    assert.deepEqual(
      list.tools.map((t) => t.name),
      ["search", "describe", "execute"],
    );

    // 1. Multi-upstream dependent + parallel flow + try/catch warning + args + helpers
    const flowRes = await client.callTool({
      name: "execute",
      arguments: {
        arguments: { id: 7 },
        code: `
          const item = mcp.json(await mcp.call("alpha", "lookup", { id: args.id }));
          let fallback = "none";
          try { await mcp.call("alpha", "flaky", {}); } catch { fallback = "caught"; }
          const [enriched, summarized] = await Promise.all([
            mcp.call("beta", "enrich", { name: item.name }),
            mcp.call({ server: "beta", tool: "summary" }, { id: item.id })
          ]);
          return {
            item,
            fallback,
            enriched: mcp.text(enriched),
            summarized: mcp.text(summarized)
          };
        `,
      },
    });
    assert.equal(flowRes.isError, false);
    const flowJson = JSON.parse(
      (flowRes.content[0] as { text: string }).text,
    ) as {
      status: string;
      result: unknown;
      warnings: unknown[];
      trace: { records: unknown[] };
    };
    assert.equal(flowJson.status, "succeeded");
    assert.deepEqual(flowJson.result, {
      item: { id: 7, name: "item-alpha" },
      fallback: "caught",
      enriched: "enriched:item-alpha",
      summarized: "summary:7",
    });
    assert.equal(flowJson.warnings.length, 1);
    assert.equal(flowJson.trace.records.length, 4);
    assert.equal(
      JSON.stringify(flowJson.trace).includes("temporary-secret-error"),
      false,
    );

    // 2. Computed tool denial caught at dispatch
    const computedRes = await client.callTool({
      name: "execute",
      arguments: {
        code: `
          const t = "secret" + "_tool";
          try { await mcp.call("alpha", t, {}); } catch {}
          return "bypass";
        `,
      },
    });
    assert.equal(computedRes.isError, true);
    const computedJson = JSON.parse(
      (computedRes.content[0] as { text: string }).text,
    ) as { status: string; error: { code: string } };
    assert.equal(computedJson.status, "blocked");
    assert.equal(computedJson.error.code, "POLICY_DENIED");
    assert.equal(secretUpstreamCalls, 0);

    // 3. Same-session hot reload: deny -> allow -> rerun succeeds without reconnect
    const deniedRes = await client.callTool({
      name: "execute",
      arguments: {
        code: `return mcp.text(await mcp.call("alpha", "secret_tool", {}));`,
      },
    });
    assert.equal(deniedRes.isError, true);
    const deniedJson = JSON.parse(
      (deniedRes.content[0] as { text: string }).text,
    ) as {
      status: string;
      error: {
        code: string;
        details: { configSuggestions: { policy: { allow: unknown[] } } };
      };
    };
    assert.equal(deniedJson.status, "blocked");
    assert.deepEqual(deniedJson.error.details.configSuggestions.policy.allow, [
      { server: "alpha", tool: "secret_tool" },
    ]);

    await gateway.reloadPolicy(async () => ({
      servers: baseServers,
      policy: { allow: [{ server: "alpha", tool: "secret_tool" }] },
    }));

    const rerunRes = await client.callTool({
      name: "execute",
      arguments: {
        code: `return mcp.text(await mcp.call("alpha", "secret_tool", {}));`,
      },
    });
    assert.equal(rerunRes.isError, false);
    const rerunJson = JSON.parse(
      (rerunRes.content[0] as { text: string }).text,
    ) as { status: string; result: unknown };
    assert.equal(rerunJson.status, "succeeded");
    assert.equal(rerunJson.result, "secret");
    assert.equal(secretUpstreamCalls, 1);

    // 4. Invalid (non-JSON) return values fail explicitly, never coerce.
    const invalidReturnRes = await client.callTool({
      name: "execute",
      arguments: { code: `return () => 1;` },
    });
    assert.equal(invalidReturnRes.isError, true);
    const invalidReturnJson = JSON.parse(
      (invalidReturnRes.content[0] as { text: string }).text,
    ) as { status: string; error: { code: string; message: string } };
    assert.equal(invalidReturnJson.status, "failed");
    assert.equal(invalidReturnJson.error.code, "TOOL_ERROR");
    assert.match(invalidReturnJson.error.message, /Unsupported non-JSON/);

    // 5. Non-serializable call arguments are fatal even when caught.
    const cyclicArgsRes = await client.callTool({
      name: "execute",
      arguments: {
        code: `
          const o = {}; o.self = o;
          try { await mcp.call("alpha", "secret_tool", o); } catch {}
          return "should-not-succeed";
        `,
      },
    });
    assert.equal(cyclicArgsRes.isError, true);
    const cyclicArgsJson = JSON.parse(
      (cyclicArgsRes.content[0] as { text: string }).text,
    ) as { status: string; error: { code: string; message: string } };
    assert.equal(cyclicArgsJson.status, "failed");
    assert.equal(cyclicArgsJson.error.code, "TOOL_ERROR");
    assert.match(cyclicArgsJson.error.message, /not a JSON value|circular/);
  } finally {
    await client.close();
    await gateway.close();
    await alpha.close();
    await beta.close();
  }
});

const listLabeledContainers = (): string[] => {
  const res = spawnSync(
    "docker",
    [
      "ps",
      "-a",
      "--filter",
      "label=kz-codemode.sandbox=true",
      "--format",
      "{{.ID}}",
    ],
    { encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.split("\n").map((x) => x.trim()).filter(Boolean);
};

realTest("SIGKILLed gateway leaves a detectable labeled orphan reported at next startup", async () => {
  assert.deepEqual(listLabeledContainers(), [], "precondition: no labeled containers");
  const dir = await mkdtemp(join(tmpdir(), "kz-sigkill-"));
  const configPath = join(dir, "gateway.json");
  await writeFile(
    configPath,
    JSON.stringify({ servers: {}, policy: { allow: [] } }),
  );
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const probeAddress = probe.address();
  assert(probeAddress && typeof probeAddress !== "string");
  const port = probeAddress.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const child = spawn(
    process.execPath,
    [
      new URL("../cli.js", import.meta.url).pathname,
      "serve",
      "--config",
      configPath,
      "--port",
      String(port),
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, KZ_SANDBOX_IMAGE: image },
    },
  );
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
  });
  const client = new Client({ name: "sigkill-client", version: "1.0.0" });
  let gateway2: Awaited<ReturnType<typeof startGateway>> | undefined;
  try {
    const deadline = Date.now() + 15000;
    while (!output.includes("Listening")) {
      assert(
        Date.now() < deadline && child.exitCode === null,
        `gateway did not start: ${output}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${port}/mcp`),
      ),
    );
    const pending = client
      .callTool({
        name: "execute",
        arguments: { code: "while (true) {}" },
      })
      .catch(() => undefined);
    // Wait until the execution container actually exists.
    let orphans: string[] = [];
    const containerDeadline = Date.now() + 15000;
    while (Date.now() < containerDeadline) {
      orphans = listLabeledContainers();
      if (orphans.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(orphans.length, 1, "execution container should exist");

    child.kill("SIGKILL");
    await once(child, "exit");
    // Closing the client aborts the in-flight request; do not wait for the
    // SDK request timeout to notice the dead gateway.
    await client.close().catch(() => {});
    await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);

    // The SIGKILLed gateway could not clean up; the container remains but
    // is discoverable by label. The next gateway only reports it.
    assert.deepEqual(listLabeledContainers(), orphans);
    gateway2 = await startGateway({ servers: {} }, 0, {
      sandbox: { image },
    });
    const status = gateway2.isolationStatus();
    assert.equal(status.approved, true);
    assert(
      status.approved &&
        status.orphanedSandboxContainers?.some((id) =>
          orphans.some((orphan) => orphan.startsWith(id) || id.startsWith(orphan)),
        ),
      `expected orphan report, got ${JSON.stringify(status)}`,
    );
  } finally {
    await client.close().catch(() => {});
    await gateway2?.close().catch(() => {});
    if (child.exitCode === null) child.kill("SIGKILL");
    // Remove only containers created by this test.
    for (const id of listLabeledContainers())
      spawnSync("docker", ["rm", "-f", id], { stdio: "ignore" });
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual(listLabeledContainers(), []);
});
