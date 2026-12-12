import { test } from "node:test";
import assert from "node:assert/strict";
import { ContainerLifecycle } from "./container-lifecycle.js";

test("closeAll only removes tracked IDs and retries failed removal", async () => {
  const calls: string[][] = [];
  let attempts = 0;
  const lifecycle = new ContainerLifecycle(async (args) => {
    calls.push(args);
    if (args[0] === "rm")
      return { code: ++attempts === 1 ? 1 : 0, stdout: "", stderr: "" };
    return attempts === 1
      ? { code: 0, stdout: "{}", stderr: "" }
      : { code: 1, stdout: "", stderr: "No such object: abc" };
  });
  lifecycle.track("abc");
  await lifecycle.closeAll();
  assert.deepEqual(calls, [
    ["rm", "-f", "abc"],
    ["inspect", "abc"],
    ["rm", "-f", "abc"],
    ["inspect", "abc"],
  ]);
  assert.deepEqual(lifecycle.activeIds(), []);
});

test("failed verification retains ownership and reports cleanup failure", async () => {
  const lifecycle = new ContainerLifecycle(async (args) => ({
    code: args[0] === "rm" ? 0 : 1,
    stdout: "",
    stderr: "daemon unavailable",
  }));
  lifecycle.track("abc");
  await assert.rejects(lifecycle.closeAll(), /cleanup/);
  assert.deepEqual(lifecycle.activeIds(), ["abc"]);
});

test("discovery never modifies discovered containers", async () => {
  const calls: string[][] = [];
  const lifecycle = new ContainerLifecycle(async (args) => {
    calls.push(args);
    return { code: 0, stdout: "other\n", stderr: "" };
  });
  assert.deepEqual(await lifecycle.discover(), ["other"]);
  await lifecycle.closeAll();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "ps");
});
