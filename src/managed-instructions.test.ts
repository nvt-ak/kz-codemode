import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planInstructions } from "./managed-instructions.js";
import {
  applyMigration,
  rollbackMigration,
  withMigrationLock,
} from "./managed-transaction.js";

test("instruction migration preserves content, is idempotent and rolls back new files", async () => {
  const root = await mkdtemp(join(tmpdir(), "instructions-"));
  try {
    const agents = join(root, "AGENTS.md"),
      claude = join(root, "CLAUDE.md");
    await writeFile(agents, "# Existing instructions\nKeep this.\n");
    const entries = await planInstructions([root, root]);
    assert.equal(entries.length, 2);
    assert.equal(
      await readFile(agents, "utf8"),
      "# Existing instructions\nKeep this.\n",
    );
    await assert.rejects(readFile(claude), { code: "ENOENT" });
    const dir = join(root, "state");
    await withMigrationLock(dir, () => applyMigration(dir, entries));
    assert.match(
      await readFile(agents, "utf8"),
      /^# Existing instructions\nKeep this\.\n/,
    );
    assert.match(await readFile(claude, "utf8"), /mcp\.call/);
    assert.deepEqual(await planInstructions([root]), []);
    await rollbackMigration(dir);
    assert.equal(
      await readFile(agents, "utf8"),
      "# Existing instructions\nKeep this.\n",
    );
    await assert.rejects(readFile(claude), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("managed block updates preserve surrounding text and reject malformed markers or symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "instructions-"));
  try {
    const path = join(root, "AGENTS.md");
    await writeFile(
      path,
      "before\n<!-- kz-codemode:start -->\nold\n<!-- kz-codemode:end -->\nafter\n",
    );
    const entries = await planInstructions([root]);
    assert.match(entries[0].replacement, /^before\n<!-- kz-codemode:start -->/);
    assert.match(entries[0].replacement, /<!-- kz-codemode:end -->\nafter\n$/);
    assert.ok(!entries[0].replacement.includes("\nold\n"));
    await writeFile(path, "<!-- kz-codemode:start -->\nbroken");
    await assert.rejects(planInstructions([root]), /Invalid.*markers/);
    await rm(path);
    await symlink(join(root, "outside"), path);
    await assert.rejects(planInstructions([root]), /non-regular/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("created instruction rollback preserves concurrent edits and failed cutover restores files", async () => {
  const root = await mkdtemp(join(tmpdir(), "instructions-"));
  try {
    const dir = join(root, "state");
    const entries = await planInstructions([root]);
    await assert.rejects(
      withMigrationLock(dir, () =>
        applyMigration(dir, entries, async () => {
          throw new Error("cutover failure");
        }),
      ),
      /cutover failure/,
    );
    for (const entry of entries)
      await assert.rejects(readFile(entry.path), { code: "ENOENT" });
    await rm(dir, { recursive: true });
    await withMigrationLock(dir, () => applyMigration(dir, entries));
    await writeFile(entries[0].path, "human edit");
    await assert.rejects(rollbackMigration(dir), /Rollback conflict/);
    assert.equal(await readFile(entries[0].path, "utf8"), "human edit");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
