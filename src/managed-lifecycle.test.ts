import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor, ensureRuntime, parseSetupArguments as parseArguments, probe, restart, rollback, setup, startOwnedRuntime } from "./managed-setup.js";

function parseSetupArguments(args: string[], home?: string) {
  const options = parseArguments(args, home);
  if (home && !options.projects.length) options.projects = [home];
  return options;
}
import { Server } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { randomUUID } from "node:crypto";
import { withManagedLock } from "./managed-lock.js";
import { applyMigration, withMigrationLock } from "./managed-transaction.js";
import { probeError, stageError, ManagedError } from "./managed-error.js";

test("stage and probe diagnostics disclose only allowlisted details", () => {
  const safe = new ManagedError("Known safe diagnostic");
  assert.equal(stageError("test", safe), safe);
  assert.match(stageError("runtime", Object.assign(new Error("secret"), { code: "ECONNRESET" })).message, /runtime failed \(ECONNRESET\)/);
  assert.doesNotMatch(stageError("runtime", Object.assign(new Error("secret"), { code: "SECRET_CODE" })).message, /secret|SECRET_CODE/);
  const probe = probeError("srv\u001b[31m", "read\nsecret", "TOOL_ERROR").message;
  assert.match(probe, /srv\?\?31m:read\?secret \(TOOL_ERROR\)/);
  assert.doesNotMatch(probe, /\u001b|\n/);
  assert.doesNotMatch(probeError("srv", "read", "secret-code").message, /secret-code/);
});

