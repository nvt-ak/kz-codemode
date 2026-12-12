import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveContainerImage } from "./container-image.js";

const first = "sha256:" + "a".repeat(64);
const second = "sha256:" + "b".repeat(64);
test("resolves a mutable tag once to immutable image identity", async () => {
  let calls = 0;
  const image = await resolveContainerImage(
    "fixture:tag",
    undefined,
    async () => ({
      code: 0,
      stdout: `${++calls === 1 ? first : second}\n`,
      stderr: "",
    }),
  );
  assert.equal(image, first);
  assert.equal(calls, 1);
});
test("rejects mismatched configured identity", async () => {
  await assert.rejects(
    resolveContainerImage("fixture:tag", second, async () => ({
      code: 0,
      stdout: first,
      stderr: "",
    })),
    /mismatch/,
  );
});
test("rejects missing and malformed image identities", async () => {
  await assert.rejects(
    resolveContainerImage("", undefined, async () => ({
      code: 0,
      stdout: first,
      stderr: "",
    })),
    /required/,
  );
  await assert.rejects(
    resolveContainerImage("fixture:tag", undefined, async () => ({
      code: 0,
      stdout: "bad",
      stderr: "",
    })),
    /identity/,
  );
});
