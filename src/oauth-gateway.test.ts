import { test } from "node:test";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";
import { withOAuthFileLock } from "./oauth-lock.js";
import { gatewayOAuth } from "./oauth-gateway.js";

test("SDK transport refreshes once for concurrent expired requests and fails revoked refresh closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-gateway-"));
  let base = "";
  let refreshes = 0;
  let revoked = false;
  const servers: Server[] = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, base).pathname;
    if (path === "/token") {
      refreshes++;
      for await (const _ of req) { /* drain form body */ }
      res.setHeader("content-type", "application/json");
      if (revoked) { res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" })); return; }
      res.end(JSON.stringify({ access_token: "fresh", refresh_token: "refresh2", token_type: "Bearer" }));
      return;
    }
    if (req.headers.authorization !== "Bearer fresh") { res.writeHead(401, { "www-authenticate": "Bearer" }).end(); return; }
    const mcp = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler("tools/list", async () => ({ tools: [] }));
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    servers.push(mcp);
    res.on("close", () => { void transport.close(); });
    await transport.handleRequest(req, res);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  base = `http://127.0.0.1:${address.port}`;
  const resource = `${base}/mcp`;
  const clients: Client[] = [];
  try {
    const store = await OAuthStore.open(join(root, "store"), resource, "project", "alice");
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => { throw new Error("browser must not open"); } });
    await provider.saveClientInformation({ client_id: "client", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" }, { issuer: base });
    await provider.saveTokens({ access_token: "expired", refresh_token: "refresh", token_type: "Bearer", issuer: base }, { issuer: base });
    await provider.saveDiscoveryState({ authorizationServerUrl: base, authorizationServerMetadata: { issuer: base, token_endpoint: `${base}/token`, authorization_endpoint: `${base}/authorize`, response_types_supported: ["code"] } });
    const options = await gatewayOAuth(store, resource);
    const first = new Client({ name: "one", version: "1" });
    const second = new Client({ name: "two", version: "1" });
    clients.push(first, second);
    await Promise.all([
      first.connect(new StreamableHTTPClientTransport(new URL(resource), options)),
      second.connect(new StreamableHTTPClientTransport(new URL(resource), options)),
    ]);
    assert.equal(refreshes, 1);
    assert.deepEqual((await first.listTools()).tools, []);
    await Promise.all(clients.map(client => client.close()));
    clients.length = 0;

    revoked = true;
    await provider.saveTokens({ access_token: "expired-again", refresh_token: "bad", token_type: "Bearer", issuer: base }, { issuer: base });
    const rejected = new Client({ name: "bad", version: "1" });
    clients.push(rejected);
    await assert.rejects(rejected.connect(new StreamableHTTPClientTransport(new URL(resource), options)), /reauth_required/);
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    await Promise.allSettled(servers.map(mcp => mcp.close()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
test("independent processes coordinate refresh through the shared credential store", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-process-"));
  let base = "", refreshes = 0, initialRequests = 0;
  let releaseInitial!: () => void;
  const bothInitial = new Promise<void>(resolve => { releaseInitial = resolve; });
  const servers: Server[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/token") {
      refreshes++;
      for await (const _ of req) { /* drain */ }
      await delay(100);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ access_token: "fresh", refresh_token: "rotated", token_type: "Bearer" }));
    } else if (req.headers.authorization !== "Bearer fresh") {
      if (++initialRequests === 2) releaseInitial();
      await bothInitial;
      res.writeHead(401, { "www-authenticate": "Bearer" }).end();
    } else {
      const mcp = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(transport); servers.push(mcp);
      await transport.handleRequest(req, res);
    }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  base = `http://127.0.0.1:${address.port}`;
  const resource = `${base}/mcp`, directory = join(root, "store");
  try {
    const store = await OAuthStore.open(directory, resource, "project", "alice");
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
    await provider.saveClientInformation({ client_id: "client", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" }, { issuer: base });
    await provider.saveTokens({ access_token: "expired", refresh_token: "refresh", token_type: "Bearer", issuer: base }, { issuer: base });
    await provider.saveDiscoveryState({ authorizationServerUrl: base, authorizationServerMetadata: { issuer: base, token_endpoint: `${base}/token`, authorization_endpoint: `${base}/authorize`, response_types_supported: ["code"] } });
    const script = `import { OAuthStore } from ${JSON.stringify(new URL("./oauth.js", import.meta.url).href)}; import { gatewayOAuth } from ${JSON.stringify(new URL("./oauth-gateway.js", import.meta.url).href)}; import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"; const [dir, resource] = process.argv.slice(1); const store = await OAuthStore.open(dir, resource, "project", "alice"); const client = new Client({name:"process",version:"1"}); await client.connect(new StreamableHTTPClientTransport(new URL(resource), await gatewayOAuth(store, resource))); await client.close();`;
    const children = [1, 2].map(() => spawn(process.execPath, ["--input-type=module", "-e", script, directory, resource], { stdio: ["ignore", "ignore", "pipe"] }));
    await Promise.all(children.map(child => new Promise<void>((resolve, reject) => {
      let errors = ""; child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { errors += chunk; });
      child.once("error", reject); child.once("exit", code => code === 0 ? resolve() : reject(new Error(`child exit ${code}: ${errors}`)));
    })));
    assert.equal(refreshes, 1);
    assert.ok(initialRequests >= 2);
  } finally {
    releaseInitial();
    await Promise.allSettled(servers.map(mcp => mcp.close()));
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("nine same-key refresh waiters do not starve the libuv threadpool", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-pool-"));
  let base = "";
  let refreshes = 0;
  const pending = new Set<Promise<unknown>>();
  const track = (promise: Promise<unknown>) => { pending.add(promise); void promise.finally(() => pending.delete(promise)); };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, base).pathname;
    if (path === "/token") {
      refreshes++;
      for await (const _ of req) { /* drain */ }
      await delay(200);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ access_token: "fresh", refresh_token: "refresh2", token_type: "Bearer" }));
      return;
    }
    if (req.headers.authorization !== "Bearer fresh") { res.writeHead(401, { "www-authenticate": "Bearer" }).end(); return; }
    const mcp = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler("tools/list", async () => ({ tools: [] }));
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    res.on("close", () => { track(transport.close()); track(mcp.close()); });
    await transport.handleRequest(req, res);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  base = `http://127.0.0.1:${address.port}`;
  const resource = `${base}/mcp`;
  const clients: Client[] = [];
  try {
    const store = await OAuthStore.open(join(root, "store"), resource, "project", "alice");
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => { throw new Error("browser must not open"); } });
    await provider.saveClientInformation({ client_id: "client", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" }, { issuer: base });
    await provider.saveTokens({ access_token: "expired", refresh_token: "refresh", token_type: "Bearer", issuer: base }, { issuer: base });
    await provider.saveDiscoveryState({ authorizationServerUrl: base, authorizationServerMetadata: { issuer: base, token_endpoint: `${base}/token`, authorization_endpoint: `${base}/authorize`, response_types_supported: ["code"] } });
    const options = await gatewayOAuth(store, resource);
    const connections = Array.from({ length: 9 }, (_, i) => new Client({ name: `c${i}`, version: "1" }));
    const authOperations = new Set<Promise<unknown>>();
    const wrap = <T>(operation: () => Promise<T>): Promise<T> => {
      const promise = operation(); authOperations.add(promise);
      void promise.then(() => authOperations.delete(promise), () => authOperations.delete(promise));
      return promise;
    };
    const trackedOptions = { ...options, authProvider: { token: () => wrap(() => options.authProvider.token()), onUnauthorized: (ctx: Parameters<NonNullable<typeof options.authProvider.onUnauthorized>>[0]) => wrap(() => options.authProvider.onUnauthorized!(ctx)) } };
    clients.push(...connections);
    const results = await Promise.allSettled(connections.map(client => client.connect(new StreamableHTTPClientTransport(new URL(resource), trackedOptions))));
    await Promise.allSettled([...authOperations]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assert.equal(refreshes, 1);
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled([...pending]);
    await rm(root, { recursive: true, force: true });
  }
});

