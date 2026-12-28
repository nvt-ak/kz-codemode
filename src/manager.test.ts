import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { Server as Listener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { stringify } from "yaml";
import { loadConfig, type ConfigInput } from "./config.js";
import { startGateway } from "./gateway.js";
import { withManagedLock } from "./managed-lock.js";
import { type PolicyRuntime } from "./managed-policy.js";
import { applyMigration, rollbackMigration } from "./managed-transaction.js";
import { startManager } from "./manager.js";
import { connectionLifecycle } from "./manager-connections.js";

async function listen(server: Listener) {
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

async function setupFixture(t: TestContext, legacy = false) {
  const root = await mkdtemp(join(tmpdir(), "kz-manager-"));
  const provider = join(root, "provider.json");
  await writeFile(provider, "original");
  await applyMigration(root, [{ path: provider, original: "original", replacement: "managed", mode: 0o600 }]);
  let calls = 0;
  const extra = '<img src=x onerror="window.fixtureInjected=true">';
  const sessions = new Map<string, NodeStreamableHTTPServerTransport>();
  const http = createServer(async (req, res) => {
    const id = req.headers["mcp-session-id"];
    let transport = typeof id === "string" ? sessions.get(id) : undefined;
    if (!transport) {
      if (id) { res.writeHead(404).end(); return; }
      const upstream = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
      upstream.setRequestHandler("tools/list", async () => ({ tools: ["read", extra].map((name) => ({ name, inputSchema: { type: "object" as const }, annotations: { readOnlyHint: true } })) }));
      upstream.setRequestHandler("tools/call", async () => ({ content: [{ type: "text", text: String(++calls) }] }));
      const session = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (key) => { sessions.set(key, session); },
        onsessionclosed: (key) => { sessions.delete(key); },
      });
      await upstream.connect(session);
      transport = session;
    }
    await transport.handleRequest(req, res);
  });
  const upstreamPort = await listen(http);
  const allow = [{ server: "fixture", tool: "read" }];
  const config: ConfigInput = {
    servers: { fixture: { transport: "http", url: `http://127.0.0.1:${upstreamPort}/mcp`, headers: { "X-Fixture": "upstream-secret" } } },
    policy: { allow },
  };
  const gateways: { http: Listener; close: () => Promise<void> }[] = [];
  const scopes: { dir: string; port: number; runtime: PolicyRuntime }[] = [];
  const manager = await startManager(root);
  t.after(async () => {
    manager.server.close(); manager.server.closeAllConnections();
    await Promise.all(gateways.filter((gateway) => gateway.http.listening).map((gateway) => gateway.close()));
    await Promise.all([...sessions.values()].map((session) => session.close()));
    http.close(); http.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  async function boot(index: number) {
    const { dir, runtime, port } = scopes[index];
    const gateway = await startGateway(await loadConfig(join(dir, "gateway.yaml")), port, {
      managedToken: "provider-secret",
      managedControl: { token: runtime.token, shutdown: () => {}, ...(legacy ? {} : { policy: { dir, runtime } }) },
      sandbox: { image: "fixture", verifyGate: async () => ({ approved: true, profileId: "fixture", imageId: "fixture", platform: "test", serverVersion: "test" }), discoverOrphans: async () => [] },
      executionDependencies: { runInContainer: async (options) => {
        const result = await options.onCall({ executionId: options.executionId, server: "fixture", tool: "read", arguments: {} });
        return result.success ? { status: "succeeded", result: result.result, truncations: [], totalBytes: 0 }
          : { status: "failed", error: result.error, truncations: [], totalBytes: 0 };
      } },
    });
    gateways[index] = gateway;
    return gateway;
  }
  for (const index of legacy ? [0] : [0, 1]) {
    const dir = join(root, "scopes", String(index));
    await mkdir(dir, { recursive: true });
    const reservation = createServer();
    const port = await listen(reservation);
    const runtime = { version: 1 as const, port, pid: process.pid, generation: randomUUID(), token: `control-secret-${index}` };
    await writeFile(join(dir, "desired.json"), JSON.stringify({ ...runtime, pid: 0 }));
    await writeFile(join(dir, "runtime.json"), JSON.stringify(runtime));
    await writeFile(join(dir, "gateway.yaml"), stringify(config));
    scopes.push({ dir, port, runtime });
    const closed = once(reservation, "close");
    reservation.close(); await closed;
    await boot(index);
  }
  await writeFile(join(root, "preparation.json"), JSON.stringify({ version: 2, scopes: scopes.map(({ dir, port }) => ({ dir, port })) }));
  const authorization = `Bearer ${manager.url.hash.slice(1)}`;
  const api = async (path: string, policy?: unknown, extraHeaders?: Record<string, string>) => {
    const res = await fetch(`${manager.origin}/api/scopes${path}`, {
      method: policy ? "PUT" : "GET",
      headers: { authorization, ...(policy ? { origin: manager.origin, "content-type": "application/json" } : {}), ...extraHeaders },
      body: policy ? JSON.stringify(policy) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { root, provider, scopes, gateways, allow, extra, manager, api, boot, calls: () => calls };
}

test("connection activation verifies live configuration identity, not just listener health", async (t) => {
  const f = await setupFixture(t);
  await connectionLifecycle.verify(f.scopes[0].dir);
  const path = join(f.scopes[0].dir, "gateway.yaml");
  const text = await readFile(path, "utf8");
  const changed = await loadConfig(path);
  changed.servers.fixture.idleTimeoutMs = 1234;
  await writeFile(path, stringify(changed));
  await assert.rejects(connectionLifecycle.verify(f.scopes[0].dir), /configuration not applied/);
  await writeFile(path, text);
});

test("browser API verifies exact per-scope policy; pause blocks native and execute until restored after restart", async (t) => {
  const f = await setupFixture(t);
  const { dir, port } = f.scopes[0];
  const providerAuth = { authorization: "Bearer provider-secret" };
  const connect = async (native: boolean) => {
    const client = new Client({ name: "fixture", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp${native ? "?codemode=false" : ""}`), { requestInit: { headers: providerAuth } }));
    return client;
  };
  let native = await connect(true);
  let code = await connect(false);
  try {
    const baseline = (await f.api("/0")).body;
    assert.equal((await f.api("")).body.length, 2);
    assert.deepEqual(baseline.allow, f.allow);
    assert.deepEqual(baseline.servers[0].tools.map(({ name }: { name: string }) => name), ["read", f.extra]);
    assert.doesNotMatch(JSON.stringify(baseline), /upstream-secret|control-secret|provider-secret|readOnlyHint/);
    const [nativeTool] = (await native.listTools()).tools;
    const execute = (dynamic = false) => code.callTool({ name: "execute", arguments: {
      code: dynamic ? 'return await mcp.call(args.server, args.tool, {});' : 'return await mcp.call("fixture", "read", {});',
      ...(dynamic && { arguments: { server: "fixture", tool: "read" } }),
    } });
    await native.callTool({ name: nativeTool.name });
    assert.match(JSON.stringify(await execute()), /succeeded/);
    assert.equal(f.calls(), 2);
    const pause = { version: baseline.version, allow: f.allow, paused: ["fixture"] };
    const paused = await f.api("/0", pause);
    assert.equal(paused.status, 200);
    assert.notEqual(paused.body.version, baseline.version);
    assert.deepEqual(paused.body.allow, f.allow);
    assert.deepEqual((await f.api("/1")).body.paused, []);
    assert.deepEqual((await f.api("/0", pause)).body, { code: "stale_policy" });
    assert.match(JSON.stringify(await native.callTool({ name: nativeTool.name }).catch((err) => String(err))), /Policy denied/);
    assert.match(JSON.stringify(await execute()), /POLICY_DENIED/);
    assert.match(JSON.stringify(await execute(true)), /server_paused/);
    assert.equal(f.calls(), 2);
    assert.deepEqual((await loadConfig(join(dir, "gateway.yaml"))).policy.paused, ["fixture"]);
    await native.close(); await code.close(); await f.gateways[0].close(); await f.boot(0);
    native = await connect(true); code = await connect(false);
    assert.equal((await f.api("/0")).body.version, paused.body.version);
    assert.match(JSON.stringify(await native.callTool({ name: nativeTool.name }).catch((err) => String(err))), /Policy denied/);
    assert.match(JSON.stringify(await execute(true)), /server_paused/);
    const resumed = await f.api("/0", { ...pause, version: paused.body.version, paused: [] });
    assert.equal(resumed.status, 200);
    assert.notEqual(resumed.body.version, baseline.version, "stale tokens must stay stale after a round trip");
    assert.match(JSON.stringify(await native.callTool({ name: nativeTool.name })), /"text":"3"/);
    assert.match(JSON.stringify(await execute()), /succeeded/);
    await native.close(); await code.close(); await f.gateways[0].close();
    const runtime = f.scopes[0].runtime;
    runtime.generation = randomUUID();
    await writeFile(join(dir, "desired.json"), JSON.stringify({ ...runtime, pid: 0 }));
    await writeFile(join(dir, "runtime.json"), JSON.stringify(runtime));
    await f.boot(0);
    const edit = { version: resumed.body.version, allow: [{ server: "fixture", tool: f.extra }], paused: [] };
    assert.deepEqual((await f.api("/0", edit)).body, { code: "stale_policy" });
    const fresh = (await f.api("/0")).body;
    const edited = await f.api("/0", { ...edit, version: fresh.version });
    assert.equal(edited.status, 200);
    assert.deepEqual(edited.body.allow, edit.allow);
    native = await connect(true); code = await connect(false);
    const otherTool = (await native.listTools()).tools.find(({ name }) => name !== nativeTool.name);
    assert.ok(otherTool);
    assert.match(JSON.stringify(await native.callTool({ name: nativeTool.name }).catch((err) => String(err))), /Policy denied/);
    assert.match(JSON.stringify(await execute()), /POLICY_DENIED/);
    assert.match(JSON.stringify(await native.callTool({ name: otherTool.name })), /"text":"5"/);
    assert.deepEqual((await f.api("/1")).body.allow, f.allow);
    await rollbackMigration(f.root);
    assert.equal(await readFile(f.provider, "utf8"), "original");
    assert.deepEqual((await f.api("/0", { ...pause, version: edited.body.version })).body, { code: "migration_changed" });
  } finally { await native.close(); await code.close(); }
});

test("manager rejects missing/bad auth, origins, host, wildcards, busy and divergent disk without writing", async (t) => {
  const f = await setupFixture(t);
  const { dir, port, runtime } = f.scopes[0];
  const current = (await f.api("/0")).body;
  const request = { version: current.version, allow: [], paused: [] };
  const deniedHeaders: Record<string, string>[] = [{ authorization: "" }, { origin: "http://localhost:1234" }, { origin: "" }];
  for (const headers of deniedHeaders)
    assert.equal((await f.api("/0", request, headers)).status, 403);
  const hostCheck = httpRequest(`${f.manager.origin}/api/scopes`, {
    headers: { host: "localhost:1234", authorization: `Bearer ${f.manager.url.hash.slice(1)}` },
  });
  const response = once(hostCheck, "response");
  hostCheck.end();
  const [hostResponse] = await response;
  hostResponse.resume();
  assert.equal(hostResponse.statusCode, 403);
  const deniedAdmin: HeadersInit[] = [{ authorization: "Bearer provider-secret" }, { authorization: `Bearer ${runtime.token}`, origin: f.manager.origin }];
  for (const headers of deniedAdmin)
    assert.equal((await fetch(`http://127.0.0.1:${port}/_managed/policy`, { headers })).status, 403);
  assert.equal((await f.api("/0", { ...request, allow: [{ server: "fixture", tool: "*" }] })).status, 400);
  assert.deepEqual((await f.api("/0", { ...request, allow: [{ server: "fixture", tool: "missing" }] })).body, { code: "catalog_changed" });
  await withManagedLock(f.root, "migration.lock", async () => {
    assert.deepEqual((await f.api("/0", request)).body, { code: "managed_busy" });
  });
  const path = join(dir, "gateway.yaml");
  const old = await loadConfig(path);
  const edited = stringify({ ...old, policy: { allow: [] } });
  await writeFile(path, edited);
  assert.deepEqual((await f.api("/0", request)).body, { code: "disk_changed" });
  assert.equal(await readFile(path, "utf8"), edited);
});

test("legacy gateway signals separate update and offline gateway never reports applied", async (t) => {
  const f = await setupFixture(t, true);
  const request = { version: "0".repeat(64), allow: [], paused: [] };
  const path = join(f.scopes[0].dir, "gateway.yaml");
  const before = await readFile(path, "utf8");
  assert.deepEqual((await f.api("/0")).body, { code: "update_needed" });
  assert.deepEqual((await f.api("/0", request)).body, { code: "update_needed" });
  await f.gateways[0].close();
  assert.deepEqual((await f.api("/0")).body, { code: "offline" });
  assert.deepEqual((await f.api("/0", request)).body, { code: "verification_failed" });
  assert.equal(await readFile(path, "utf8"), before);
});
