import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { connectionLifecycle } from "./manager-connections.js";
import { createPolicySnapshot } from "./policy.js";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { parseConfig } from "./config.js";
import { startManager } from "./manager.js";
import { connectionChanges, connectionInventory, type ConnectionLifecycle } from "./manager-connections.js";
import { applyMigration } from "./managed-transaction.js";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "manager-connections-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scopes = [0, 1].map(id => ({ id: String(id), dir: join(root, "scopes", String(id)), port: 32000 + id, label: "Fixture " + id }));
  const original = stringify({ servers: { same: { transport: "http", url: "https://example.com/private?token=secret", headers: { "X-Key": "saved-secret" }, oauth: { profile: "fixture", scope: "read" }, idleTimeoutMs: 7000 } }, policy: { allow: [{ server: "same", tool: "read" }], paused: ["same"] } });
  for (const scope of scopes) {
    await mkdir(scope.dir, { recursive: true });
    await writeFile(join(scope.dir, "gateway.yaml"), original);
    await writeFile(join(scope.dir, "desired.json"), JSON.stringify({ generation: "fixture", port: scope.port }));
  }
  await writeFile(join(root, "preparation.json"), JSON.stringify({ version: 2, scopes }));
  const provider = join(root, "provider.json"); await writeFile(provider, "{}");
  await applyMigration(root, [{ path: provider, original: "{}", replacement: '{"managed":true}', mode: 0o600 }]);
  const calls: string[] = []; let fail = false;
  const lifecycle: ConnectionLifecycle = {
    async state() { return "online"; },
    async preflight(dir) { calls.push("preflight:" + dir); },
    async stop(dir) { calls.push("stop:" + dir); },
    async start(dir) { calls.push("start:" + dir); if (fail) { fail = false; throw Error("fixture activation failure"); } },
    async verify(dir) { calls.push("verify:" + dir); },
  };
  const change = connectionChanges(root, lifecycle);
  return { root, scopes, original, calls, lifecycle, change, failNext() { fail = true; } };
}

test("CRUD previews preserve secrets and untouched OAuth, isolate scope, handle HTTP and stdio, and never auto-grant", async t => {
  const f = await fixture(t); const scope = f.scopes[0];
  const inventory = await connectionInventory(scope);
  assert.equal(inventory.servers[0].paused, true);
  assert.equal(inventory.servers[0].grants, 1);
  assert.ok(!JSON.stringify(inventory).includes("secret"));
  await assert.rejects(f.change(scope, { version: inventory.version, operation: "edit", name: "same", url: "https://example.com/new" }, false), /oauth_login_required/);
  const preview = await f.change(scope, { version: inventory.version, operation: "edit", name: "same", headers: { "X-Key": "new-secret" } }, false);
  assert.equal(await readFile(join(scope.dir, "gateway.yaml"), "utf8"), f.original);
  assert.equal(f.calls.length, 0);
  assert.ok(!JSON.stringify(preview).includes("secret"));
  await f.change(scope, { preview: "preview" in preview ? preview.preview : assert.fail("Expected preview") }, true);
  let config = parseConfig(await readFile(join(scope.dir, "gateway.yaml"), "utf8"));
  assert.deepEqual(config.servers.same, { transport: "http", url: "https://example.com/private?token=secret", headers: { "X-Key": "new-secret" }, oauth: { profile: "fixture", scope: "read", trustedOrigins: [] }, idleTimeoutMs: 7000 });
  for (const spec of [{ name: "local", transport: "stdio", command: "fixture-command", args: ["fixture"], env: { KEY: "fixture-secret" } }, { name: '<img src=x onerror="alert(1)">', transport: "http", url: "https://example.com/mcp" }]) {
    const view = await connectionInventory(scope);
    const next = await f.change(scope, { version: view.version, operation: "add", ...spec }, false);
    await f.change(scope, { preview: "preview" in next ? next.preview : assert.fail("Expected preview") }, true);
  }
  config = parseConfig(await readFile(join(scope.dir, "gateway.yaml"), "utf8"));
  assert.equal(config.servers.local.transport, "stdio");
  assert.ok(Object.hasOwn(config.servers, '<img src=x onerror="alert(1)">'));
  await assert.rejects(f.change(scope, { version: (await connectionInventory(scope)).version, operation: "add", name: "__proto__", transport: "http", url: "https://example.com" }, false), /invalid_request/);
  assert.deepEqual(config.policy.allow, [{ server: "same", tool: "read" }]);
  const deletion = await f.change(scope, { version: (await connectionInventory(scope)).version, operation: "delete", name: "same" }, false);
  await f.change(scope, { preview: "preview" in deletion ? deletion.preview : assert.fail("Expected preview") }, true);
  config = parseConfig(await readFile(join(scope.dir, "gateway.yaml"), "utf8"));
  assert.equal(config.servers.same, undefined); assert.deepEqual(config.policy.allow, []); assert.deepEqual(config.policy.paused, []);
  assert.equal(await readFile(join(f.scopes[1].dir, "gateway.yaml"), "utf8"), f.original);
  assert.ok(f.calls.every(call => call.endsWith(scope.dir)));
});

