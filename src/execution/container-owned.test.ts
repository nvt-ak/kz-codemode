import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { runInContainer } from "./container.js";
import { ContainerRuntime } from "./container-runtime.js";
import type { DockerCommand } from "./container-lifecycle.js";

const imageId = `sha256:${"a".repeat(64)}`;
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
