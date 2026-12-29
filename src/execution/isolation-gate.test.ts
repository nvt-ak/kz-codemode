import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type { Client } from "@modelcontextprotocol/client";
import { verifyIsolationProfileGate } from "./profile-gate.js";
import { runInContainer } from "./container.js";
import { ContainerRuntime } from "./container-runtime.js";
import type { DockerCommand } from "./container-lifecycle.js";
import { executeCode } from "./runner.js";
import { createPolicySnapshot } from "../policy.js";
import type { UpstreamEntry } from "../upstream.js";

const enabled = process.env.KZ_RUN_CONTAINER_TESTS === "1";
const image = process.env.KZ_SANDBOX_IMAGE || "kz-codemode-sandbox:latest";
const realTest = (name: string, fn: () => Promise<void>) =>
  test(
    name,
    {
      skip:
        !enabled &&
        "Set KZ_RUN_CONTAINER_TESTS=1 to run Docker isolation gate tests",
    },
    fn,
  );

const validImageId = `sha256:${"a".repeat(64)}`;
const validContainerId = "b".repeat(64);

for (const [daemonArch, imageArch, expectedPlatform] of [
  ["x86_64", "amd64", "linux/amd64"],
  ["aarch64", "arm64", "linux/arm64"],
  ["x86_64", "arm64", undefined],
  ["aarch64", "amd64", undefined],
] as const) {
  test(`profile gate checks daemon ${daemonArch} against image ${imageArch}`, async () => {
    const expected = { code: 0, stdout: "", stderr: "" };
    const command: DockerCommand = async (args) => {
      switch (args[0]) {
        case "info": return { ...expected, stdout: `29.8.2|linux|${daemonArch}` };
        case "image": return { ...expected, stdout: args.includes("{{.Id}}") ? validImageId : `linux|${imageArch}` };
        case "create":
          assert.ok(expectedPlatform, "A foreign image must not reach the probe");
          return { ...expected, stdout: validContainerId };
        case "inspect": return { code: 1, stdout: "", stderr: "No such container" };
        default: return expected;
      }
    };
    const result = await verifyIsolationProfileGate({ image, dockerCommand: command });
    if (expectedPlatform) {
      assert.deepEqual(result, {
        approved: true,
        profileId: `docker-${expectedPlatform.replace("/", "-")}-quickjs-0.32.0`,
        imageId: validImageId,
        platform: expectedPlatform,
        serverVersion: "29.8.2",
      });
    } else {
      assert.equal(result.approved, false);
      if (!result.approved) assert.match(result.reason, /Unsupported host\/image profile/);
    }
  });
}

