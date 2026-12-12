import { test } from "node:test";
import assert from "node:assert/strict";
import { runInContainer } from "./container.js";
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
