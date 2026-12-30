import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.js", import.meta.url));

test("status reports diagnostic failures instead of the unknown-command error", async () => {
  const home = await mkdtemp(join(tmpdir(), "cli-status-"));
  try {
    const result = spawnSync(process.execPath, [cli, "status"], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home }, encoding: "utf8", timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /MCP client configuration:/);
    assert.match(result.stdout, /Managed gateway registration:/);
    assert.match(result.stderr, /Managed doctor found issues/);
    assert.doesNotMatch(result.stderr, /Operation failed\. Check the command/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("status rejects unexpected arguments with a safe actionable error", () => {
  const result = spawnSync(process.execPath, [cli, "status", "--unknown"], {
    encoding: "utf8", timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unexpected options/);
});
