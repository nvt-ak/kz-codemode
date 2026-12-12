import { test } from "node:test";
import assert from "node:assert/strict";
import { probeProfile } from "./container-profile.js";

const id = "a".repeat(64);
test("unsupported profile is reported unavailable and created probe is removed", async () => {
  const calls: string[][] = [];
  const result = await probeProfile(
    "sha256:" + "b".repeat(64),
    async (args) => {
      calls.push(args);
      if (args[0] === "create") return { code: 0, stdout: id, stderr: "" };
      if (args[0] === "start")
        return { code: 1, stdout: "", stderr: "unsupported security option" };
      return {
        code: args[0] === "inspect" ? 1 : 0,
        stdout: "",
        stderr: "No such object",
      };
    },
  );
  const createArgs = calls.find((args) => args[0] === "create");
  assert(createArgs?.includes("--name"));
  assert(createArgs?.some((arg) => arg.startsWith("kz-codemode.owner=")));
  assert.equal(result.available, false);
  assert.match(result.reason ?? "", /unsupported/);
  assert.deepEqual(
    calls.filter((x) => x[0] === "rm"),
    [["rm", "-f", id]],
  );
});