test("OAuth consent is required before activation, and decline or cancel leaves the scope untouched", async t => {
  const f = await fixture(t);
  const scope = f.scopes[0];
  let base = "";
  const issuer = createServer(async (req, res) => {
    const path = new URL(req.url!, base).pathname;
    res.setHeader("content-type", "application/json");
    if (path.startsWith("/.well-known/oauth-protected-resource")) return res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }));
    if (path === "/.well-known/oauth-authorization-server") return res.end(JSON.stringify({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] }));
    if (path === "/register") {
      let body = ""; for await (const chunk of req) body += chunk;
      res.writeHead(201); return res.end(JSON.stringify({ ...JSON.parse(body), client_id: "fixture", token_endpoint_auth_method: "none" }));
    }
    if (path === "/token") return res.end(JSON.stringify({ access_token: "fixture-oauth-token", token_type: "Bearer" }));
    res.writeHead(404).end();
  });
  const listening = once(issuer, "listening"); issuer.listen(0, "127.0.0.1"); await listening;
  t.after(async () => { const closed = once(issuer, "close"); issuer.close(); issuer.closeAllConnections(); await closed; });
  const address = issuer.address(); assert.ok(address && typeof address !== "string"); base = `http://127.0.0.1:${address.port}`;
  const directory = join(f.root, "oauth");
  let decline = true;
  const change = connectionChanges(f.root, f.lifecycle, { directory, authorize: async url => {
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    callback.searchParams.set(decline ? "error" : "code", decline ? "access_denied" : "fixture-code");
    assert.equal((await fetch(callback)).status, decline ? 400 : 200);
  } });
  const draft = { version: (await connectionInventory(scope)).version, operation: "edit", name: "same", url: `${base}/mcp`, authentication: { mode: "oauth" } };
  await assert.rejects(change(scope, { ...draft, url: "http://example.com/mcp" }, false), /invalid_request/);
  await assert.rejects(change(scope, { ...draft, headers: { Authorization: "fixture-pat" } }, false), /invalid_request/);
  const preview = await change(scope, draft, false) as { preview: string; requiresOAuth: boolean };
  assert.equal(preview.requiresOAuth, true);
  const input = { preview: preview.preview };
  await assert.rejects(change(scope, input, true), /oauth_login_required/);
  await assert.rejects(change(scope, input, "authorize"), /oauth_login_failed/);
  decline = false;
  await change(scope, input, "authorize");
  assert.equal(await readFile(join(scope.dir, "gateway.yaml"), "utf8"), f.original);
  assert.deepEqual(f.calls, []);
  await change(scope, input, "cancel");
  await assert.rejects(change(scope, input, true), /preview_expired/);
  const next = await change(scope, draft, false);
  assert.ok("preview" in next);
  const nextInput = { preview: next.preview };
  await change(scope, nextInput, "authorize");
  await change(scope, nextInput, true);
  const saved = await readFile(join(scope.dir, "gateway.yaml"), "utf8");
  const config = parseConfig(saved);
  const spec = config.servers.same;
  assert.equal(spec.transport, "http");
  assert.equal(spec.url, `${base}/mcp`);
  assert.equal(spec.headers, undefined);
  assert.ok(spec.oauth);
  assert.ok(!saved.includes("fixture-oauth-token"));
  const store = await OAuthStore.open(directory, spec.url, spec.oauth.scope, spec.oauth.profile, spec.oauth.trustedOrigins);
  const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
  assert.equal((await provider.tokens())?.access_token, "fixture-oauth-token");
  assert.equal(await readFile(join(f.scopes[1].dir, "gateway.yaml"), "utf8"), f.original);
  assert.deepEqual(config.policy.allow, [{ server: "same", tool: "read" }]);
});

