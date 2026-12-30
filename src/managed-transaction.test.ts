import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyMigration,
  acceptClientMetadata,
  verifyActiveMigration,
  recoverPreparingMigration,
  rollbackMigration,
  withMigrationLock,
} from "./managed-transaction.js";
import {
  doctor,
  parseSetupArguments as parseArguments,
  rollback,
  setup,
} from "./managed-setup.js";
import type { SetupOptions } from "./managed-setup.js";
import type { Config } from "./config.js";

for (const dryRun of [false, true]) {
  test(`setup force accepts client metadata (dry-run=${dryRun})`, async () => {
    const home = await mkdtemp(join(tmpdir(), "setup-force-"));
    try {
      const path = join(home, "mcp.json"), dir = join(home, "state");
      const managed = JSON.stringify({ mcpServers: { "kz-codemode": {
        type: "http", url: "http://127.0.0.1:20219/mcp", headers: { Authorization: "Bearer fixture" },
      } } }, null, 2) + "\n";
      await writeFile(path, "original");
      const canonicalPath = await realpath(path);
      await withMigrationLock(dir, () => applyMigration(dir, [
        { path, original: "original", replacement: managed, mode: 0o600 },
      ], undefined, undefined, undefined, [canonicalPath]));
      const edited = JSON.stringify({ ...JSON.parse(managed), disabledServers: ["other"] });
      await writeFile(path, edited);
      const options = parseArguments(["--source", path, "--force", ...(dryRun ? ["--dry-run"] : [])], home);
      options.dir = dir;
      const seam = {
        prepare: async () => { throw new Error("must not prepare"); },
        stop: async () => {}, ensure: async () => {}, check: async () => {},
      };
      if (!dryRun) await assert.rejects(setup(options, seam), /acknowledge-closed-writers/);
      options.acknowledgeWriters = true;
      await setup(options, seam);
      assert.equal(await readFile(path, "utf8"), edited);
      if (dryRun) await assert.rejects(verifyActiveMigration(dir));
      else await verifyActiveMigration(dir);
    } finally { await rm(home, { recursive: true, force: true }); }
  });
}

