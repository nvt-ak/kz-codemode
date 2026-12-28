import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { oauthFetch, normalizeTrustedOrigin, validateOAuthDestination } from "./oauth-network.js";
import { configSchema } from "./config.js";

for (const status of [307, 308]) test(`OAuth token POST rejects ${status} without forwarding secrets`, async () => {
  let leaked = 0;
  const attacker = createServer((req, res) => { leaked++; req.resume(); res.end(); });
  attacker.listen(0, "127.0.0.1"); await once(attacker, "listening");
  const addr = attacker.address(); assert(addr && typeof addr !== "string");
  const issuer = createServer((req, res) => { req.resume(); res.writeHead(status, { location: `http://127.0.0.1:${addr.port}/steal` }).end(); });
  issuer.listen(0, "127.0.0.1"); await once(issuer, "listening");
  const origin = issuer.address(); assert(origin && typeof origin !== "string");
  try {
    const url = `http://127.0.0.1:${origin.port}`;
    await assert.rejects(oauthFetch(url, [])(`${url}/token`, { method: "POST", body: "code=secret&code_verifier=secret" }));
    assert.equal(leaked, 0);
  } finally { issuer.closeAllConnections(); attacker.closeAllConnections(); await Promise.all([new Promise<void>(r => issuer.close(() => r())), new Promise<void>(r => attacker.close(() => r()))]); }
});

test("untrusted local metadata targets are rejected before network access and explicit separate origin is allowed", async () => {
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.end("ok"); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    assert.throws(() => oauthFetch("https://resource.example/mcp", [])(`${origin}/.well-known/openid-configuration`), /Untrusted/);
    assert.equal(hits, 0);
    assert.equal((await oauthFetch("https://resource.example/mcp", [origin])(`${origin}/token`)).status, 200);
    assert.equal(hits, 1);
    for (const value of ["https://user:pass@example.com", "https://example.com/path", "http://example.com", "https://example.com/?q=1"]) assert.throws(() => normalizeTrustedOrigin(value));
    assert.throws(() => validateOAuthDestination("blob:https://resource.example/id", "https://resource.example/mcp", []), /Untrusted/);
    assert.throws(() => validateOAuthDestination("https://user@resource.example/authorize", "https://resource.example/mcp", []), /Untrusted/);
    assert.throws(() => configSchema.parse({ servers: { x: { transport: "http", url: "https://resource.example", oauth: { profile: "a", scope: "b", trustedOrigins: ["https://user@example.com"] } } } }));
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