test("stale confirmation, cross-scope confirmation, reused previews and failed activation are safe", async t => {
  const f = await fixture(t); const scope = f.scopes[0];
  const draft = { version: (await connectionInventory(scope)).version, operation: "add", name: "new", transport: "stdio", command: "fixture" };
  const preview = await f.change(scope, draft, false) as { preview: string };
  await assert.rejects(f.change(f.scopes[1], { preview: preview.preview }, true), /preview_expired/);
  await writeFile(join(scope.dir, "gateway.yaml"), f.original + "\n# external edit\n");
  await assert.rejects(f.change(scope, { preview: preview.preview }, true), /disk_changed/);
  assert.equal(f.calls.length, 0);
  await writeFile(join(scope.dir, "gateway.yaml"), f.original);
  const failed = await f.change(scope, draft, false) as { preview: string };
  f.failNext();
  await assert.rejects(f.change(scope, { preview: failed.preview }, true), /activation_failed_restored/);
  assert.equal(await readFile(join(scope.dir, "gateway.yaml"), "utf8"), f.original);
  assert.deepEqual(f.calls.map(call => call.split(":")[0]), ["preflight", "stop", "start", "stop", "start", "verify"]);
  await assert.rejects(f.change(scope, { preview: failed.preview }, true), /preview_expired/);
});