test("profile gate fails closed on unsupported OS/arch", async () => {
  const command: DockerCommand = async (args) => {
    if (args[0] === "info")
      return { code: 0, stdout: "29.8.2|linux|s390x", stderr: "" };
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.includes("{{.Id}}"))
        return { code: 0, stdout: validImageId, stderr: "" };
      return { code: 0, stdout: "linux|s390x", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await verifyIsolationProfileGate({
    image: "kz-codemode-sandbox:latest",
    dockerCommand: command,
  });
  assert.equal(result.approved, false);
  if (!result.approved) {
    assert.match(result.reason, /Unsupported host\/image profile/);
  }
});

test("profile gate fails closed on expectedImageId mismatch", async () => {
  const command: DockerCommand = async (args) => {
    if (args[0] === "info")
      return { code: 0, stdout: "29.8.2|linux|arm64", stderr: "" };
    if (args[0] === "image")
      return { code: 0, stdout: validImageId, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await verifyIsolationProfileGate({
    image: "kz-codemode-sandbox:latest",
    expectedImageId: `sha256:${"f".repeat(64)}`,
    dockerCommand: command,
  });
  assert.equal(result.approved, false);
  if (!result.approved) {
    assert.match(result.reason, /mismatch/i);
  }
});

test("profile gate fails closed when hardened probe fails", async () => {
  const command: DockerCommand = async (args) => {
    if (args[0] === "info")
      return { code: 0, stdout: "29.8.2|linux|arm64", stderr: "" };
    if (args[0] === "image") {
      if (args.includes("{{.Id}}"))
        return { code: 0, stdout: validImageId, stderr: "" };
      return { code: 0, stdout: "linux|arm64", stderr: "" };
    }
    if (args[0] === "create")
      return { code: 0, stdout: validContainerId, stderr: "" };
    if (args[0] === "start")
      return { code: 1, stdout: "", stderr: "no-new-privileges denied" };
    if (args[0] === "inspect")
      return { code: 1, stdout: "", stderr: "No such container" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await verifyIsolationProfileGate({
    image: "kz-codemode-sandbox:latest",
    dockerCommand: command,
  });
  assert.equal(result.approved, false);
  if (!result.approved) {
    assert.match(result.reason, /no-new-privileges denied/);
  }
});

test("runInContainer blocks newline-delimited stdout flood > 1MB", async () => {
  const command: DockerCommand = async (args) => {
    if (args[0] === "image")
      return { code: 0, stdout: validImageId, stderr: "" };
    if (args[0] === "create")
      return { code: 0, stdout: validContainerId, stderr: "" };
    if (args[0] === "inspect")
      return { code: 1, stdout: "", stderr: "No such container" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const mockChild = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: () => boolean;
  };
  mockChild.stdin = new PassThrough();
  mockChild.stdout = new PassThrough();
  mockChild.stderr = new PassThrough();
  mockChild.kill = () => true;

  const execPromise = runInContainer({
    image: "sandbox-test",
    executionId: "flood-lines",
    script: "return 1;",
    dockerCommand: command,
    spawnFn: (() => mockChild) as unknown as typeof spawn,
    onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }),
  });

  setTimeout(() => {
    const lineChunk = `${"a".repeat(1023)}\n`.repeat(1025);
    mockChild.stdout.emit("data", Buffer.from(lineChunk));
  }, 10);

  const output = await execPromise;
  assert.equal(output.status, "failed");
  assert.equal(output.error?.code, "OUTPUT_LIMIT");
});

test("runInContainer ignores spoofed executionId from container stdout and fails closed on silent exit 0", async () => {
  const command: DockerCommand = async (args) => {
    if (args[0] === "image")
      return { code: 0, stdout: validImageId, stderr: "" };
    if (args[0] === "create")
      return { code: 0, stdout: validContainerId, stderr: "" };
    if (args[0] === "inspect")
      return { code: 1, stdout: "", stderr: "No such container" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const seenExecutionIds: string[] = [];
  const mockChild = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: () => boolean;
  };
  mockChild.stdin = new PassThrough();
  mockChild.stdout = new PassThrough();
  mockChild.stderr = new PassThrough();
  mockChild.kill = () => true;

  const execPromise = runInContainer({
    image: "sandbox-test",
    executionId: "authoritative-exec-id",
    script: "return 1;",
    dockerCommand: command,
    spawnFn: (() => mockChild) as unknown as typeof spawn,
    onCall: async (req) => {
      seenExecutionIds.push(req.executionId);
      return { callId: "c1", success: true, outputBytes: 0 };
    },
  });

  setTimeout(() => {
    mockChild.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          type: "call",
          callId: "c1",
          executionId: "spoofed-exec-id",
          server: "s",
          tool: "t",
        }) + "\n",
      ),
    );
    setTimeout(() => {
      mockChild.emit("close", 0);
    }, 10);
  }, 10);

  const output = await execPromise;
  assert.deepEqual(seenExecutionIds, ["authoritative-exec-id"]);
  assert.equal(output.status, "failed");
  assert.equal(output.error?.code, "TRANSPORT_ERROR");
});

async function assertContainerRemoved(name: string) {
  assert.ok(name, "expected container name to be captured");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const inspect = spawnSync("docker", ["inspect", name], {
      encoding: "utf8",
    });
    if (
      inspect.status !== 0 &&
      inspect.stderr.toLowerCase().includes("no such object")
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`container ${name} still exists`);
}

realTest(
  "real Docker profile gate approves supported image and rejects mismatch",
  async () => {
    const approved = await verifyIsolationProfileGate({ image });
    assert.equal(approved.approved, true, JSON.stringify(approved));
    if (approved.approved) {
      const expectedPlatform = process.env.KZ_TEST_SANDBOX_PLATFORM;
      if (expectedPlatform) assert.equal(approved.platform, expectedPlatform);
      const mismatched = await verifyIsolationProfileGate({
        image,
        expectedImageId: `sha256:${"0".repeat(64)}`,
      });
      assert.equal(mismatched.approved, false);
    }
  },
);

realTest(
  "real Docker protects host canary and denies process/network/fs/socket access",
  async () => {
    const canaryDir = mkdtempSync(join(tmpdir(), "kz-canary-"));
    const canaryPath = join(canaryDir, "secret.txt");
    writeFileSync(canaryPath, "HOST_CANARY_SECRET_VALUE", "utf8");
    try {
      const output = await runInContainer({
        executionId: "iso-canary",
        image,
        timeoutMs: 10000,
        onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }),
        script: `
        const errors = [];
        for (const mod of ["fs", "node:fs", "child_process", "net", "http", "https"]) {
          try { await import(mod); errors.push("imported:" + mod); } catch {}
        }
        return {
          errors,
          hasProcess: typeof process !== "undefined",
          hasRequire: typeof require !== "undefined",
          hasDeno: typeof Deno !== "undefined",
          hasBun: typeof Bun !== "undefined",
          hasFetch: typeof fetch !== "undefined",
          hasWebSocket: typeof WebSocket !== "undefined",
          canaryPath: ${JSON.stringify(canaryPath)}
        };
      `,
      });
      assert.equal(output.status, "succeeded", JSON.stringify(output.error));
      assert.deepEqual(output.result, {
        errors: [],
        hasProcess: false,
        hasRequire: false,
        hasDeno: false,
        hasBun: false,
        hasFetch: false,
        hasWebSocket: false,
        canaryPath,
      });
      assert.equal(
        readFileSync(canaryPath, "utf8"),
        "HOST_CANARY_SECRET_VALUE",
      );
    } finally {
      rmSync(canaryDir, { recursive: true, force: true });
    }
  },
);

