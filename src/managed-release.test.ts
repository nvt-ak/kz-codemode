import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installRelease, verifyRelease } from "./managed-release.js";
import { ensureRuntime } from "./managed-setup.js";

async function makeWritable(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory()) return;
  await chmod(path, 0o700);
  for (const name of await readdir(path)) await makeWritable(join(path, name));
}

test("installed releases survive source removal and preserve prior fingerprints", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-release-"));
  try {
    const source = join(root, "source"), releases = join(root, "releases"), home = join(root, "home");
    await mkdir(source); await mkdir(home);
    for (const name of ["dist", "node_modules", "sandbox", "package.json"]) await cp(join(process.cwd(), name), join(source, name), { recursive: true, verbatimSymlinks: true, filter: (path) => !path.includes("sandbox/node_modules") });
    const first = await installRelease(source, releases);
    const reused = await installRelease(source, releases);
    assert.equal(reused.path, first.path);
    await writeFile(join(source, "sandbox/runner.js"), `${await readFile(join(source, "sandbox/runner.js"), "utf8")}\n// changed\n`);
    const second = await installRelease(source, releases);
    assert.notEqual(second.digest, first.digest);
    await rm(source, { recursive: true });
    const entry = join(first.path, "dist/cli.js");
    const provider = join(home, ".omp/agent/mcp.json");
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const original = JSON.stringify({ mcpServers: { a: { command: "node" } } });
    await writeFile(provider, original);
    const expectScript = `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI_PATH) setup\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "\\r"\nexpect eof\nset result [wait]\nexit [lindex $result 3]\n`;
    const tty = spawnSync("/usr/bin/expect", ["-c", expectScript], { encoding: "utf8", env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config"), NODE_BINARY: process.execPath, CLI_PATH: entry } });
    assert.match(tty.stdout, /Connect to configured MCP servers/, tty.stderr);
    assert.notEqual(tty.status, 0, tty.stdout);
    assert.equal(await readFile(provider, "utf8"), original);
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config") };
    const help = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8", env });
    assert.equal(help.status, 0, help.stderr);
    const dry = spawnSync(process.execPath, [entry, "setup", "--dry-run"], { encoding: "utf8", env });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /Dry run/);
    const lock = spawnSync(process.execPath, ["--input-type=module", "-e", `import { withManagedLock } from ${JSON.stringify(new URL(`file://${first.path}/dist/managed-lock.js`).href)}; await withManagedLock(${JSON.stringify(join(home, "lock"))}, "lock", async () => {});`], { encoding: "utf8", env });
    assert.equal(lock.status, 0, lock.stderr);
    const doctor = spawnSync(process.execPath, [entry, "doctor"], { encoding: "utf8", env });
    assert.notEqual(doctor.status, 0);
    assert.ok(await readFile(join(first.path, "sandbox/runner.js"), "utf8"));
    assert.equal((await stat(join(first.path, "sandbox/runner.js"))).mode & 0o777, 0o400);
    const dockerfile = await readFile(join(first.path, "sandbox/Dockerfile"), "utf8");
    assert.match(dockerfile, /COPY --chown=node:node --chmod=0444 runner\.js/);
    assert.match(dockerfile, /COPY --chown=node:node --chmod=0444 package\.json package-lock\.json\*/);
    if (process.env.KZ_RUN_CONTAINER_TESTS === "1") {
      const imageId = join(root, "image.iid");
      const built = spawnSync("docker", ["build", "--iidfile", imageId, join(first.path, "sandbox")], { encoding: "utf8", timeout: 180_000 });
      assert.equal(built.status, 0, built.stderr);
      const image = (await readFile(imageId, "utf8")).trim();
      try {
        const ran = spawnSync("docker", ["run", "--rm", "--network=none", "--entrypoint", "node", image, "--check", "/app/runner.js"], { encoding: "utf8", timeout: 30_000 });
        assert.equal(ran.status, 0, ran.stderr);
        const permissions = spawnSync("docker", ["run", "--rm", "--network=none", "--entrypoint", "sh", image, "-c", "test $(id -u) -ne 0 && test -r /app/runner.js && test -r /app/package.json && test -d /app/node_modules/quickjs-emscripten"], { encoding: "utf8", timeout: 30_000 });
        assert.equal(permissions.status, 0, permissions.stderr);
      } finally { spawnSync("docker", ["image", "rm", image], { encoding: "utf8", timeout: 30_000 }); }
    }
    await assert.rejects(verifyRelease(first.path, first.digest, "wrong-abi"), /Node ABI changed/);
    const listener = createServer(); listener.listen(0, "127.0.0.1"); await once(listener, "listening");
    const address = listener.address(); assert(address && typeof address !== "string");
    const closed = once(listener, "close"); listener.close(); await closed;
    const scope = join(root, "scope"); await mkdir(scope);
    await writeFile(join(scope, "desired.json"), JSON.stringify({ version: 1, port: address.port, token: "control", generation: "generation", release: first.path, releaseDigest: first.digest, nodeAbi: process.versions.modules }));
    let launches = 0;
    const launch: typeof spawn = (() => { launches++; throw new Error("unexpected launch"); }) as typeof spawn;
    for (const relative of ["dist/cli.js", "node_modules/.modules.yaml", "sandbox/runner.js"]) {
      const asset = join(first.path, relative);
      const content = await readFile(asset);
      const mode = (await lstat(asset)).mode & 0o777;
      await chmod(asset, 0o600);
      await writeFile(asset, Buffer.concat([content, Buffer.from("\nchanged")]));
      await assert.rejects(verifyRelease(first.path, first.digest, process.versions.modules), /integrity check failed/);
      await assert.rejects(ensureRuntime(scope, launch), /integrity check failed/);
      assert.equal(launches, 0);
      await writeFile(asset, content);
      await chmod(asset, mode);
      await verifyRelease(first.path, first.digest, process.versions.modules);
    }
  } finally { await makeWritable(root); await rm(root, { recursive: true, force: true }); }
});
