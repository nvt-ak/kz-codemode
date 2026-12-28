import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { configSchema } from "./config.js";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";

test("private OAuth records isolate profile, resource and scope and revoke stale saves", async () => {
  const root = await mkdtemp(join(tmpdir(), "oauth-store-"));
  try {
    const directory = join(root, "private");
    const open = (resource = "https://example.test/mcp", scope = "project-a", profile = "alice") => OAuthStore.open(directory, resource, scope, profile);
    const store = await open();
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1:3000/callback", onAuthorization: () => {} });
    await provider.saveTokens({ access_token: "secret", token_type: "Bearer", issuer: "https://issuer.test" }, { issuer: "https://issuer.test" });
    assert.equal((await provider.tokens())?.access_token, "secret");
    for (const other of [await open("https://example.test/other"), await open(undefined, "project-b"), await open(undefined, undefined, "bob")]) {
      const p = await StoredOAuthProvider.create(other, { redirectUrl: "http://127.0.0.1:3000/callback", onAuthorization: () => {} });
      assert.equal(await p.tokens(), undefined);
    }
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    for (const file of await readdir(directory)) assert.equal((await stat(join(directory, file))).mode & 0o777, 0o600);
    await store.logout();
    await assert.rejects(provider.saveTokens({ access_token: "stale", token_type: "Bearer", issuer: "https://issuer.test" }, { issuer: "https://issuer.test" }), /revoked/);
    const fresh = await StoredOAuthProvider.create(store, { redirectUrl: "http://127.0.0.1:3000/callback", onAuthorization: () => {} });
    assert.equal(await fresh.tokens(), undefined);
    await assert.rejects(OAuthStore.open(directory, "https://example.test", "scope", "../escape"), /identity/);
    await assert.rejects(OAuthStore.open(`${directory}/../escape`, "https://example.test", "scope", "alice"), /identity/);
    await chmod(directory, 0o755);
    await assert.rejects(open(), /private/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("OAuth configuration rejects conflicting Authorization", () => {
  const server = { transport: "http", url: "https://example.test/mcp", oauth: { profile: "alice", scope: "project" } };
  assert.equal(configSchema.safeParse({ servers: { x: server } }).success, true);
  assert.equal(configSchema.safeParse({ servers: { x: { ...server, headers: { aUtHoRiZaTiOn: "Bearer token" } } } }).success, false);
  assert.equal(configSchema.safeParse({ servers: { x: { ...server, oauth: { ...server.oauth, profile: "../bob" } } } }).success, false);
});
