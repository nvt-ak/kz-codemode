import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { runInContainer } from "./container.js";
import { ContainerRuntime } from "./container-runtime.js";
import type { DockerCommand } from "./container-lifecycle.js";

const imageId = `sha256:${"a".repeat(64)}`;

test("runtime retries unresolved exact ownership and rejects foreign replacement", async () => {
  const runtime = new ContainerRuntime();
  const id = "b".repeat(64);
  let token = "", name = "", inspections = 0, foreign = true, removed = false;
  const command: DockerCommand = async (args) => {
    if (args[0] === "image") return { code: 0, stdout: imageId, stderr: "" };
    if (args[0] === "create") {
      token = args[args.indexOf("--label") + 1].split("=")[1];
      name = args[args.indexOf("--name") + 1];
      throw new Error("ambiguous create");
    }
    if (args[0] === "rm") { assert.equal(args[2], id); removed = true; return { code: 0, stdout: "", stderr: "" }; }
    if (args[0] === "inspect" && args[1] === id && removed) return { code: 1, stdout: "", stderr: "No such container" };
    if (args[0] === "inspect" && ++inspections <= 3) throw new Error("unavailable");
    return { code: 0, stdout: JSON.stringify({ Id: id, Name: `/${name}`, Config: { Labels: { "kz-codemode.owner": foreign ? "foreign" : token, "kz-codemode.sandbox": "true" } } }), stderr: "" };
  };
  const result = await runInContainer({ image: "test", executionId: "retry", script: "return 1", dockerCommand: command, runtime, onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }) });
  assert.deepEqual(result.error?.details, { cleanup: "pending" });
  await assert.rejects(runtime.closeAll());
  assert.equal(removed, false);
  foreign = false;
  await runtime.closeAll();
  assert.equal(removed, true);
});

test("owned execution awaits create, immutable start and verified cleanup", async () => {
  const commands: string[][] = [];
  const command: DockerCommand = async (args) => {
    commands.push(args);
    if (args[0] === "image") return { code: 0, stdout: imageId, stderr: "" };
    if (args[0] === "create")
      return { code: 1, stdout: "", stderr: "intentional create failure" };
    return { code: 1, stdout: "", stderr: "No such container" };
  };
  const result = await runInContainer({
    image: "test-image",
    executionId: "owned-test",
    script: "return 1;",
    dockerCommand: command,
    onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }),
  });
  assert.equal(result.status, "failed");
  assert.equal(result.error?.code, "TRANSPORT_ERROR");
  assert.deepEqual(result.error?.details, { cleanup: "pending" });
  assert.equal(commands[0]?.[0], "image");
  assert(
    commands.some((args) => args[0] === "create" && args.at(-1) === imageId),
  );
  assert(!commands.some((args) => args[0] === "run"));
  assert(!commands.some((args) => args[0] === "rm"));
});