realTest(
  "real Docker blocks deep/malformed args and tool identity confusion",
  async () => {
    let upstreamCalls = 0;
    const upstreams = new Map<string, UpstreamEntry>([
      [
        "s",
        {
          name: "s",
          original: { name: "fixture" },
          client: {
            callTool: async () => {
              upstreamCalls++;
              return { content: [{ type: "text", text: "ok" }] };
            },
          } as unknown as Client,
          limits: {},
        },
      ],
    ]);
    const policy = createPolicySnapshot({
      allow: [{ server: "s", tool: "allowed" }],
    });

    // Deeply nested (> 32) argument object
    const deepRes = await executeCode({
      image,
      executionId: "iso-deep-args",
      policy,
      resolveTool: (server, tool) =>
        server === "s" && tool === "allowed" ? upstreams.get(server) : undefined,
      script: `
      let obj = { v: 1 };
      for (let i = 0; i < 40; i++) obj = { nested: obj };
      try { await mcp.call("s", "allowed", obj); } catch {}
      return "should-not-succeed";
    `,
    });
    assert.equal(deepRes.output.status, "failed");
    assert.equal(deepRes.output.error?.code, "TOOL_ERROR");
    assert.equal(upstreamCalls, 0);

    // Tool identity confusion (wildcard / null byte)
    for (const confusedTool of ["*", "allowed\0", ""]) {
      const res = await executeCode({
        image,
        executionId: `iso-identity-${confusedTool.length}`,
        policy,
        resolveTool: (server, tool) =>
        server === "s" && tool === "allowed" ? upstreams.get(server) : undefined,
        script: `try { await mcp.call("s", ${JSON.stringify(confusedTool)}, {}); } catch {} return "bypass";`,
      });
      assert.notEqual(res.output.status, "succeeded");
      assert.equal(upstreamCalls, 0);
    }
  },
);

realTest(
  "real Docker bounds promise/microtask flood and removes container",
  async () => {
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
    const output = await runInContainer({
      executionId: "iso-microtask-flood",
      image,
      timeoutMs: 1500,
      spawnFn,
      onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }),
      script:
        "function spin(){ return Promise.resolve().then(spin); } return spin();",
    });
    assert.ok(
      output.status === "failed" || output.status === "timed_out",
      `Expected failed or timed_out, got ${output.status}`,
    );
    await assertContainerRemoved(name);
  },
);

realTest("real Docker enforces parallel aggregate byte quota", async () => {
  const upstreams = new Map<string, UpstreamEntry>([
    [
      "s",
      {
        name: "s",
        original: { name: "fixture" },
        client: {
          callTool: async () => ({
            content: [{ type: "text", text: "x".repeat(200) }],
          }),
        } as unknown as Client,
        limits: {},
      },
    ],
  ]);
  const res = await executeCode({
    image,
    executionId: "iso-parallel-quota",
    policy: createPolicySnapshot({ allow: [{ server: "s", tool: "t" }] }),
    resolveTool: (server, tool) =>
      server === "s" && tool === "t" ? upstreams.get(server) : undefined,
    quotas: { maxAggregateBytes: 250, maxConcurrency: 4 },
    script: `
      try {
        await Promise.all([
          mcp.call("s", "t", {}),
          mcp.call("s", "t", {}),
          mcp.call("s", "t", {})
        ]);
      } catch {}
      return "should-fail";
    `,
  });
  assert.equal(res.output.status, "failed");
  assert.equal(res.output.error?.code, "QUOTA_EXCEEDED");
});

realTest(
  "real Docker ContainerRuntime.closeAll cleans up active execution",
  async () => {
    const runtime = new ContainerRuntime();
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
    let startedResolve!: () => void;
    const startedPromise = new Promise<void>((r) => {
      startedResolve = r;
    });

    const execPromise = runInContainer({
      executionId: "iso-runtime-shutdown",
      image,
      runtime,
      timeoutMs: 10000,
      spawnFn,
      onCall: async () => {
        startedResolve();
        return { callId: "ready", success: true, outputBytes: 0 };
      },
      script: "await mcp.call('s', 'ready', {}); while (true) {}",
    });

    await startedPromise;
    await runtime.closeAll();
    const output = await execPromise;
    assert.equal(output.status, "cancelled");
    await assertContainerRemoved(name);
  },
);