test("real-listener confirmation restores online/offline state after activation or ambiguous shutdown failure", async t => {
  for (const scenario of ["success", "activation-online", "activation-offline", "shutdown-accepted", "shutdown-still-running", "shutdown-delayed"] as const) {
    const f = await fixture(t);
    const scope = f.scopes[0];
    let listener: Server | undefined;
    let port = 0;
    let starts = 0;
    let ambiguous = scenario.startsWith("shutdown-");
    // Hold acknowledged shutdown past both polling failures, then release the real listener.
    let releaseShutdown: (() => void) | undefined;
    async function boot() {
      const config = parseConfig(await readFile(join(scope.dir, "gateway.yaml"), "utf8"));
      listener = createServer((req, res) => {
        if (req.headers.authorization !== "Bearer fixture-control") { res.writeHead(403).end(); return; }
        if (req.url === "/_managed/health") {
          res.setHeader("X-KZ-Config-Version", createHash("sha256").update(JSON.stringify(config.servers)).digest("hex"));
          res.setHeader("X-KZ-Policy-Version", createPolicySnapshot(config.policy).version);
          res.writeHead(204).end();
        } else if (req.url === "/_managed/shutdown" && req.method === "POST") {
          res.on("finish", () => {
            const owned = listener;
            if (scenario === "shutdown-delayed") {
              releaseShutdown = () => { owned?.closeAllConnections(); owned?.close(); };
            } else { owned?.closeAllConnections(); owned?.close(); }
          });
          res.writeHead(204).end();
        } else res.writeHead(404).end();
      });
      const ready = once(listener, "listening");
      listener.listen(port, "127.0.0.1"); await ready;
      const address = listener.address(); assert.ok(address && typeof address !== "string"); port = address.port;
      await writeFile(join(scope.dir, "desired.json"), JSON.stringify({ generation: "fixture", port, token: "fixture-control" }));
    }
    await boot();
    t.after(async () => { if (listener?.listening) { const closed = once(listener, "close"); listener.closeAllConnections(); listener.close(); await closed; } });
    if (scenario === "activation-offline") await connectionLifecycle.stop(scope.dir);
    const prior = await connectionLifecycle.state(scope.dir);
    const delayedClose = scenario === "shutdown-delayed" ? once(listener!, "close") : undefined;
    const lifecycle: ConnectionLifecycle = {
      state: connectionLifecycle.state,
      async preflight() {},
      async stop(dir) {
        if (scenario === "shutdown-delayed") {
          const response = await fetch(`http://127.0.0.1:${port}/_managed/shutdown`, { method: "POST", headers: { Authorization: "Bearer fixture-control" } });
          assert.equal(response.status, 204);
          assert.equal(await connectionLifecycle.state(dir), "online");
          throw Error("shutdown polling deadline exceeded while listener healthy");
        }
        if (ambiguous && scenario === "shutdown-still-running") { ambiguous = false; throw Error("response lost before shutdown"); }
        await connectionLifecycle.stop(dir);
        if (ambiguous) { ambiguous = false; throw Error("polling failed after accepted shutdown"); }
      },
      async start() {
        starts++;
        await boot();
        if (scenario.startsWith("activation-") && starts === 1) throw Error("activation failed after listener started");
      },
      verify: connectionLifecycle.verify,
    };
    const manager = await startManager(f.root, lifecycle);
    t.after(async () => { const closed = once(manager.server, "close"); manager.server.closeAllConnections(); manager.server.close(); await closed; });
    const headers = { Authorization: "Bearer " + manager.url.hash.slice(1), Origin: manager.origin, "Content-Type": "application/json" };
    const version = (await connectionInventory(scope)).version;
    const previewResponse = await fetch(manager.origin + "/api/connections/0/preview", { method: "POST", headers, body: JSON.stringify({ version, operation: "edit", name: "same", authentication: { mode: "none" }, url: "https://example.com/changed" }) });
    assert.equal(previewResponse.status, 200);
    const preview = await previewResponse.json();
    const confirmed = await fetch(manager.origin + "/api/connections/0/confirm", { method: "POST", headers, body: JSON.stringify({ preview: preview.preview }) });
    assert.equal(confirmed.status, scenario === "success" ? 200 : 503, scenario);
    const saved = await readFile(join(scope.dir, "gateway.yaml"), "utf8");
    if (scenario === "success") {
      assert.match(saved, /https:\/\/example.com\/changed/);
      await connectionLifecycle.verify(scope.dir);
    } else if (scenario === "shutdown-delayed") {
      assert.equal((await confirmed.json()).code, "restore_failed");
      assert.equal(saved, f.original);
      assert.equal(starts, 0);
      assert.ok(releaseShutdown);
      releaseShutdown();
      await delayedClose;
      assert.equal(await connectionLifecycle.state(scope.dir), "offline");
    } else {
      assert.equal((await confirmed.json()).code, "activation_failed_restored", scenario);
      assert.equal(saved, f.original, scenario);
      assert.equal(await connectionLifecycle.state(scope.dir), prior, scenario);
      if (scenario === "activation-offline") assert.equal(starts, 1);
    }
    assert.equal(await readFile(join(f.scopes[1].dir, "gateway.yaml"), "utf8"), f.original);
  }
});

test("authenticated manager lists offline scopes and rejects cross-origin CRUD without changing configuration", async t => {
  const f = await fixture(t); const manager = await startManager(f.root, f.lifecycle);
  t.after(async () => {
    manager.server.closeAllConnections();
    const closed = once(manager.server, "close");
    manager.server.close();
    await closed;
  });
  const auth = { Authorization: "Bearer " + manager.url.hash.slice(1) };
  assert.equal((await fetch(manager.origin + "/api/inventory")).status, 403);
  const response = await fetch(manager.origin + "/api/inventory", { headers: auth });
  const inventory = await response.json() as { id: string; health: string; servers: { name: string }[] }[];
  assert.equal(inventory.length, 2); assert.ok(inventory.every(scope => scope.health === "offline" && scope.servers[0].name === "same"));
  const body = { version: (await connectionInventory(f.scopes[0])).version, operation: "delete", name: "same" };
  assert.equal((await fetch(manager.origin + "/api/connections/0/preview", { method: "POST", headers: { ...auth, "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify(body) })).status, 403);
  assert.equal((await fetch(manager.origin + "/api/connections/0/preview", { method: "POST", headers: { ...auth, "Content-Type": "application/json", Origin: manager.origin }, body: JSON.stringify(body) })).status, 200);
  assert.equal(f.calls.length, 0); assert.equal(await readFile(join(f.scopes[0].dir, "gateway.yaml"), "utf8"), f.original);
});