test("closeAll waits for aborted create recovery and removal", async () => {
  const runtime = new ContainerRuntime();
  const containerId = "c".repeat(64);
  let createStarted!: () => void;
  const creating = new Promise<void>((resolve) => { createStarted = resolve; });
  let inspectStarted!: () => void;
  const inspecting = new Promise<void>((resolve) => { inspectStarted = resolve; });
  let releaseInspect!: () => void;
  const inspectGate = new Promise<void>((resolve) => { releaseInspect = resolve; });
  let removeStarted!: () => void;
  const removing = new Promise<void>((resolve) => { removeStarted = resolve; });
  let releaseRemove!: () => void;
  const removeGate = new Promise<void>((resolve) => { releaseRemove = resolve; });
  let name = "";
  let token = "";
  let removed = false;
  const command: DockerCommand = async (args, options) => {
    if (args[0] === "image") return { code: 0, stdout: imageId, stderr: "" };
    if (args[0] === "create") {
      const containerName = args[args.indexOf("--name") + 1];
      const ownerLabel = args.find((arg) => arg.startsWith("kz-codemode.owner="));
      assert.ok(containerName);
      assert.ok(ownerLabel);
      const ownerToken = ownerLabel.split("=")[1];
      assert.ok(ownerToken);
      name = containerName;
      token = ownerToken;
      assert.ok(options?.signal);
      const signal = options.signal;
      createStarted();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    if (args[0] === "inspect") {
      inspectStarted();
      await inspectGate;
      // Real Docker: inspecting a removed container by ID fails.
      if (removed && args[1] === containerId)
        return { code: 1, stdout: "", stderr: "No such container" };
      return { code: 0, stdout: JSON.stringify([{ Id: containerId, Name: `/${name}`, Config: { Labels: { "kz-codemode.owner": token, "kz-codemode.sandbox": "true" } } }]), stderr: "" };
    }
    if (args[0] === "rm") {
      assert.equal(args.at(-1), containerId);
      removeStarted();
      await removeGate;
      removed = true;
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected command: ${args[0]}`);
  };
  const execution = runInContainer({ image: "test-image", executionId: "inflight-create", script: "", dockerCommand: command, runtime, onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }) });
  await creating;
  let closed = false;
  const close = runtime.closeAll().then(() => { closed = true; });
  try {
    await inspecting;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed, false, "closeAll returned before recovery inspection completed");
    releaseInspect();
    await removing;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed, false, "closeAll returned before recovered container removal completed");
  } finally {
    releaseInspect();
    releaseRemove();
    await Promise.all([close, execution]);
  }
  assert.equal((await execution).status, "cancelled");
});

test("unserializable arguments fail before acquiring an image or container", async () => {
  const commands: string[][] = [];
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const result = await runInContainer({
    image: "test-image", executionId: "invalid-arguments", script: "", arguments: circular,
    dockerCommand: async (args) => { commands.push(args); throw new Error("Docker must not be called"); },
    onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }),
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(commands, []);
});

test("closeAll setup recovery fails rejects runtime closeAll", async () => {
  const runtime = new ContainerRuntime();
  let createStarted!: () => void;
  const creating = new Promise<void>((resolve) => { createStarted = resolve; });
  const command: DockerCommand = async (args, options) => {
    if (args[0] === "image") return { code: 0, stdout: imageId, stderr: "" };
    if (args[0] === "create") {
      assert.ok(options?.signal);
      const signal = options.signal;
      createStarted();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    if (args[0] === "inspect") {
      throw new Error("inspect failed");
    }
    throw new Error(`Unexpected command: ${args[0]}`);
  };
  const execution = runInContainer({
    image: "test-image",
    executionId: "cleanup-pending-fail",
    script: "",
    dockerCommand: command,
    runtime,
    onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }),
  });
  await creating;
  await assert.rejects(async () => {
    await runtime.closeAll();
  });
  const result = await execution;
  assert.equal(result.status, "failed");
  assert.deepEqual(result.error?.details, { cleanup: "pending" });
});

test("runtime retries failed owned cleanup and unregisters after success", async () => {
  const containerId = "d".repeat(64);
  let removals = 0;
  const command: DockerCommand = async (args) => {
    if (args[0] === "image") return { code: 0, stdout: imageId, stderr: "" };
    if (args[0] === "create") return { code: 0, stdout: containerId, stderr: "" };
    if (args[0] === "rm") { removals++; assert.equal(args[2], containerId); }
    if (args[0] === "inspect") return removals < 3
      ? { code: 0, stdout: "exists", stderr: "" }
      : { code: 1, stdout: "", stderr: "No such container" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const runtime = new ContainerRuntime();
  const result = await runInContainer({
    image: "test-image", executionId: "cleanup-retry", script: "", dockerCommand: command, runtime,
    spawnFn: (() => { throw new Error("spawn failed"); }) as typeof import("node:child_process").spawn,
    onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }),
  });
  assert.deepEqual(result.error?.details, { cleanup: "pending" });
  assert.equal(removals, 2);
  await runtime.closeAll();
  assert.equal(removals, 3);
  await runtime.closeAll();
  assert.equal(removals, 3);
});

test("unexpected execution rejection verifies owned cleanup before returning", async () => {
  const containerId = "e".repeat(64);
  const commands: string[][] = [];
  const command: DockerCommand = async (args) => {
    commands.push(args);
    if (args[0] === "image") return { code: 0, stdout: imageId, stderr: "" };
    if (args[0] === "create") return { code: 0, stdout: containerId, stderr: "" };
    if (args[0] === "inspect") return { code: 1, stdout: "", stderr: "No such container" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await runInContainer({
    image: "test-image", executionId: "unexpected-failure", script: "", dockerCommand: command,
    spawnFn: (() => ({ on() { throw new Error("unexpected child failure"); } })) as unknown as typeof import("node:child_process").spawn,
    onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }),
  });
  assert.equal(result.status, "failed");
  assert.match(result.error?.message ?? "", /unexpected child failure/);
  assert.ok(commands.some((args) => args[0] === "rm" && args[2] === containerId));
  assert.ok(commands.some((args) => args[0] === "inspect" && args[1] === containerId));
});

test("ContainerRuntime.closeAll aborts and cleans up active runInContainer", async () => {
  const containerId = "b".repeat(64);
  const commands: string[][] = [];
  const command: DockerCommand = async (args) => {
    commands.push(args);
    if (args[0] === "image") return { code: 0, stdout: imageId, stderr: "" };
    if (args[0] === "create") return { code: 0, stdout: containerId, stderr: "" };
    if (args[0] === "rm") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "inspect")
      return { code: 1, stdout: "", stderr: "No such container" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const runtime = new ContainerRuntime();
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
    image: "test-image",
    executionId: "runtime-close-test",
    script: "while(true){}",
    dockerCommand: command,
    runtime,
    spawnFn: (() => mockChild) as unknown as typeof import("node:child_process").spawn,
    onCall: async () => ({ callId: "c", success: true, outputBytes: 0 }),
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  await runtime.closeAll();
  const result = await execPromise;
  assert.equal(result.status, "cancelled");
  assert.ok(commands.some((args) => args[0] === "rm" && args.includes(containerId)));
});
