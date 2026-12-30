import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { assertManagedStorage, managedDirectory, parseSetupArguments } from "./managed-setup.js";
import { oauthDefaultDirectory } from "./oauth-store-path.js";

test("custom XDG legacy data blocks CLI without exposing or changing contents", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-xdg-"));
  try {
    const xdg = join(home, "custom-config");
    await mkdir(join(xdg, "kz-codemode"), { recursive: true });
    const manifest = join(xdg, "kz-codemode", "manifest.json");
    await writeFile(manifest, "private fixture");
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./cli.js", import.meta.url)), "status"], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg }, encoding: "utf8", timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Legacy managed storage detected/);
    assert.doesNotMatch(result.stderr, /private fixture/);
    assert.equal(await readFile(manifest, "utf8"), "private fixture");
  } finally { await rm(home, { recursive: true, force: true }); }
});

for (const scenario of ["fresh", "oauth", "empty-legacy", "mac-legacy", "linux-legacy", "both"]) {
  test(`managed storage cutover: ${scenario}`, async () => {
    const home = await mkdtemp(join(tmpdir(), "managed-directory-"));
    try {
      const target = join(home, ".kz-codemode");
      const legacy = join(home, scenario === "linux-legacy" ? ".config/kz-codemode" : "Library/Application Support/kz-codemode");
      if (["empty-legacy", "mac-legacy", "linux-legacy", "both"].includes(scenario)) {
        await mkdir(legacy, { recursive: true });
        if (scenario !== "empty-legacy") await writeFile(join(legacy, "manifest.json"), "legacy fixture");
      }
      if (["oauth", "both"].includes(scenario)) {
        await mkdir(join(target, "oauth"), { recursive: true });
        await writeFile(join(target, "oauth", "fixture"), "unchanged credential");
      }
      if (["mac-legacy", "linux-legacy", "both"].includes(scenario)) {
        assert.throws(() => assertManagedStorage(home), /Legacy managed storage detected/);
        assert.equal(managedDirectory(home), target);
        assert.equal(await readFile(join(legacy, "manifest.json"), "utf8"), "legacy fixture");
      } else {
        assertManagedStorage(home);
        assert.equal(managedDirectory(home), target);
        assert.equal(parseSetupArguments(["--dry-run"], home).dir, target);
        assert.equal(oauthDefaultDirectory(home), join(target, "oauth"));
      }
      if (["oauth", "both"].includes(scenario))
        assert.equal(await readFile(join(target, "oauth", "fixture"), "utf8"), "unchanged credential");
    } finally { await rm(home, { recursive: true, force: true }); }
  });
}
