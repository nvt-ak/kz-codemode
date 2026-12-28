import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSources } from "./managed-sources.js";
import { applyOAuthBindings, parseAuthConfig, resolveOAuthBindings } from "./oauth-resolver.js";

async function fixture(servers: Record<string, unknown>) {
  const home = await mkdtemp(join(tmpdir(), "oauth-resolver-"));
  await mkdir(join(home, ".omp/agent"), { recursive: true });
  const path = join(home, ".omp/agent/mcp.json");
  await writeFile(path, JSON.stringify({ mcpServers: servers }));
  const discovery = await discoverSources(home, []);
  return { home, discovery, path };
}

test("OAuth mapping binds exactly one discovered scope by realpath, scope path and server", async () => {
  const { home, discovery, path } = await fixture({ api: { type: "http", url: "https://example.test/mcp" } });
  try {
    const real = await realpath(path);
    const source = discovery.sources.find((item) => item.real === real);
    assert.ok(source, "discovered source");
    const scope = source.scopes[0];
    const mapping = parseAuthConfig(`version: 1
upstreams:
  - source: ${real}
    scope: ${JSON.stringify(scope.path)}
    server: api
    resource: https://example.test/mcp
    profile: alice
`);
    const [binding] = resolveOAuthBindings(mapping, discovery);
    assert.equal(binding.server, "api");
    assert.equal(binding.profile, "alice");
    assert.match(binding.bindingScope, /^src:[0-9a-f]{64}$/);
    assert.ok(!binding.bindingScope.includes(home), "binding scope must not embed paths");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("OAuth mapping rejects URL mismatch, static Authorization, unknown server and duplicate profile", async () => {
  const { home, discovery, path } = await fixture({
    api: { type: "http", url: "https://example.test/mcp" },
    fixed: { type: "http", url: "https://example.test/fixed", headers: { Authorization: "Bearer static" } },
  });
  try {
    const real = await realpath(path);
    const scope = JSON.stringify(discovery.sources.find((item) => item.real === real)!.scopes[0].path);
    const entry = (server: string, resource: string, profile = "alice") => `  - source: ${real}\n    scope: ${scope}\n    server: ${server}\n    resource: ${resource}\n    profile: ${profile}\n`;
    const run = (text: string) => resolveOAuthBindings(parseAuthConfig(`version: 1\nupstreams:\n${text}`), discovery);
    assert.throws(() => run(entry("api", "https://example.test/other")), /does not match provider URL/);
    assert.throws(() => run(entry("fixed", "https://example.test/fixed")), /static Authorization/);
    assert.throws(() => run(entry("missing", "https://example.test/mcp")), /no enabled upstream/);
    assert.throws(() => run(entry("api", "https://example.test/mcp") + entry("api", "https://example.test/mcp", "bob")), /Duplicate OAuth mapping target/);
    assert.throws(() => run(entry("api", "https://example.test/mcp") + entry("fixed", "https://example.test/fixed")), /Duplicate OAuth profile/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("OAuth mapping rejects credential-bearing or non-loopback plain HTTP resources at parse time", () => {
  for (const resource of ["https://user:pw@example.test/mcp", "http://example.test/mcp", "https://example.test/mcp#frag"]) {
    assert.throws(() => parseAuthConfig(`version: 1\nupstreams:\n  - source: /x\n    scope: []\n    server: api\n    resource: ${resource}\n    profile: alice\n`));
  }
});

test("bindings apply to a copy with an explicit oauth reference and no token material", async () => {
  const { home, discovery, path } = await fixture({ api: { type: "http", url: "https://example.test/mcp" } });
  try {
    const real = await realpath(path);
    const scope = discovery.sources.find((item) => item.real === real)!.scopes[0];
    const bindings = resolveOAuthBindings(parseAuthConfig(`version: 1\nupstreams:\n  - source: ${real}\n    scope: ${JSON.stringify(scope.path)}\n    server: api\n    resource: https://example.test/mcp\n    profile: alice\n`), discovery);
    const original = scope.servers;
    const applied = applyOAuthBindings(original, bindings);
    assert.equal(original.api.transport === "http" && original.api.oauth, undefined, "input must not be mutated");
    assert.deepEqual(applied.api, { transport: "http", url: "https://example.test/mcp", oauth: { profile: "alice", scope: bindings[0].bindingScope, trustedOrigins: [] } });
    assert.ok(!JSON.stringify(applied).includes("Bearer"));
  } finally { await rm(home, { recursive: true, force: true }); }
});