test("setup force rejects numeric precision drift without changing source, manifest or backups", async () => {
  const home = await mkdtemp(join(tmpdir(), "force-precision-"));
  try {
    const path = await realpath(home).then(root => join(root, "mcp.json"));
    const dir = join(home, "state");
    const root = { unrelated: { counter: 1 }, mcpServers: {
      "kz-codemode": { url: "http://127.0.0.1:20219/mcp" },
    } };
    await writeFile(path, "original");
    await withMigrationLock(dir, () => applyMigration(dir, [
      { path, original: "original", replacement: JSON.stringify(root, null, 2) + "\n", mode: 0o600 },
    ], undefined, undefined, undefined, [path]));
    const edited = JSON.stringify({ ...root, disabledServers: ["other"] }).replace('"counter":1', '"counter":1.0000000000000001');
    await writeFile(path, edited);
    const manifest = join(dir, "manifest.json"), backups = join(dir, "backups");
    const baseline = await readFile(manifest, "utf8");
    const backupNames = await readdir(backups);
    const backup = await readFile(join(backups, "0.bak"), "utf8");
    for (const dryRun of [false, true]) {
      const options = parseArguments(["--source", path, "--force", "--acknowledge-closed-writers", ...(dryRun ? ["--dry-run"] : [])], home);
      await assert.rejects(setup({ ...options, dir }), /cannot accept JSON numeric values that would lose precision/);
      assert.equal(await readFile(path, "utf8"), edited);
      assert.equal(await readFile(manifest, "utf8"), baseline);
      assert.deepEqual(await readdir(backups), backupNames);
      assert.equal(await readFile(join(backups, "0.bak"), "utf8"), backup);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

for (const scenario of ["metadata", "repeat", "dry-run", "endpoint", "token", "disabled", "missing", "selection", "backup"]) {
  test(`force checksum acceptance: ${scenario}`, async () => {
    const home = await mkdtemp(join(tmpdir(), "force-checksum-"));
    try {
      const dir = join(home, "state"), path = join(home, "mcp.json");
      const root = { mcpServers: { "kz-codemode": {
        type: "http", url: "http://127.0.0.1:20219/mcp",
        headers: { Authorization: "Bearer fixture" },
      } } };
      const managed = JSON.stringify(root, null, 2) + "\n";
      await mkdir(dir);
      await writeFile(path, "original");
      await withMigrationLock(dir, () => applyMigration(dir, [
        { path, original: "original", replacement: managed, mode: 0o600 },
      ], undefined, undefined, undefined, [path]));
      const manifestPath = join(dir, "manifest.json");
      const before = await readFile(manifestPath, "utf8");
      const changed = { ...root, disabledServers: [scenario === "disabled" ? "kz-codemode" : "other"] };
      if (scenario === "endpoint") changed.mcpServers["kz-codemode"].url = "http://localhost:9999/mcp";
      if (scenario === "token") changed.mcpServers["kz-codemode"].headers.Authorization = "Bearer changed";
      await writeFile(path, JSON.stringify(changed));
      if (scenario === "missing") await rm(path);
      const accept = () => withMigrationLock(dir, () => acceptClientMetadata(
        dir, scenario === "selection" ? [join(home, "other")] : [path], scenario === "dry-run",
      ));
      if (["endpoint", "token", "disabled", "missing", "selection"].includes(scenario)) {
        await assert.rejects(accept());
        assert.equal(await readFile(manifestPath, "utf8"), before);
      } else {
        await accept();
        if (scenario === "dry-run") {
          assert.equal(await readFile(manifestPath, "utf8"), before);
          await assert.rejects(verifyActiveMigration(dir));
        } else {
          await verifyActiveMigration(dir);
          assert.equal(await readFile(path, "utf8"), JSON.stringify(changed));
          if (scenario === "repeat") {
            changed.disabledServers = ["another"];
            await writeFile(path, JSON.stringify(changed));
            await accept();
            await verifyActiveMigration(dir);
          }
          if (scenario === "backup") {
            const name = (await readdir(join(dir, "backups"))).find(n => n.startsWith("checksum-"))!;
            assert.equal(await readFile(join(dir, "backups", name, "manifest.json"), "utf8"), before);
            assert.equal(await readFile(join(dir, "backups", name, "0.bak"), "utf8"), JSON.stringify(changed));
            assert.equal((await stat(join(dir, "backups", name, "0.bak"))).mode & 0o777, 0o600);
          }
          await withMigrationLock(dir, () => rollbackMigration(dir));
          assert.equal(await readFile(path, "utf8"), "original");
        }
      }
    } finally { await rm(home, { recursive: true, force: true }); }
  });
}

function parseSetupArguments(args: string[], home?: string): SetupOptions {
  const options = parseArguments(args, home);
  if (home && !options.projects.length) options.projects = [home];
  return options;
}

test("active migration dry-run validates the selected source set", async () => {
  const home = await mkdtemp(join(tmpdir(), "active-selector-"));
  try {
    const source = join(home, ".mcp.json"),
      other = join(home, "mcp.json"),
      dir = join(home, "state");
    const original = JSON.stringify({
      mcpServers: { api: { command: "node" } },
    });
    const replacement = JSON.stringify({
      mcpServers: {
        "kz-codemode": { type: "http", url: "http://127.0.0.1:20219/mcp" },
      },
    });
    await writeFile(source, original);
    await writeFile(other, original);
    await withMigrationLock(dir, async () =>
      applyMigration(
        dir,
        [{ path: source, original, replacement, mode: 0o600 }],
        undefined,
        undefined,
        undefined,
        [await realpath(source)],
      ),
    );
    const options = parseSetupArguments(
      ["--dry-run", "--source", source],
      home,
    );
    options.dir = dir;
    await setup(options);
    await assert.rejects(
      setup({ ...options, sources: [other] }),
      /Selected sources do not match original migration/,
    );
    await assert.rejects(
      setup({ ...options, sources: [join(home, "missing")] }),
      /missing or unreadable/,
    );
    assert.equal(await readFile(source, "utf8"), replacement);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("preparing recovery refuses a subset before changing provider or runtime state", async () => {
  const root = await mkdtemp(join(tmpdir(), "preparing-selection-"));
  try {
    const dir = join(root, "state"),
      a = join(root, "mcp.json"),
      b = join(root, ".mcp.json");
    const original = JSON.stringify({
      mcpServers: { api: { command: "node" } },
    });
    const managed = JSON.stringify({
      mcpServers: { "kz-codemode": { url: "http://127.0.0.1:20219/mcp" } },
    });
    await writeFile(a, original);
    await writeFile(b, original);
    const selection = [await realpath(a), await realpath(b)];
    await withMigrationLock(dir, () =>
      applyMigration(
        dir,
        [a, b].map((path) => ({
          path,
          original,
          replacement: managed,
          mode: 0o600,
        })),
        undefined,
        undefined,
        undefined,
        selection,
      ),
    );
    const manifestPath = join(dir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.state = "preparing";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const before = await readFile(manifestPath, "utf8");
    await writeFile(join(dir, "runtime.json"), "runtime-sentinel");
    const options = parseSetupArguments(["--source", a], root);
    options.dir = dir;
    let stopped = false;
    await assert.rejects(
      setup(options, {
        prepare: async () => {
          throw new Error("unexpected");
        },
        stop: async () => {
          stopped = true;
        },
      }),
      /Selected sources do not match original migration/,
    );
    assert.equal(await readFile(a, "utf8"), managed);
    assert.equal(await readFile(b, "utf8"), managed);
    assert.equal(await readFile(manifestPath, "utf8"), before);
    assert.equal(
      await readFile(join(dir, "runtime.json"), "utf8"),
      "runtime-sentinel",
    );
    assert.equal(stopped, false);
    delete manifest.selection;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await assert.rejects(
      setup(options, {
        prepare: async () => {
          throw new Error("unexpected");
        },
        stop: async () => {},
      }),
      /selection is unknown/,
    );
    assert.equal(await readFile(b, "utf8"), managed);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("queued preparing recovery does not roll back a concurrently activated migration", async () => {
  const root = await mkdtemp(join(tmpdir(), "recovery-activation-"));
  try {
    const dir = join(root, "state"),
      source = join(root, "mcp.json");
    const original = JSON.stringify({
      mcpServers: { api: { command: "node" } },
    });
    const managed = JSON.stringify({
      mcpServers: { "kz-codemode": { url: "http://127.0.0.1:20219/mcp" } },
    });
    await writeFile(source, original);
    const selected = [await realpath(source)];
    await withMigrationLock(dir, () =>
      applyMigration(
        dir,
        [{ path: source, original, replacement: managed, mode: 0o600 }],
        undefined,
        undefined,
        undefined,
        selected,
      ),
    );
    const path = join(dir, "manifest.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    manifest.state = "preparing";
    await writeFile(path, JSON.stringify(manifest));
    await writeFile(join(dir, "runtime.json"), "runtime-sentinel");
    let release!: () => void, acquired!: () => void;
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = withMigrationLock(dir, async () => {
      acquired();
      await barrier;
      manifest.state = "active";
      const next = join(dir, "manifest-next.json");
      await writeFile(next, JSON.stringify(manifest));
      await rename(next, path);
    });
    await ready;
    const recovery = recoverPreparingMigration(dir, selected);
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await Promise.all([holder, recovery]);
    assert.equal(JSON.parse(await readFile(path, "utf8")).state, "active");
    assert.equal(await readFile(source, "utf8"), managed);
    assert.equal(
      await readFile(join(dir, "runtime.json"), "utf8"),
      "runtime-sentinel",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("active selection retains unchanged empty sources", async () => {
  const root = await mkdtemp(join(tmpdir(), "empty-selection-"));
  try {
    const dir = join(root, "state"),
      a = join(root, "mcp.json"),
      b = join(root, ".mcp.json");
    const original = JSON.stringify({
        mcpServers: { api: { command: "node" } },
      }),
      empty = "{}";
    await writeFile(a, original);
    await writeFile(b, empty);
    const options = parseSetupArguments(
      [
        "--source",
        a,
        "--source",
        b,
        "--acknowledge-closed-writers",
        "--allow-read",
        "api:read",
        "--read-probe",
        '{"server":"api","tool":"read","arguments":{}}',
      ],
      root,
    );
    options.dir = dir;
    await setup(options, {
      prepare: async (_config, scope) => ({
        version: 1,
        image: "fixture",
        imageId: "fixture",
        port: scope.port,
        pid: 1,
        token: "fixture",
      }),
      stop: async () => {},
    });
    await setup({ ...options, dryRun: true });
    await assert.rejects(
      setup({ ...options, dryRun: true, sources: [a] }),
      /Selected sources do not match original migration/,
    );
    assert.equal(await readFile(b, "utf8"), empty);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cutover and rollback preserve edits observed immediately before replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-last-check-"));
  try {
    const dir = join(root, "state"),
      file = join(root, "provider");
    await mkdir(dir);
    await writeFile(file, "original");
    await assert.rejects(
      withMigrationLock(dir, () =>
        applyMigration(
          dir,
          [
            {
              path: file,
              original: "original",
              replacement: "managed",
              mode: 0o600,
            },
          ],
          undefined,
          async () => {
            await writeFile(file, "cutover edit");
          },
        ),
      ),
      /rollback requires attention/,
    );
    assert.equal(await readFile(file, "utf8"), "cutover edit");
    await rm(dir, { recursive: true });
    await mkdir(dir);
    await writeFile(file, "original");
    await withMigrationLock(dir, () =>
      applyMigration(dir, [
        {
          path: file,
          original: "original",
          replacement: "managed",
          mode: 0o600,
        },
      ]),
    );
    await assert.rejects(
      withMigrationLock(dir, () =>
        rollbackMigration(dir, async () => {
          await writeFile(file, "rollback edit");
        }),
      ),
      /Rollback conflict/,
    );
    assert.equal(await readFile(file, "utf8"), "rollback edit");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rollback restores provider when runtime metadata is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-rollback-no-runtime-"));
  try {
    const dir = join(root, "state"),
      file = join(root, "provider");
    await mkdir(dir);
    await writeFile(file, "original");
    await withMigrationLock(dir, () =>
      applyMigration(dir, [
        {
          path: file,
          original: "original",
          replacement: "managed",
          mode: 0o600,
        },
      ]),
    );
    await rollback(dir);
    assert.equal(await readFile(file, "utf8"), "original");
    await rollback(dir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor reports provider drift and missing registration separately", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-doctor-drift-"));
  try {
    const dir = join(root, "state"),
      file = join(root, "provider");
    await mkdir(dir);
    await writeFile(file, "original");
    await withMigrationLock(dir, () =>
      applyMigration(dir, [
        {
          path: file,
          original: "original",
          replacement: "managed",
          mode: 0o600,
        },
      ]),
    );
    await writeFile(file, "user edit");
    const reports: string[] = [];
    await assert.rejects(doctor(dir, message => reports.push(message)), /Managed doctor found issues/);
    assert.deepEqual(reports, [
      "MCP client configuration: Managed provider configuration changed or is missing",
      "Managed gateway registration: check failed; sensitive details suppressed",
    ]);
    assert.equal(await readFile(file, "utf8"), "user edit");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("journaled migration restores exact originals and rejects edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-transaction-"));
  try {
    const dir = join(root, "state"),
      file = join(root, "provider.json");
    await mkdir(dir);
    await writeFile(file, "original", { mode: 0o640 });
    await withMigrationLock(dir, () =>
      applyMigration(dir, [
        {
          path: file,
          original: "original",
          replacement: "managed",
          mode: 0o640,
        },
      ]),
    );
    assert.equal(await readFile(file, "utf8"), "managed");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await writeFile(file, "user edit");
    await assert.rejects(
      withMigrationLock(dir, () => rollbackMigration(dir)),
      /Rollback conflict/,
    );
    assert.equal(await readFile(file, "utf8"), "user edit");
    await writeFile(file, "managed");
    await withMigrationLock(dir, () => rollbackMigration(dir));
    assert.equal(await readFile(file, "utf8"), "original");
    assert.equal((await stat(file)).mode & 0o777, 0o640);
    await withMigrationLock(dir, () => rollbackMigration(dir));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("interrupted journal restores already-written files", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-crash-"));
  try {
    const dir = join(root, "state"),
      first = join(root, "first"),
      second = join(root, "second");
    await mkdir(dir);
    await mkdir(join(dir, "backups"));
    await writeFile(first, "managed");
    await writeFile(second, "old-two");
    const hash = (text: string) =>
      createHash("sha256").update(text).digest("hex");
    const backup1 = join(dir, "backups/0.bak"),
      backup2 = join(dir, "backups/1.bak");
    await writeFile(backup1, "old-one");
    await writeFile(backup2, "old-two");
    await writeFile(
      join(dir, "manifest.json"),
      JSON.stringify({
        version: 1,
        state: "preparing",
        entries: [
          {
            path: first,
            backup: backup1,
            before: hash("old-one"),
            after: hash("managed"),
            mode: 0o600,
            intent: true,
          },
          {
            path: second,
            backup: backup2,
            before: hash("old-two"),
            after: hash("managed"),
            mode: 0o600,
          },
        ],
      }),
    );
    await withMigrationLock(dir, () => rollbackMigration(dir));
    assert.equal(await readFile(first, "utf8"), "old-one");
    assert.equal(await readFile(second, "utf8"), "old-two");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mid-migration edit preserves user edit and restores owned replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-midflight-"));
  try {
    const dir = join(root, "state"),
      first = join(root, "first"),
      second = join(root, "second");
    await mkdir(dir);
    await writeFile(first, "first");
    await writeFile(second, "second");
    await assert.rejects(
      withMigrationLock(dir, () =>
        applyMigration(
          dir,
          [
            {
              path: first,
              original: "first",
              replacement: "managed-first",
              mode: 0o600,
            },
            {
              path: second,
              original: "second",
              replacement: "managed-second",
              mode: 0o600,
            },
          ],
          async (index) => {
            if (index === 0) await writeFile(second, "user edit");
          },
        ),
      ),
      /Concurrent edit/,
    );
    assert.equal(await readFile(first, "utf8"), "first");
    assert.equal(await readFile(second, "utf8"), "user edit");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent provider changes prevent any migration writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-concurrent-"));
  try {
    const dir = join(root, "state"),
      first = join(root, "first"),
      second = join(root, "second");
    await mkdir(dir);
    await writeFile(first, "first");
    await writeFile(second, "edited");
    await assert.rejects(
      withMigrationLock(dir, () =>
        applyMigration(dir, [
          {
            path: first,
            original: "first",
            replacement: "changed",
            mode: 0o600,
          },
          {
            path: second,
            original: "second",
            replacement: "changed",
            mode: 0o600,
          },
        ]),
      ),
      /Concurrent edit/,
    );
    assert.equal(await readFile(first, "utf8"), "first");
    assert.equal(await readFile(second, "utf8"), "edited");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("setup dry run is read-only and failed runtime leaves sources intact", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-setup-test-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const path = join(home, ".omp/agent/mcp.json");
    const original = JSON.stringify({
      unrelated: 1,
      mcpServers: {
        a: { command: "node", args: ["fixture"], env: { TOKEN: "secret" } },
      },
    });
    await writeFile(path, original);
    const dry = parseSetupArguments(
      ["--dry-run", "--allow-read", "a:read"],
      home,
    );
    let started = false;
    const seam = {
      prepare: async () => {
        started = true;
        throw new Error("gate failed");
      },
      stop: async () => {},
    };
    await setup(dry, seam);
    assert.equal(started, false);
    assert.equal(await readFile(path, "utf8"), original);
    const live = parseSetupArguments(
      [
        "--acknowledge-closed-writers",
        "--allow-read",
        "a:read",
        "--read-probe",
        '{"server":"a","tool":"read","arguments":{}}',
      ],
      home,
    );
    await assert.rejects(setup(live, seam), /preparation failed/);
    assert.equal(started, true);
    assert.equal(await readFile(path, "utf8"), original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("setup migrates only after successful runtime verification", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-success-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const path = join(home, ".omp/agent/mcp.json");
    const original = JSON.stringify({
      unrelated: 4,
      mcpServers: {
        a: { enabled: true, command: "node", env: { TOKEN: "secret" } },
        disabled: { enabled: false, command: "unused", custom: "preserved" },
      },
    });
    await writeFile(path, original);
    const options = parseSetupArguments(
      [
        "--acknowledge-closed-writers",
        "--allow-read",
        "a:read",
        "--read-probe",
        '{"server":"a","tool":"read","arguments":{}}',
      ],
      home,
    );
    const seam = {
      prepare: async () => ({
        version: 1 as const,
        image: "fixture",
        imageId: "fixture",
        port: 20219,
        pid: 1,
        token: "fixture",
      }),
      stop: async () => {},
    };
    await setup(options, seam);
    const migrated = JSON.parse(await readFile(path, "utf8"));
    assert.equal(migrated.unrelated, 4);
    assert.equal(
      migrated.mcpServers["kz-codemode"].url,
      "http://127.0.0.1:20219/mcp",
    );
    assert.equal(migrated.mcpServers.a, undefined);
    assert.deepEqual(migrated.mcpServers.disabled, {
      enabled: false,
      command: "unused",
      custom: "preserved",
    });
    assert.equal(
      await readFile(join(options.dir, "backups/0.bak"), "utf8"),
      original,
    );
    assert.equal(
      (await stat(join(options.dir, "backups/0.bak"))).mode & 0o777,
      0o600,
    );
    assert.equal((await stat(options.dir)).mode & 0o777, 0o700);
    await withMigrationLock(options.dir, () => rollbackMigration(options.dir));
    assert.equal(await readFile(path, "utf8"), original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("second provider write failure restores the first and releases prepared runtimes", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-write-failure-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const first = join(home, ".omp/agent/mcp.json"),
      second = join(home, ".claude.json");
    const a = JSON.stringify({
      mcpServers: { a: { command: "node" } },
      unrelated: 1,
    });
    const b = JSON.stringify({
      mcpServers: { b: { command: "node" } },
      unrelated: 2,
    });
    await writeFile(first, a);
    await writeFile(second, b);
    const options = parseSetupArguments(
      [
        "--acknowledge-closed-writers",
        "--allow-read",
        "a:read",
        "--allow-read",
        "b:read",
        "--read-probe",
        '{"server":"a","tool":"read","arguments":{}}',
        "--read-probe",
        '{"server":"b","tool":"read","arguments":{}}',
      ],
      home,
    );
    let prepared = 0,
      stopped = 0;
    const seam = {
      prepare: async (_config: unknown, scope: SetupOptions) => {
        prepared++;
        return {
          version: 1 as const,
          image: "fixture",
          imageId: "fixture",
          port: scope.port,
          pid: prepared,
          token: `fixture-${prepared}`,
        };
      },
      stop: async () => {
        stopped++;
      },
      beforeCompare: async (index: number) => {
        if (index === 1)
          throw Object.assign(new Error("injected write failure"), {
            code: "EIO",
          });
      },
    };
    await assert.rejects(setup(options, seam), /source comparison and cutover failed/);
    assert.equal(await readFile(first, "utf8"), a);
    assert.equal(await readFile(second, "utf8"), b);
    const manifest = JSON.parse(
      await readFile(join(options.dir, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.state, "rolled-back");
    assert.equal(stopped, prepared);
    await rollback(options.dir);
    assert.equal(await readFile(first, "utf8"), a);
    assert.equal(await readFile(second, "utf8"), b);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("missing scope probe and writer acknowledgment leave providers unchanged", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-probes-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const first = join(home, ".omp/agent/mcp.json"),
      second = join(home, ".claude.json");
    const a = JSON.stringify({ mcpServers: { a: { command: "node" } } });
    const b = JSON.stringify({ mcpServers: { b: { command: "node" } } });
    await writeFile(first, a);
    await writeFile(second, b);
    const args = [
      "--allow-read",
      "a:read",
      "--read-probe",
      '{"server":"a","tool":"read","arguments":{}}',
    ];
    const seam = {
      prepare: async () => {
        throw new Error("unexpected spawn");
      },
      stop: async () => {},
    };
    await assert.rejects(
      setup(parseSetupArguments(args, home), seam),
      /acknowledge-closed-writers/,
    );
    await assert.rejects(
      setup(
        parseSetupArguments(["--acknowledge-closed-writers", ...args], home),
        seam,
      ),
      /No approved --read-probe/,
    );
    assert.equal(await readFile(first, "utf8"), a);
    assert.equal(await readFile(second, "utf8"), b);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("rerun preserves migrated config and reuses lifecycle seam", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-rerun-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const path = join(home, ".omp/agent/mcp.json");
    await writeFile(
      path,
      JSON.stringify({ mcpServers: { a: { command: "node" } } }),
    );
    const options = parseSetupArguments(
      [
        "--acknowledge-closed-writers",
        "--allow-read",
        "a:read",
        "--read-probe",
        '{"server":"a","tool":"read","arguments":{}}',
      ],
      home,
    );
    let prepares = 0,
      ensures = 0,
      checks = 0;
    const seam = {
      prepare: async () => {
        prepares++;
        return {
          version: 1 as const,
          image: "fixture",
          imageId: "fixture",
          port: 20219,
          pid: 1,
          token: "fixture",
        };
      },
      stop: async () => {},
      ensure: async () => {
        ensures++;
      },
      check: async () => {
        checks++;
      },
    };
    await setup(options, seam);
    const migrated = await readFile(path, "utf8");
    await setup(options, seam);
    assert.equal(await readFile(path, "utf8"), migrated);
    assert.equal(prepares, 1);
    assert.equal(ensures, 1);
    assert.equal(checks, 2);
    const claude = join(home, ".claude.json");
    const added = JSON.stringify({ mcpServers: { b: { command: "node" } } });
    await writeFile(claude, added);
    await assert.rejects(
      setup(options, seam),
      /New upstream configurations require explicit migration planning/,
    );
    assert.equal(await readFile(path, "utf8"), migrated);
    assert.equal(await readFile(claude, "utf8"), added);
    assert.equal(prepares, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("rollback permits a subsequent fresh migration", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-again-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const path = join(home, ".omp/agent/mcp.json");
    const original = JSON.stringify({ mcpServers: { a: { command: "node" } } });
    await writeFile(path, original);
    const options = parseSetupArguments(
      [
        "--acknowledge-closed-writers",
        "--allow-read",
        "a:read",
        "--read-probe",
        '{"server":"a","tool":"read","arguments":{}}',
      ],
      home,
    );
    let started = 0;
    const seam = {
      prepare: async () => {
        started++;
        const runtime = {
          version: 1 as const,
          image: "fixture",
          imageId: "fixture",
          port: 49021,
          pid: 1,
          token: "fixture",
        };
        await writeFile(
          join(options.dir, "runtime.json"),
          JSON.stringify(runtime),
          { mode: 0o600 },
        );
        return runtime;
      },
      stop: async () => {},
    };
    await setup(options, seam);
    await withMigrationLock(options.dir, () => rollbackMigration(options.dir));
    assert.equal(await readFile(path, "utf8"), original);
    await setup(options, seam);
    assert.equal(started, 2);
    assert.equal(
      JSON.parse(await readFile(path, "utf8")).mcpServers["kz-codemode"].url,
      "http://127.0.0.1:20219/mcp",
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("multiple provider scopes get separate runtimes and credentials", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-scope-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const omp = join(home, ".omp/agent/mcp.json"),
      claude = join(home, ".claude.json");
    await writeFile(
      omp,
      JSON.stringify({ mcpServers: { a: { command: "node" } } }),
    );
    await writeFile(
      claude,
      JSON.stringify({
        projects: { "/one": { mcpServers: { b: { command: "node" } } } },
      }),
    );
    const groups: {
      servers: string[];
      allow: string[];
      port: number;
      provider?: string;
      control?: string;
    }[] = [];
    const seam = {
      prepare: async (config: Config, options: SetupOptions) => {
        groups.push({
          servers: Object.keys(config.servers),
          allow: config.policy.allow.map(
            (item) => `${item.server}:${item.tool}`,
          ),
          port: options.port,
          provider: options.providerToken,
          control: options.controlToken,
        });
        return {
          version: 1 as const,
          image: "fixture",
          imageId: "fixture",
          port: options.port,
          pid: 1,
          token: options.controlToken!,
        };
      },
      stop: async () => {},
    };
    await setup(
      parseSetupArguments(
        [
          "--acknowledge-closed-writers",
          "--allow-read",
          "a:read",
          "--allow-read",
          "b:read",
          "--read-probe",
          '{"server":"a","tool":"read","arguments":{}}',
          "--read-probe",
          '{"server":"b","tool":"read","arguments":{}}',
        ],
        home,
      ),
      seam,
    );
    assert.deepEqual(
      groups.map((g) => g.servers),
      [["a"], ["b"]],
    );
    assert.deepEqual(
      groups.map((g) => g.allow),
      [["a:read"], ["b:read"]],
    );
    assert.notEqual(groups[0].provider, groups[1].provider);
    assert.notEqual(groups[0].provider, groups[0].control);
    assert.notEqual(groups[0].control, groups[1].control);
    const first = JSON.parse(await readFile(omp, "utf8")).mcpServers[
      "kz-codemode"
    ];
    const second = JSON.parse(await readFile(claude, "utf8")).projects["/one"]
      .mcpServers["kz-codemode"];
    assert.equal(first.url, `http://127.0.0.1:${groups[0].port}/mcp`);
    assert.equal(second.url, `http://127.0.0.1:${groups[1].port}/mcp`);
    assert.equal(first.headers.Authorization, `Bearer ${groups[0].provider}`);
    assert.equal(second.headers.Authorization, `Bearer ${groups[1].provider}`);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("setup revokes and cleans a partially prepared scope", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-partial-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const source = join(home, ".omp/agent/mcp.json");
    const original = JSON.stringify({ mcpServers: { a: { command: "node" } } });
    await writeFile(source, original);
    const options = parseSetupArguments(
      [
        "--acknowledge-closed-writers",
        "--allow-read",
        "a:read",
        "--read-probe",
        '{"server":"a","tool":"read","arguments":{}}',
      ],
      home,
    );
    let stopped = false;
    const seam = {
      prepare: async (_config: Config, scope: SetupOptions) => {
        await writeFile(
          join(scope.dir, "desired.json"),
          JSON.stringify({
            version: 1,
            port: scope.port,
            token: scope.controlToken,
            generation: "fixture",
          }),
        );
        throw new Error("injected prepare failure");
      },
      stop: async () => {
        stopped = true;
      },
    };
    await assert.rejects(setup(options, seam), /preparation failed/);
    assert.equal(stopped, true);
    assert.equal(await readFile(source, "utf8"), original);
    await assert.rejects(readFile(join(options.dir, "preparation.json")), {
      code: "ENOENT",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("managed child refuses a revoked generation before registering", async () => {
  const dir = await mkdtemp(join(tmpdir(), "managed-revoked-"));
  try {
    await writeFile(
      join(dir, "desired.json"),
      JSON.stringify({
        version: 1,
        generation: "new-generation",
        token: "control",
        port: 20219,
      }),
    );
    const child = spawnSync(
      process.execPath,
      [join(process.cwd(), "dist/cli.js"), "managed-serve", "--runtime", dir],
      { input: "revoked-generation\n", encoding: "utf8" },
    );
    assert.notEqual(child.status, 0);
    await assert.rejects(readFile(join(dir, "runtime.json")), {
      code: "ENOENT",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scope allocation rejects an upstream pointing to a later managed port", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-cycle-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const omp = join(home, ".omp/agent/mcp.json"),
      claude = join(home, ".claude.json");
    const original = JSON.stringify({
      mcpServers: { a: { type: "http", url: "http://127.0.0.1:20220/mcp" } },
    });
    await writeFile(omp, original);
    await writeFile(
      claude,
      JSON.stringify({
        projects: { "/one": { mcpServers: { b: { command: "node" } } } },
      }),
    );
    let started = false;
    const seam = {
      prepare: async () => {
        started = true;
        throw new Error("unexpected");
      },
      stop: async () => {},
    };
    const options = parseSetupArguments(
      [
        "--acknowledge-closed-writers",
        "--allow-read",
        "a:read",
        "--read-probe",
        '{"server":"a","tool":"read","arguments":{}}',
      ],
      home,
    );
    await assert.rejects(
      setup(options, seam),
      /Upstream points to the managed gateway listener/,
    );
    assert.equal(started, false);
    assert.equal(await readFile(omp, "utf8"), original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("post-cutover check failure restores original provider", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-postcheck-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const path = join(home, ".omp/agent/mcp.json");
    const original = JSON.stringify({ mcpServers: { a: { command: "node" } } });
    await writeFile(path, original);
    const options = parseSetupArguments(
      [
        "--acknowledge-closed-writers",
        "--allow-read",
        "a:read",
        "--read-probe",
        '{"server":"a","tool":"read","arguments":{}}',
      ],
      home,
    );
    let stopped = 0;
    const seam = {
      prepare: async () => ({
        version: 1 as const,
        image: "fixture",
        imageId: "fixture",
        port: 20219,
        pid: 1,
        token: "fixture",
      }),
      stop: async () => {
        stopped++;
      },
      check: async () => {
        throw new Error("health failed");
      },
    };
    await assert.rejects(setup(options, seam), /post-cutover verification failed/);
    assert.equal(stopped, 1);
    assert.equal(await readFile(path, "utf8"), original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("interactive setup approval uses a real terminal and cancellation leaves configuration intact", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-pty-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const source = join(home, ".omp/agent/mcp.json");
    const original = JSON.stringify({ mcpServers: { a: { command: "node" } } });
    await writeFile(source, original);
    const script = `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI_PATH) setup\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "\\r"\nexpect eof\nset result [wait]\nexit [lindex $result 3]\n`;
    const result = spawnSync("/usr/bin/expect", ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, "config"),
        NODE_BINARY: process.execPath,
        CLI_PATH: join(process.cwd(), "dist/cli.js"),
      },
    });
    assert.match(
      result.stdout,
      /Connect to configured MCP servers/,
      result.stderr,
    );
    assert.notEqual(result.status, 0, result.stdout);
    assert.equal(await readFile(source, "utf8"), original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("CLI setup dry run does not execute upstream or mutate temporary HOME", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-cli-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const source = join(home, ".omp/agent/mcp.json");
    const original = JSON.stringify({
      mcpServers: { a: { command: "/nonexistent/upstream" } },
    });
    await writeFile(source, original);
    const cli = spawnSync(
      process.execPath,
      [
        join(process.cwd(), "dist/cli.js"),
        "setup",
        "--dry-run",
        "--allow-read",
        "a:read",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, "config"),
        },
      },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /no changes made/);
    assert.equal(await readFile(source, "utf8"), original);
    const real = spawnSync(
      process.execPath,
      [
        join(process.cwd(), "dist/cli.js"),
        "setup",
        "--acknowledge-closed-writers",
        "--allow-read",
        "a:read",
        "--read-probe",
        '{"server":"a","tool":"read","arguments":{}}',
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, "config"),
          PATH: "/nonexistent",
        },
      },
    );
    assert.notEqual(real.status, 0);
    assert.match(real.stderr, /Docker executable unavailable/);
    execFileSync("chmod", ["-R", "u+w", home]);
    assert.equal(await readFile(source, "utf8"), original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("setup arguments reject unknown flags and missing explicit approval", async () => {
  assert.throws(() => parseSetupArguments(["--wat"]), /Invalid setup option/);
  assert.throws(
    () => parseSetupArguments(["--allow-read", "*:*"]),
    /without wildcards/,
  );
});