test("probeError reports only whitelisted quota keys with safe nonnegative integers", () => {
  const quota = (details: unknown) => probeError("srv", "read", "QUOTA_EXCEEDED", details).message;
  assert.match(quota({ code: "OUTPUT_LIMIT", originalSize: 9000, maxPerResultBytes: 512 }), /\(QUOTA_EXCEEDED\) \[reason=OUTPUT_LIMIT maxPerResultBytes=512 observed=9000\]/);
  assert.match(quota({ maxCalls: 2, observedCalls: 3 }), /\[maxCalls=2 observed=3\]/);
  assert.match(quota({ maxConcurrency: 4 }), /\[maxConcurrency=4\]/);
  // Hostile, malformed, and non-finite values never reach the message.
  assert.doesNotMatch(quota({ maxCalls: Infinity }), /maxCalls=/);
  assert.doesNotMatch(quota({ maxCalls: -1 }), /maxCalls=/);
  assert.doesNotMatch(quota({ maxCalls: 1.5 }), /maxCalls=/);
  assert.doesNotMatch(quota({ maxCalls: "99" }), /maxCalls=/);
  assert.doesNotMatch(quota({ maxCalls: { secret: "SECRET_VALUE" } }), /SECRET|maxCalls=/);
  assert.doesNotMatch(quota({ code: "SECRET_CODE", maxPerResultBytes: 1 }), /SECRET_CODE/);
  assert.doesNotMatch(quota({ message: "SECRET_MESSAGE", apiKey: "SECRET_KEY", maxPerResultBytes: 1 }), /SECRET|apiKey/);
  assert.doesNotMatch(quota(["SECRET_ARRAY"]), /SECRET/);
  assert.doesNotMatch(quota("SECRET_STRING"), /SECRET/);
  assert.doesNotMatch(quota(null), /\[/);
  assert.doesNotMatch(quota({ maxCalls: Number.MAX_SAFE_INTEGER + 1 }), /maxCalls=/);
  // Only QUOTA_EXCEEDED gets quota metadata; other codes keep the existing message.
  assert.doesNotMatch(probeError("srv", "read", "TOOL_ERROR", { maxCalls: 2 }).message, /maxCalls=/);
  // Trace details without quota metadata fall back to the root execution details.
  assert.match(probeError("srv", "read", "QUOTA_EXCEEDED", { cleanup: "pending" }, { maxCalls: 2, observedCalls: 3 }).message, /\[maxCalls=2 observed=3\]/);
  assert.match(probeError("srv", "read", "QUOTA_EXCEEDED", { maxCalls: 1 }, { maxCalls: 2 }).message, /\[maxCalls=1\]/);
  assert.equal(
    probeError("srv", "read", "TOOL_ERROR", { maxCalls: 2 }).message,
    probeError("srv", "read", "TOOL_ERROR").message,
  );
});

test("HTTP probe decodes failed execution envelopes without exposing bodies", async () => {
  const success = JSON.stringify({ status: "succeeded", trace: { records: [{ server: "fixture", tool: "read", status: "success" }] } });
  const cases = ["TIMEOUT", "POLICY_DENIED", "TOOL_ERROR", "SECRET_CODE"].map(code => ({ code, isError: true, text: JSON.stringify({ status: "failed", error: { code, message: "SECRET_BODY" }, trace: { records: [{ server: "fixture", tool: "read", status: "error", error: { code, message: "SECRET_BODY" } }] } }) }));
  cases.push({ code: "", isError: true, text: "SECRET_BODY" }, { code: "", isError: true, text: success }, { code: "", isError: false, text: success });
  for (const fixture of cases) {
    const server = new Server({ name: "synthetic-gateway", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", async () => ({ tools: ["search", "execute"].map(name => ({ name, inputSchema: { type: "object" as const } })) }));
    server.setRequestHandler("tools/call", async request => request.params.name === "search"
      ? { content: [{ type: "text", text: JSON.stringify([{ permission: { allowed: true }, inputSchema: {} }]) }] }
      : { isError: fixture.isError, content: [{ type: "text", text: fixture.text }] });
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
    await server.connect(transport);
    const http = createHttpServer((req, res) => { void transport.handleRequest(req, res); });
    http.listen(0, "127.0.0.1"); await once(http, "listening");
    const address = http.address(); assert(address && typeof address !== "string");
    const approval = [{ server: "fixture", tool: "read" }];
    try {
      const call = probe(address.port, approval, { ...approval[0], arguments: {} });
      if (!fixture.isError) await call;
      else await assert.rejects(call, (error: Error) => {
        assert.match(error.message, /fixture:read/);
        assert.doesNotMatch(error.message, /SECRET_BODY|SECRET_CODE/);
        if (fixture.code && fixture.code !== "SECRET_CODE") assert.match(error.message, new RegExp(`\\(${fixture.code}\\)`));
        return true;
      });
    } finally {
      await server.close(); http.closeAllConnections(); http.close(); await once(http, "close");
    }
  }
});

test("synthetic Docker failing probe reports safe code and tears down", { skip: process.env.KZ_TEST_DOCKER_CUTOVER !== "1", timeout: 200_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-failed-probe-"));
  const home = join(root, "home"), source = join(root, "mcp.json"), upstream = join(root, "upstream.cjs"), events = join(root, "events");
  await mkdir(home);
  await writeFile(upstream, `const fs=require('fs'),r=require('readline').createInterface({input:process.stdin});fs.appendFileSync(process.env.LOG,'start\\n');process.on('exit',()=>fs.appendFileSync(process.env.LOG,'exit\\n'));r.on('line',line=>{const q=JSON.parse(line);if(q.id===undefined)return;let result;if(q.method==='initialize')result={protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};else if(q.method==='tools/list')result={tools:[{name:'read',inputSchema:{type:'object',properties:{}}}]};else if(q.method==='tools/call'){fs.appendFileSync(process.env.LOG,'CALL\\n');result={isError:true,content:[{type:'text',text:'PRIVATE_UPSTREAM_BODY'}]};}else return;console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));});`);
  const original = JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [upstream], env: { LOG: events } } } });
  await writeFile(source, original);
  const cli = join(process.cwd(), "dist/cli.js");
  const script = `set timeout 180\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(SOURCE)\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "1\\r"\nexpect "Grant these"\nsend "yes\\r"\nexpect "Choose a selected tool"\nsend "1\\r"\nexpect "JSON object arguments"\nsend {{}}\nsend "\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Close all providers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`;
  try {
    const result = spawnSync("/usr/bin/expect", ["-c", script], { encoding: "utf8", timeout: 195_000, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config"), NODE_BINARY: process.execPath, CLI: cli, SOURCE: source } });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /fixture:read \(TOOL_ERROR\)/);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_UPSTREAM_BODY/);
    assert.equal(await readFile(source, "utf8"), original);
    assert.match(await readFile(events, "utf8"), /CALL/);
    const managed = join(home, "Library/Application Support/kz-codemode");
    await assert.rejects(readFile(join(managed, "preparation.json")), { code: "ENOENT" });
  } finally {
    async function unprotect(path: string): Promise<void> {
      const info = await lstat(path); if (!info.isDirectory()) return;
      await chmod(path, 0o700); for (const name of await readdir(path)) await unprotect(join(path, name));
    }
    await unprotect(root); await rm(root, { recursive: true, force: true });
  }
});

test("migration lock is released by the kernel when its owner dies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "managed-lock-crash-"));
  const child = spawn(process.execPath, [join(process.cwd(), "dist/managed-lock-fixture.js"), dir], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await once(child.stdout, "data");
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    let acquired = false;
    await withMigrationLock(dir, async () => { acquired = true; });
    assert.equal(acquired, true);
    const home = join(dir, "home");
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    await writeFile(join(home, ".omp/agent/mcp.json"), JSON.stringify({ mcpServers: { a: { command: "node" } } }));
    const options = parseSetupArguments(["--acknowledge-closed-writers", "--allow-read", "a:read", "--read-probe", '{"server":"a","tool":"read","arguments":{}}'], home);
    options.dir = dir;
    await writeFile(join(dir, "preparation.json"), JSON.stringify({ version: 2, scopes: [] }));
    let prepared = false;
    await setup(options, { prepare: async (_config, scope) => { prepared = true; return { version: 1, image: "fixture", imageId: "fixture", port: scope.port, pid: 1, token: "control" }; }, stop: async () => {} });
    assert.equal(prepared, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test("setup discovery timeout defaults to 120 seconds and validates overrides", () => {
  assert.equal(parseSetupArguments([]).discoveryTimeoutMs, undefined);
  assert.equal(parseSetupArguments(["--discovery-timeout-ms", "45000"]).discoveryTimeoutMs, 45_000);
  assert.equal(parseSetupArguments(["--discovery-timeout-ms", "900000"]).discoveryTimeoutMs, 900_000);
  for (const value of ["0", "-1", "1.5", "900001", "nope"]) {
    assert.throws(() => parseSetupArguments(["--discovery-timeout-ms", value]));
  }
  assert.throws(() => parseSetupArguments(["--discovery-timeout-ms"]));
});
async function freePort() {
  const server = createServer(); server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address !== "string");
  const closed = once(server, "close"); server.close(); await closed;
  return address.port;
}

test("restart recovers a stopped gateway and replaces a live one despite provider drift", { timeout: 8000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-restart-"));
  const scope = join(root, "scope");
  const file = join(root, "provider");
  const port = await freePort();
  const desired = { version: 1, port, pid: 0, token: "control", providerToken: "provider", generation: "generation",
    release: "fixture", releaseDigest: "fixture", nodeAbi: process.versions.modules };
  let child: ChildProcess | undefined;
  const launch: typeof spawn = (() => {
    child = spawn(process.execPath, [join(process.cwd(), "dist/managed-lifecycle-fixture.js"), scope], {
      stdio: ["pipe", "ignore", "ignore", "ipc"], env: { ...process.env, MANAGED_RESTART_FIXTURE: "1" },
    });
    return child;
  }) as typeof spawn;
  try {
    await mkdir(scope);
    await writeFile(file, "original");
    await withMigrationLock(root, () => applyMigration(root, [
      { path: file, original: "original", replacement: "managed", mode: 0o600 },
    ]));
    await writeFile(file, "user edit");
    await writeFile(join(root, "preparation.json"), JSON.stringify({ scopes: [{ dir: scope }] }));
    await writeFile(join(scope, "desired.json"), JSON.stringify(desired));
    await writeFile(join(scope, "runtime.json"), JSON.stringify(desired));
    await writeFile(join(scope, "gateway.yaml"), "{}");
    const reports: string[] = [];
    await assert.rejects(doctor(root, message => reports.push(message)), /Managed doctor found issues/);
    assert.ok(reports.includes("Gateway scope 1: not listening (ECONNREFUSED)"));

    const foreign = createHttpServer((_req, res) => res.writeHead(403).end());
    foreign.listen(port, "127.0.0.1");
    await once(foreign, "listening");
    try {
      await assert.rejects(restart(root, launch, async () => {}), /refusing shutdown/);
      assert.equal(child, undefined);
    } finally {
      const closed = once(foreign, "close");
      foreign.close();
      await closed;
    }

    await restart(root, launch, async () => {});
    const first = JSON.parse(await readFile(join(scope, "runtime.json"), "utf8"));
    reports.length = 0;
    await assert.rejects(doctor(root, message => reports.push(message)), /Managed doctor found issues/);
    assert.ok(reports.includes("MCP client configuration: Managed provider configuration changed or is missing"));
    assert.ok(reports.includes("Gateway scope 1: OK"));

    assert.ok(child);
    const oldExited = once(child, "exit");
    await restart(root, launch, async () => {});
    await oldExited;
    const second = JSON.parse(await readFile(join(scope, "runtime.json"), "utf8"));
    assert.equal(await readFile(join(scope, `ready-${desired.token}`), "utf8"), String(second.pid));
    assert.notEqual(second.pid, first.pid);
    assert.equal(second.providerToken, desired.providerToken);
    assert.equal(second.port, port);
    assert.ok(child);
    const closing = once(child, "exit");
    const listenerClosed = once(child, "message");
    const response = await fetch(`http://127.0.0.1:${port}/_managed/shutdown`, {
      headers: { authorization: "Bearer control" }, method: "POST",
    });
    assert.equal(response.status, 204);
    const [event] = await listenerClosed;
    assert.equal(event, "listener closed");
    await restart(root, launch, async () => {});
    await closing;
    const replacement = JSON.parse(await readFile(join(scope, "runtime.json"), "utf8"));
    assert.notEqual(replacement.pid, second.pid);
    assert.equal(await readFile(join(scope, `ready-${desired.token}`), "utf8"), String(replacement.pid));
    assert.equal(await readFile(file, "utf8"), "user edit");
    assert.equal(await readFile(join(scope, "gateway.yaml"), "utf8"), "{}");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("revocation before claim prevents registration and startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "managed-revoke-before-"));
  try {
    await writeFile(join(dir, "desired.json"), JSON.stringify({ token: "control", generation: "generation" }));
    let release!: () => void, locked!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { locked = resolve; });
    const revocation = withManagedLock(dir, "ownership.lock", async () => { locked(); await held; await rm(join(dir, "desired.json")); });
    await ready;
    let started = false;
    const claim = startOwnedRuntime(dir, "generation\n", async () => { started = true; return async () => {}; });
    release(); await revocation;
    await assert.rejects(claim);
    assert.equal(started, false);
    await assert.rejects(readFile(join(dir, "runtime.json")), { code: "ENOENT" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("owned child reuse, metadata-loss recovery and relaunch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "managed-life-"));
  const port = await freePort();
  const desired = { version: 1, port, token: "control", generation: "generation", release: dir, releaseDigest: "fixture", nodeAbi: process.versions.modules };
  let launches = 0;
  let child: ChildProcess | undefined;
  const launch: typeof spawn = ((_command, _args, _options) => {
    launches++;
    child = spawn(process.execPath, [join(process.cwd(), "dist/managed-lifecycle-fixture.js"), dir], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    child.unref = () => {};
    return child;
  }) as typeof spawn;
  try {
    await writeFile(join(dir, "desired.json"), JSON.stringify(desired));
    await ensureRuntime(dir, launch, async () => {});
    const first = JSON.parse(await readFile(join(dir, "runtime.json"), "utf8")) as { pid: number };
    await ensureRuntime(dir, launch, async () => {}); assert.equal(launches, 1);
    await rm(join(dir, "runtime.json"));
    await ensureRuntime(dir, launch, async () => {}); assert.equal(launches, 1);
    assert(child);
    const exited = once(child, "exit");
    process.kill(first.pid, "SIGKILL");
    await exited;
    await ensureRuntime(dir, launch, async () => {}); assert.equal(launches, 2);
    const second = JSON.parse(await readFile(join(dir, "runtime.json"), "utf8")) as { pid: number };
    assert.notEqual(second.pid, first.pid);
  } finally {
    await rm(join(dir, "desired.json"), { force: true });
    await fetch(`http://127.0.0.1:${port}/_managed/shutdown`, { method: "POST", headers: { authorization: "Bearer control" } }).catch(() => {});
    if (child && child.exitCode === null && child.signalCode === null) await once(child, "exit");
    await rm(dir, { recursive: true, force: true });
  }
});

test("rollback revokes a claimed child, waits for shutdown and is idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-stop-race-"));
  const scope = join(root, "scope"), provider = join(root, "provider"), port = await freePort();
  let child: ChildProcess | undefined;
  let spawned!: (child: ChildProcess) => void;
  const spawnedChild = new Promise<ChildProcess>(resolve => { spawned = resolve; });
  const launch: typeof spawn = ((_command, _args, _options) => {
    child = spawn(process.execPath, [join(process.cwd(), "dist/managed-lifecycle-fixture.js"), scope], { stdio: ["pipe", "ignore", "ignore", "ipc"], env: { ...process.env, MANAGED_BARRIER: "1" } });
    child.unref = () => {};
    spawned(child);
    return child;
  }) as typeof spawn;
  try {
    await mkdir(scope);
    await writeFile(provider, "original");
    await writeFile(join(scope, "desired.json"), JSON.stringify({ version: 1, port, token: "control", generation: "generation", release: scope, releaseDigest: "fixture", nodeAbi: process.versions.modules }));
    await writeFile(join(root, "preparation.json"), JSON.stringify({ version: 2, scopes: [{ dir: scope }] }));
    await withMigrationLock(root, () => applyMigration(root, [{ path: provider, original: "original", replacement: "managed", mode: 0o600 }]));
    const ensure = ensureRuntime(scope, launch, async () => {});
    const running = await spawnedChild;
    await once(running, "message");
    const exited = once(running, "exit");
    let attempted!: () => void;
    const lockAttempt = new Promise<void>(resolve => { attempted = resolve; });
    const rollingBack = rollback(root, attempted);
    await lockAttempt;
    running.send?.("continue");
    await rollingBack;
    await exited;
    await ensure.catch(() => {});
    assert.equal(await readFile(provider, "utf8"), "original");
    await assert.rejects(readFile(join(scope, "desired.json")), { code: "ENOENT" });
    await rollback(root);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});

test("second provider rename failure restores originals and stops owned children", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-rename-failure-"));
  const children: ChildProcess[] = [];
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const first = join(home, ".omp/agent/mcp.json"), second = join(home, ".claude.json");
    const a = JSON.stringify({ mcpServers: { a: { command: "node" } } });
    const b = JSON.stringify({ mcpServers: { b: { command: "node" } } });
    await writeFile(first, a); await writeFile(second, b);
    const port = await freePort();
    const options = parseSetupArguments(["--acknowledge-closed-writers", "--port", String(port), "--allow-read", "a:read", "--allow-read", "b:read", "--read-probe", '{"server":"a","tool":"read","arguments":{}}', "--read-probe", '{"server":"b","tool":"read","arguments":{}}'], home);
    const seam = {
      prepare: async (_config: unknown, scope: typeof options) => {
        const desired = { version: 1 as const, image: "fixture", imageId: "fixture", pid: 0, port: scope.port, token: scope.controlToken!, generation: "generation", release: scope.dir, releaseDigest: "fixture", nodeAbi: process.versions.modules };
        await writeFile(join(scope.dir, "desired.json"), JSON.stringify(desired));
        const launch: typeof spawn = ((_command, _args, _opts) => {
          const child = spawn(process.execPath, [join(process.cwd(), "dist/managed-lifecycle-fixture.js"), scope.dir], { stdio: ["pipe", "ignore", "ignore"] });
          child.unref = () => {}; children.push(child); return child;
        }) as typeof spawn;
        await ensureRuntime(scope.dir, launch, async () => {});
        return desired;
      },
      stop: async (runtime: { port: number; token: string }) => {
        if (children.every(child => child.exitCode !== null || child.signalCode !== null)) return;
        const child = children.find(item => item.exitCode === null && item.signalCode === null);
        const exited = child && once(child, "exit");
        const response = await fetch(`http://127.0.0.1:${runtime.port}/_managed/shutdown`, { method: "POST", headers: { authorization: `Bearer ${runtime.token}` } });
        assert.equal(response.status, 204);
        if (exited) await exited;
      },
      replace: async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => { if (to === second) throw Object.assign(new Error("injected rename failure"), { code: "EIO" }); await rename(from, to); },
    };
    await assert.rejects(setup(options, seam), /source comparison and cutover failed/);
    assert.equal(await readFile(first, "utf8"), a); assert.equal(await readFile(second, "utf8"), b);
    const manifest = JSON.parse(await readFile(join(options.dir, "manifest.json"), "utf8"));
    assert.equal(manifest.state, "rolled-back");
    assert(children.every(child => child.exitCode !== null || child.signalCode !== null));
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
});

test("unknown HTTP and resetting TCP listeners prevent spawn", async () => {
  for (const kind of ["http", "reset"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "managed-occupied-"));
    const server = kind === "http" ? createHttpServer((_req, res) => res.writeHead(200).end()) : createServer(socket => socket.destroy());
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); assert(address && typeof address !== "string");
    let launches = 0;
    const launch: typeof spawn = (() => { launches++; throw new Error("unexpected spawn"); }) as typeof spawn;
    try {
      await writeFile(join(dir, "desired.json"), JSON.stringify({ version: 1, port: address.port, token: "control", generation: "generation" }));
      await assert.rejects(ensureRuntime(dir, launch));
      assert.equal(launches, 0);
    } finally { const closed = once(server, "close"); server.close(); await closed; await rm(dir, { recursive: true, force: true }); }
  }
});

test("setup preserves primary check failure even if cleanup or rollback throws", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-primary-error-"));
  const home = join(root, "home"), first = join(root, "mcp.json");
  await mkdir(home);
  await writeFile(first, JSON.stringify({ mcpServers: { a: { command: "node" } } }));
  const options = parseSetupArguments(["--port", String(await freePort()), "--allow-read", "a:search"], home);
  options.dir = join(root, "managed");
  options.projects = [home];
  options.sources = [first];
  options.acknowledgeWriters = true;
  options.readProbes = [{ server: "a", tool: "search", arguments: {} }];
  const seam = {
    prepare: async () => ({ version: 1 as const, image: "img", imageId: "sha256:0000000000000000000000000000000000000000000000000000000000000000", port: await freePort(), pid: 1, token: "tok", generation: "gen" }),
    stop: async () => { throw new Error("cleanup stop failure"); },
    check: async () => { throw new Error("primary check failure"); },
    replace: async (f: Parameters<typeof rename>[0], t: Parameters<typeof rename>[1]) => { await rename(f, t); },
  };
  try {
    await assert.rejects(setup(options, seam), /post-cutover verification failed.*Cleanup requires attention/);
    assert.equal(JSON.parse(await readFile(join(options.dir, "manifest.json"), "utf8")).state, "rolled-back");
    await readFile(join(options.dir, "preparation.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failed post-cutover rollback retains journal and external edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "managed-rollback-conflict-"));
  const home = join(root, "home"), source = join(root, "mcp.json");
  await mkdir(home);
  await writeFile(source, JSON.stringify({ mcpServers: { a: { command: "node" } } }));
  const options = parseSetupArguments(["--port", String(await freePort()), "--allow-read", "a:search"], home);
  options.dir = join(root, "managed");
  options.sources = [source];
  options.acknowledgeWriters = true;
  options.readProbes = [{ server: "a", tool: "search", arguments: {} }];
  const seam = {
    prepare: async () => ({ version: 1 as const, image: "fixture", imageId: "fixture", port: await freePort(), pid: 1, token: "fixture" }),
    stop: async () => { throw new Error("must not stop an active migration"); },
    check: async () => { await writeFile(source, "external edit"); throw new Error("secret primary"); },
  };
  try {
    await assert.rejects(setup(options, seam), (error: Error) => {
      assert.match(error.message, /post-cutover verification failed.*Cleanup requires attention \(rollback\)/);
      assert.doesNotMatch(error.message, /secret primary|external edit/);
      return true;
    });
    assert.equal(await readFile(source, "utf8"), "external edit");
    assert.equal(JSON.parse(await readFile(join(options.dir, "manifest.json"), "utf8")).state, "active");
    await readFile(join(options.dir, "preparation.json"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
