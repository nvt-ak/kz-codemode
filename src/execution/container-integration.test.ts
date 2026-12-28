import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  probeContainerRuntime,
  runInContainer,
  type ContainerRunOptions,
} from "./container.js";
import { CapabilityBroker } from "./broker.js";
import { createPolicySnapshot } from "../policy.js";
import type { UpstreamEntry } from "../upstream.js";
import type { Client } from "@modelcontextprotocol/client";

const enabled = process.env.KZ_RUN_CONTAINER_TESTS === "1";
const image = process.env.KZ_SANDBOX_IMAGE || "kz-codemode-sandbox:latest";
const realTest = (name: string, fn: () => Promise<void>) =>
  test(
    name,
    {
      skip:
        !enabled &&
        "Set KZ_RUN_CONTAINER_TESTS=1 to run Docker integration tests",
    },
    fn,
  );
const onCall: ContainerRunOptions["onCall"] = async (req) => ({
  callId: "fixture",
  success: true,
  result: req.tool,
  outputBytes: 1,
});
const run = (script: string, extra: Partial<ContainerRunOptions> = {}) =>
  runInContainer({
    executionId: "integration",
    script,
    image,
    timeoutMs: 10000,
    onCall,
    ...extra,
  });

realTest(
  "real Docker basic execution and warm-image startup sample",
  async () => {
    assert.equal((await probeContainerRuntime()).available, true);
    assert.equal((await probeContainerRuntime(image)).available, true);
    const start = performance.now();
    const output = await run("return 21 * 2;");
    console.log(
      `Docker warm-image startup sample: ${(performance.now() - start).toFixed(1)} ms`,
    );
    assert.equal(output.status, "succeeded", JSON.stringify(output.error));
    assert.equal(output.result, 42);
  },
);

realTest("real Docker async calls and recoverable tool error", async () => {
  const client = {
    callTool: async (request: { arguments?: { kind?: string } }) =>
      request.arguments?.kind === "bad"
        ? {
            isError: true,
            content: [{ type: "text", text: "synthetic failure" }],
          }
        : { content: [{ type: "text", text: request.arguments?.kind }] },
  } as unknown as Client;
  const upstreams = new Map<string, UpstreamEntry>(
    ["first", "bad", "good"].map((tool) => [
      tool, { name: "s", original: { name: tool }, client, limits: {} },
    ]),
  );
  const broker = new CapabilityBroker({
    executionId: "integration",
    policy: createPolicySnapshot({
      allow: ["first", "bad", "good"].map((tool) => ({ server: "s", tool })),
    }),
    resolveTool: (server, tool) =>
      server === "s" ? upstreams.get(tool) : undefined,
  });
  const output = await run(
    `
    const first = await mcp.call('s', 'first', { kind: 'first' });
    const [failed, good] = await Promise.all([
      (async () => { try { await mcp.call('s', 'bad', { kind: 'bad' }); return 'unexpected'; } catch { return 'caught'; } })(),
      mcp.call('s', 'good', { kind: 'good' })
    ]);
    return { first, failed, good };
  `,
    { onCall: (req) => broker.invokeTool(JSON.stringify(req)) },
  );
  broker.dispose();
  assert.equal(output.status, "succeeded", JSON.stringify(output.error));
  assert.deepEqual(output.result, {
    first: { content: [{ type: "text", text: "first" }] },
    failed: "caught",
    good: { content: [{ type: "text", text: "good" }] },
  });
});

realTest(
  "real Docker denies Node globals and dynamic filesystem import",
  async () => {
    const output = await run(`
    let imported;
    try { await import('fs'); imported = true; } catch { imported = false; }
    return { require: typeof require, process: typeof process, Buffer: typeof Buffer,
      fetch: typeof fetch, WebSocket: typeof WebSocket, imported };
  `);
    assert.equal(output.status, "succeeded", JSON.stringify(output.error));
    assert.deepEqual(output.result, {
      require: "undefined",
      process: "undefined",
      Buffer: "undefined",
      fetch: "undefined",
      WebSocket: "undefined",
      imported: false,
    });
  },
);

