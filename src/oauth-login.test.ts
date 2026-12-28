import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginOAuth } from "./oauth-login.js";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";

test("SDK login rejects wrong state then exchanges callback with PKCE", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-login-"));
  let base = "";
  let verifier = "";
  let hangToken = false;
  let callbackUrl = "";
  const requests: string[] = [];
  const fixture = createServer(async (req, res) => {
    const url = new URL(req.url!, base);
    requests.push(`${req.method} ${url.pathname}`);
    res.setHeader("content-type", "application/json");
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }));
    if (url.pathname === "/.well-known/oauth-authorization-server") return res.end(JSON.stringify({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] }));
    if (url.pathname === "/register") { let body = ""; for await (const chunk of req) body += chunk; res.writeHead(201); return res.end(JSON.stringify({ ...JSON.parse(body), client_id: "fixture-client", token_endpoint_auth_method: "none" })); }
    if (url.pathname === "/token") {
      if (hangToken) return;
      let body = ""; for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body); verifier = params.get("code_verifier") ?? "";
      assert.equal(params.get("code"), "fixture-code");
      return res.end(JSON.stringify({ access_token: "fixture-token", token_type: "Bearer" }));
    }
    res.writeHead(404).end(`unexpected ${req.method} ${url.pathname}`);
  });
  fixture.listen(0, "127.0.0.1"); await once(fixture, "listening");
  const address = fixture.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  base = `http://127.0.0.1:${address.port}`;
  try {
    const store = await OAuthStore.open(join(root, "store"), `${base}/mcp`, "project", "alice");
    await loginOAuth(store, `${base}/mcp`, { timeoutMs: 3000, authorize: async url => {
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.ok(url.searchParams.get("code_challenge"));
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", "fixture-code"); callback.searchParams.set("state", "wrong");
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set("state", url.searchParams.get("state")!);
      assert.equal((await fetch(callback)).status, 200);
    } }).catch(error => { throw new Error(`fixture requests: ${requests.join(", ")}`, { cause: error }); });
    assert.ok(verifier.length >= 43);
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
    assert.equal((await provider.tokens())?.access_token, "fixture-token");
    await store.logout();
    hangToken = true;
    await assert.rejects(loginOAuth(store, `${base}/mcp`, { timeoutMs: 100, authorize: async url => {
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      callbackUrl = callback.href;
      callback.searchParams.set("code", "fixture-code"); callback.searchParams.set("state", url.searchParams.get("state")!);
      assert.equal((await fetch(callback)).status, 200);
    } }));
    await assert.rejects(fetch(callbackUrl));
    const afterTimeout = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
    assert.equal(await afterTimeout.tokens(), undefined);
  } finally {
    fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("SDK discovery timeout closes callback and stores no tokens", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-hang-"));
  const fixture = createServer(() => {});
  fixture.listen(0, "127.0.0.1"); await once(fixture, "listening");
  const address = fixture.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  const resource = `http://127.0.0.1:${address.port}/mcp`;
  try {
    const store = await OAuthStore.open(join(root, "store"), resource, "project", "alice");
    await assert.rejects(loginOAuth(store, resource, { timeoutMs: 100, authorize: () => { throw new Error("unexpected browser"); } }));
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1/callback", onAuthorization: () => {} });
    assert.equal(await provider.tokens(), undefined);
  } finally { fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
});