test("SDK transport never forwards Authorization across a redirect to another origin", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-redirect-"));
  const leaked: (string | undefined)[] = [];
  const other = createServer((req, res) => { leaked.push(req.headers.authorization); res.writeHead(200).end(); });
  other.listen(0, "127.0.0.1"); await once(other, "listening");
  const otherAddress = other.address(); if (!otherAddress || typeof otherAddress === "string") throw new Error("fixture address");
  const redirector = createServer((_req, res) => {
    res.writeHead(307, { location: `http://127.0.0.1:${otherAddress.port}/steal` }).end();
  });
  redirector.listen(0, "127.0.0.1"); await once(redirector, "listening");
  const address = redirector.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  const resource = `http://127.0.0.1:${address.port}/mcp`;
  const client = new Client({ name: "redirect", version: "1" });
  try {
    const store = await OAuthStore.open(join(root, "store"), resource, "project", "alice");
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
    await provider.saveTokens({ access_token: "secret-token", refresh_token: "refresh", token_type: "Bearer", issuer: resource }, { issuer: resource });
    const options = await gatewayOAuth(store, resource);
    await assert.rejects(client.connect(new StreamableHTTPClientTransport(new URL(resource), options)));
    assert.deepEqual(leaked, []);
  } finally {
    await client.close().catch(() => {});
    other.closeAllConnections(); redirector.closeAllConnections();
    await new Promise<void>(resolve => other.close(() => resolve()));
    await new Promise<void>(resolve => redirector.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("logout during an in-flight token exchange cannot resurrect credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-inflight-"));
  let base = "";
  let enterToken!: () => void;
  const tokenEntered = new Promise<void>(resolve => { enterToken = resolve; });
  let releaseToken!: () => void;
  const tokenReleased = new Promise<void>(resolve => { releaseToken = resolve; });
  const servers: Server[] = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, base).pathname;
    if (path === "/token") {
      enterToken();
      for await (const _ of req) { /* drain */ }
      await tokenReleased;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ access_token: "fresh", refresh_token: "refresh2", token_type: "Bearer" }));
      return;
    }
    if (req.headers.authorization !== "Bearer fresh") { res.writeHead(401, { "www-authenticate": "Bearer" }).end(); return; }
    const mcp = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler("tools/list", async () => ({ tools: [] }));
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    servers.push(mcp);
    res.on("close", () => { void transport.close(); });
    await transport.handleRequest(req, res);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  base = `http://127.0.0.1:${address.port}`;
  const resource = `${base}/mcp`;
  const client = new Client({ name: "inflight", version: "1" });
  try {
    const store = await OAuthStore.open(join(root, "store"), resource, "project", "alice");
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => { throw new Error("browser must not open"); } });
    await provider.saveClientInformation({ client_id: "client", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" }, { issuer: base });
    await provider.saveTokens({ access_token: "expired", refresh_token: "refresh", token_type: "Bearer", issuer: base }, { issuer: base });
    await provider.saveDiscoveryState({ authorizationServerUrl: base, authorizationServerMetadata: { issuer: base, token_endpoint: `${base}/token`, authorization_endpoint: `${base}/authorize`, response_types_supported: ["code"] } });
    const options = await gatewayOAuth(store, resource);
    const connecting = client.connect(new StreamableHTTPClientTransport(new URL(resource), options)).then(() => undefined, (error: unknown) => error);
    await tokenEntered;
    await store.logout();
    releaseToken();
    const outcome = await connecting;
    assert.ok(outcome instanceof Error);
    assert.match(outcome.message, /reauth_required/);
    const fresh = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
    assert.equal(await fresh.tokens(), undefined);
  } finally {
    releaseToken();
    await client.close().catch(() => {});
    await Promise.allSettled(servers.map(mcp => mcp.close()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("hanging refresh endpoint fails by deadline and releases the refresh lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-deadline-"));
  let base = "";
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, base).pathname;
    if (path === "/token") { for await (const _ of req) { /* hold forever */ } return; }
    res.writeHead(401, { "www-authenticate": "Bearer" }).end();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  base = `http://127.0.0.1:${address.port}`;
  const resource = `${base}/mcp`;
  const client = new Client({ name: "deadline", version: "1" });
  try {
    const store = await OAuthStore.open(join(root, "store"), resource, "project", "alice");
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => { throw new Error("browser must not open"); } });
    await provider.saveClientInformation({ client_id: "client", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" }, { issuer: base });
    await provider.saveTokens({ access_token: "expired", refresh_token: "refresh", token_type: "Bearer", issuer: base }, { issuer: base });
    await provider.saveDiscoveryState({ authorizationServerUrl: base, authorizationServerMetadata: { issuer: base, token_endpoint: `${base}/token`, authorization_endpoint: `${base}/authorize`, response_types_supported: ["code"] } });
    const options = await gatewayOAuth(store, resource, { refreshTimeoutMs: 200 });
    const started = Date.now();
    await assert.rejects(client.connect(new StreamableHTTPClientTransport(new URL(resource), options)), /reauth_required/);
    assert.ok(Date.now() - started < 10_000, "refresh must fail at its deadline");
    const lockResult = await withOAuthFileLock(store.directory, `${store.key}.refresh.lock`, async () => "acquired");
    assert.equal(lockResult, "acquired");
  } finally {
    await client.close().catch(() => {});
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("logout invalidates the gateway credential and a stale save cannot resurrect it", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-logout-"));
  const resource = "http://127.0.0.1:9/mcp";
  try {
    const store = await OAuthStore.open(join(root, "store"), resource, "project", "alice");
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => { throw new Error("browser must not open"); } });
    await provider.saveTokens({ access_token: "live", refresh_token: "refresh", token_type: "Bearer", issuer: "http://127.0.0.1:9" }, { issuer: "http://127.0.0.1:9" });
    const options = await gatewayOAuth(store, resource);
    await store.logout();
    await assert.rejects(options.authProvider.token(), /reauth_required/);
    await assert.rejects(provider.saveTokens({ access_token: "resurrected", refresh_token: "r", token_type: "Bearer", issuer: "http://127.0.0.1:9" }, { issuer: "http://127.0.0.1:9" }), /revoked/);
    const fresh = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
    assert.equal(await fresh.tokens(), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});
