import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { ensureRuntime, update } from "./managed-setup.js";
import { applyMigration, withMigrationLock } from "./managed-transaction.js";

test("startup timeout kills the lock-holding child before update restores the previous release", { timeout: 5000 }, async () => {
  const f = await fixture();
  let child: ChildProcess | undefined;
  let barrierReached = false;
  let restored = false;
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  const closed = once(server, "close");
  server.close();
  await closed;
  const scope = f.scopes[0];
  await writeFile(join(f.root, "preparation.json"), JSON.stringify({ scopes: [{ dir: scope }] }));
  const previous = { ...f.previous[0], port };
  await writeFile(join(scope, "desired.json"), JSON.stringify(previous));
  await writeFile(join(scope, "runtime.json"), JSON.stringify(previous));
  const launch: typeof spawn = ((_command, _args, _options) => {
    child = spawn(process.execPath, [join(process.cwd(), "dist/managed-lifecycle-fixture.js"), scope], {
      stdio: ["pipe", "ignore", "ignore", "ipc"], env: { ...process.env, MANAGED_BARRIER: "1" },
    });
    child.on("message", () => { barrierReached = true; });
    child.unref = () => {};
    return child;
  }) as typeof spawn;
  try {
    await assert.rejects(update(f.root, {
      prepare: async () => sandbox,
      stop: async () => {},
      ensure: async dir => {
        const desired = JSON.parse(await readFile(join(dir, "desired.json"), "utf8"));
        if (desired.release === sandbox.release) {
          await ensureRuntime(dir, launch, async () => {}, 1000);
        } else {
          assert.equal(child?.signalCode, "SIGKILL");
          restored = true;
        }
      },
      check: async () => {},
    }), /previous runtime restored/);
    assert.equal(barrierReached, true);
    assert.equal(restored, true);
    assert.deepEqual(JSON.parse(await readFile(join(scope, "desired.json"), "utf8")), previous);
  } finally {
    child?.kill("SIGKILL");
    await rm(f.root, { recursive: true, force: true });
  }
});

const sandbox = { image: "new-image", imageId: "new-id", release: "new-release",
  releaseDigest: "new-digest", nodeAbi: process.versions.modules };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "managed-update-"));
  const provider = join(root, "provider");
  await writeFile(provider, "original");
  const scopes = [join(root, "a"), join(root, "b")];
  const previous = scopes.map((_, index) => ({ version: 1 as const, image: "old-image", imageId: "old-id",
    release: "old-release", releaseDigest: "old-digest", nodeAbi: process.versions.modules,
    pid: index + 1, port: 20219 + index, token: `control-${index}`, providerToken: `provider-${index}`,
    generation: `old-${index}` }));
  for (const [index, scope] of scopes.entries()) {
    await mkdir(scope);
    await writeFile(join(scope, "desired.json"), JSON.stringify(previous[index]));
    await writeFile(join(scope, "runtime.json"), JSON.stringify(previous[index]));
    await writeFile(join(scope, "gateway.yaml"), "unchanged policy and upstream configuration");
  }
  await writeFile(join(root, "preparation.json"), JSON.stringify({ scopes: scopes.map(dir => ({ dir })) }));
  await withMigrationLock(root, () => applyMigration(root,
    [{ path: provider, original: "original", replacement: "managed", mode: 0o600 }]));
  return { root, provider, scopes, previous };
}

test("update replaces every scoped runtime while preserving policy, endpoints and credentials", async () => {
  const f = await fixture();
  const running = new Map<string, unknown>();
  try {
    await update(f.root, {
      prepare: async () => sandbox,
      stop: async runtime => {
        const index = f.previous.findIndex(old => old.port === runtime.port);
        await assert.rejects(readFile(join(f.scopes[index], "desired.json")), { code: "ENOENT" });
      },
      ensure: async scope => { running.set(scope, JSON.parse(await readFile(join(scope, "desired.json"), "utf8"))); },
      check: async () => {},
    });
    for (const [index, scope] of f.scopes.entries()) {
      const next = JSON.parse(await readFile(join(scope, "desired.json"), "utf8"));
      assert.equal(next.release, sandbox.release);
      assert.equal(next.imageId, sandbox.imageId);
      assert.notEqual(next.generation, f.previous[index].generation);
      assert.equal(next.token, f.previous[index].token);
      assert.equal(next.providerToken, f.previous[index].providerToken);
      assert.equal(next.port, f.previous[index].port);
      assert.deepEqual(running.get(scope), next);
      assert.equal(await readFile(join(scope, "gateway.yaml"), "utf8"), "unchanged policy and upstream configuration");
    }
    assert.equal(await readFile(f.provider, "utf8"), "managed");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("failed image preparation leaves all old runtime metadata untouched", async () => {
  const f = await fixture();
  try {
    await assert.rejects(update(f.root, { prepare: async () => { throw new Error("build failed"); } }), /build failed/);
    for (const [index, scope] of f.scopes.entries()) {
      assert.deepEqual(JSON.parse(await readFile(join(scope, "desired.json"), "utf8")), f.previous[index]);
      assert.deepEqual(JSON.parse(await readFile(join(scope, "runtime.json"), "utf8")), f.previous[index]);
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("failure on a later scope restores the running old release in every changed scope", async () => {
  const f = await fixture();
  const running = new Map<string, string>();
  try {
    await assert.rejects(update(f.root, {
      prepare: async () => sandbox,
      stop: async () => {},
      ensure: async scope => {
        const desired = JSON.parse(await readFile(join(scope, "desired.json"), "utf8"));
        if (scope === f.scopes[1] && desired.release === sandbox.release) throw new Error("startup failed");
        running.set(scope, desired.release);
      },
      check: async () => {},
    }), /previous runtime restored/);
    for (const [index, scope] of f.scopes.entries()) {
      assert.deepEqual(JSON.parse(await readFile(join(scope, "desired.json"), "utf8")), f.previous[index]);
      assert.equal(running.get(scope), "old-release");
    }
    assert.equal(await readFile(f.provider, "utf8"), "managed");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
