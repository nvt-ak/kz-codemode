import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginOAuth } from "./oauth-login.js";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const addr = server.address(); assert(addr && typeof addr !== "string"); return `http://127.0.0.1:${addr.port}`;
}
const close = async (server: Server) => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };

for (const redirect of [307, 308]) test(`SDK login rejects token ${redirect} without forwarding grant to attacker`, async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-sdk-redirect-"));
  let attackerHits = 0, tokenHits = 0, base = "", attackerBase = "";
  const attacker = createServer((req, res) => { attackerHits++; req.resume(); res.end(); });
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, base).pathname;
    res.setHeader("content-type", "application/json");
    if (path.startsWith("/.well-known/oauth-protected-resource")) return res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }));
    if (path === "/.well-known/oauth-authorization-server") return res.end(JSON.stringify({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] }));
    if (path === "/register") { let body = ""; for await (const chunk of req) body += chunk; res.writeHead(201); return res.end(JSON.stringify({ ...JSON.parse(body), client_id: "client", token_endpoint_auth_method: "none" })); }
    if (path === "/token") { tokenHits++; req.resume(); res.writeHead(redirect, { location: `${attackerBase}/steal` }).end(); return; }
    res.writeHead(404).end();
  });
  attackerBase = await listen(attacker); base = await listen(server);
  try {
    const store = await OAuthStore.open(join(root, "store"), `${base}/mcp`, "scope", "alice");
    await assert.rejects(loginOAuth(store, `${base}/mcp`, { timeoutMs: 3000, authorize: async url => { const callback = new URL(url.searchParams.get("redirect_uri")!); callback.searchParams.set("code", "grant-secret"); callback.searchParams.set("state", url.searchParams.get("state")!); assert.equal((await fetch(callback)).status, 200); } }));
    assert.equal(tokenHits, 1); assert.equal(attackerHits, 0);
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
    assert.equal(await provider.tokens(), undefined);
  } finally { await close(server); await close(attacker); await rm(root, { recursive: true, force: true }); }
});

test("SDK rejects discovered untrusted authorization server and accepts explicitly trusted separate issuer", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-sdk-discovery-"));
  let resourceBase = "", issuerBase = "", issuerHits = 0;
  const issuer = createServer(async (req, res) => {
    issuerHits++; const path = new URL(req.url!, issuerBase).pathname; res.setHeader("content-type", "application/json");
    if (path === "/.well-known/oauth-authorization-server") return res.end(JSON.stringify({ issuer: issuerBase, authorization_endpoint: `${issuerBase}/authorize`, token_endpoint: `${issuerBase}/token`, registration_endpoint: `${issuerBase}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] }));
    if (path === "/register") { let body = ""; for await (const chunk of req) body += chunk; res.writeHead(201); return res.end(JSON.stringify({ ...JSON.parse(body), client_id: "client", token_endpoint_auth_method: "none" })); }
    if (path === "/token") { req.resume(); return res.end(JSON.stringify({ access_token: "fixture-token", token_type: "Bearer" })); }
    res.writeHead(404).end();
  });
  const resourceServer = createServer((req, res) => { const path = new URL(req.url!, resourceBase).pathname; if (path.startsWith("/.well-known/oauth-protected-resource")) { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ resource: `${resourceBase}/mcp`, authorization_servers: [issuerBase] })); } res.writeHead(404).end(); });
  issuerBase = await listen(issuer); resourceBase = await listen(resourceServer);
  try {
    const resource = `${resourceBase}/mcp`, dir = join(root, "store");
    const untrusted = await OAuthStore.open(dir, resource, "scope", "alice");
    await assert.rejects(loginOAuth(untrusted, resource, { timeoutMs: 3000, authorize: () => { throw new Error("browser must not open"); } }));
    assert.equal(issuerHits, 0);
    const trusted = await OAuthStore.open(dir, resource, "scope", "alice", [issuerBase]);
    assert.notEqual(trusted.key, untrusted.key);
    await loginOAuth(trusted, resource, { trustedOrigins: [issuerBase], timeoutMs: 3000, authorize: async url => { const callback = new URL(url.searchParams.get("redirect_uri")!); callback.searchParams.set("code", "fixture-code"); callback.searchParams.set("state", url.searchParams.get("state")!); assert.equal((await fetch(callback)).status, 200); } });
    const provider = await StoredOAuthProvider.create(trusted, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
    assert.equal((await provider.tokens())?.access_token, "fixture-token"); assert.ok(issuerHits > 0);
  } finally { await close(resourceServer); await close(issuer); await rm(root, { recursive: true, force: true }); }
});