realTest("real Docker bounds memory allocation", async () => {
  let name = "";
  const spawnFn: typeof spawn = ((
    command: string,
    args: readonly string[],
    options: object,
  ) => {
    if (command === "docker" && args[0] === "start")
      name = args[args.length - 1];
    return spawn(command, args, options);
  }) as typeof spawn;
  const start = performance.now();
  const output = await run(
    "const a = []; while (true) a.push(new Array(100000).fill(123));",
    { timeoutMs: 5000, spawnFn },
  );
  assert.notEqual(output.status, "succeeded");
  assert.ok(performance.now() - start < 15000);
  await assertContainerRemoved(name);
});

realTest("real Docker bounds result flooding", async () => {
  let name = "";
  const spawnFn: typeof spawn = ((
    command: string,
    args: readonly string[],
    options: object,
  ) => {
    if (command === "docker" && args[0] === "start")
      name = args[args.length - 1];
    return spawn(command, args, options);
  }) as typeof spawn;
  const start = performance.now();
  const output = await run("return 'x'.repeat(2 * 1024 * 1024);", { spawnFn });
  assert.equal(output.status, "failed");
  assert.ok(
    output.error?.code === "OUTPUT_LIMIT" ||
      output.error?.code === "TOOL_ERROR",
    `Unexpected error code: ${output.error?.code}`,
  );
  assert.ok(performance.now() - start < 15000);
  await assertContainerRemoved(name);
});

async function assertContainerRemoved(name: string) {
  assert.ok(name);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const inspect = spawnSync("docker", ["inspect", name], {
      encoding: "utf8",
    });
    if (
      inspect.status !== 0 &&
      inspect.stderr.toLowerCase().includes("no such object")
    )
      return;
    assert.equal(
      inspect.status,
      0,
      `docker inspect failed unexpectedly: ${inspect.stderr}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`container ${name} still exists`);
}

realTest("real Docker cancellation cleans up its container", async () => {
  const controller = new AbortController();
  let name = "";
  const spawnFn: typeof spawn = ((
    command: string,
    args: readonly string[],
    options: object,
  ) => {
    if (command === "docker" && args[0] === "start")
      name = args[args.length - 1];
    return spawn(command, args, options);
  }) as typeof spawn;
  const output = await run(
    "await mcp.call('s', 'ready', {}); while (true) {}",
    {
      signal: controller.signal,
      spawnFn,
      onCall: async () => {
        controller.abort();
        return { callId: "ready", success: true, outputBytes: 0 };
      },
    },
  );
  assert.equal(output.status, "cancelled");
  await assertContainerRemoved(name);
});

realTest("real Docker crash cleans up its container", async () => {
  let name = "";
  const spawnFn: typeof spawn = ((
    command: string,
    args: readonly string[],
    options: object,
  ) => {
    if (command === "docker" && args[0] === "start")
      name = args[args.length - 1];
    return spawn(command, args, options);
  }) as typeof spawn;
  const output = await run(
    "await mcp.call('s', 'ready', {}); while (true) {}",
    {
      spawnFn,
      onCall: async () => {
        const killed = spawnSync("docker", ["kill", name], {
          encoding: "utf8",
        });
        assert.equal(killed.status, 0, killed.stderr);
        return { callId: "ready", success: true, outputBytes: 0 };
      },
    },
  );
  assert.equal(output.status, "failed");
  await assertContainerRemoved(name);
});

realTest("real Docker timeout cleans up its container", async () => {
  let name = "";
  const spawnFn: typeof spawn = ((
    command: string,
    args: readonly string[],
    options: object,
  ) => {
    if (command === "docker" && args[0] === "start")
      name = args[args.length - 1];
    return spawn(command, args, options);
  }) as typeof spawn;
  const output = await run("while(true) {}", { timeoutMs: 1500, spawnFn });
  assert.equal(output.status, "timed_out");
  assert.ok(name);
  // Cleanup is asynchronous after the runtime returns.
  let exists = true;
  for (let i = 0; i < 30 && exists; i++) {
    exists =
      spawnSync("docker", ["inspect", name], { stdio: "ignore" }).status === 0;
    if (exists) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(exists, false, `container ${name} still exists`);
});
