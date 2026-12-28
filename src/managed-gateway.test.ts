import { test } from "node:test";
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startGateway } from "./gateway.js";
import { probe } from "./managed-setup.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";

test("managed listener rejects native mode before allocating fresh or reused sessions", async () => {
  const gateway = await startGateway({}, 0, { managed: true, sandbox: {
    image: "fixture", verifyGate: async () => ({ approved: true, profileId: "fixture", imageId: "sha256:fixture", platform: "linux/arm64", serverVersion: "fixture" }),
    discoverOrphans: async () => [],
  } });
  const address = gateway.http.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/mcp`;
  const client = new Client({ name: "managed-test", version: "1" });
  try {
    const fresh = await fetch(`${base}?codemode=false`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) });
    assert.equal(fresh.status, 403);
    await client.connect(new StreamableHTTPClientTransport(new URL(base)));
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((tool) => tool.name), ["search", "execute"]);
    assert.deepEqual(tools[0].inputSchema, { type: "object", properties: { query: { type: "string" }, server: { type: "string" }, tool: { type: "string" } } });
    const id = client.transport?.sessionId;
    assert(id);
    const reused = await fetch(`${base}?codemode=false`, { method: "POST", headers: { "mcp-session-id": id, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    assert.equal(reused.status, 403);
    const duplicate = await fetch(`${base}?codemode=true&codemode=false`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(duplicate.status, 403);
  } finally { await client.close(); await gateway.close(); }
});

test("fresh and reused native requests never call the upstream", async () => {
  let calls = 0;
  const upstream = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
  upstream.setRequestHandler("tools/list", async () => ({ tools: [{ name: "read", inputSchema: { type: "object" } }] }));
  upstream.setRequestHandler("tools/call", async () => { calls++; return { content: [] }; });
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  await upstream.connect(transport);
  const http = createServer((req, res) => { void transport.handleRequest(req, res); });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const upstreamAddress = http.address(); assert(upstreamAddress && typeof upstreamAddress !== "string");
  const gateway = await startGateway({ servers: { fixture: { transport: "http", url: `http://127.0.0.1:${upstreamAddress.port}/mcp` } }, policy: { allow: [{ server: "fixture", tool: "read" }] } }, 0, { managed: true, sandbox: {
    image: "fixture", verifyGate: async () => ({ approved: true, profileId: "fixture", imageId: "sha256:fixture", platform: "linux/arm64", serverVersion: "fixture" }), discoverOrphans: async () => [],
  } });
  const address = gateway.http.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/mcp`;
  const client = new Client({ name: "fixture", version: "1" });
  try {
    const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    assert.equal((await fetch(`${base}?codemode=false`, { method: "POST", headers, body: initialize })).status, 403);
    await client.connect(new StreamableHTTPClientTransport(new URL(base)));
    assert.equal((await fetch(`${base}?codemode=false`, { method: "POST", headers: { ...headers, "mcp-session-id": client.transport!.sessionId! }, body: initialize })).status, 403);
    assert.equal(calls, 0);
  } finally { await client.close(); await gateway.close(); await upstream.close(); http.close(); }
});

test("managed control endpoint refuses unowned requests", async () => {
  let stopped = false;
  const gateway = await startGateway({}, 0, { managed: true, managedControl: { token: "secret-token", shutdown: () => { stopped = true; } }, sandbox: {
    image: "fixture", verifyGate: async () => ({ approved: true, profileId: "fixture", imageId: "sha256:fixture", platform: "linux/arm64", serverVersion: "fixture" }), discoverOrphans: async () => [],
  } });
  const address = gateway.http.address();
  assert(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/_managed`;
  try {
    assert.equal((await fetch(`${endpoint}/shutdown`, { method: "POST" })).status, 403);
    assert.equal((await fetch(`${endpoint}/health`, { headers: { authorization: "Bearer wrong" } })).status, 403);
    assert.equal((await fetch(`${endpoint}/health`, { headers: { authorization: "Bearer secret-token" } })).status, 204);
    assert.equal(stopped, false);
    assert.equal((await fetch(`${endpoint}/shutdown`, { method: "POST", headers: { authorization: "Bearer secret-token" } })).status, 204);
    assert.equal(stopped, true);
  } finally { await gateway.close(); }
});

test("setup probe executes the approved read and rejects upstream errors", async () => {
  let calls = 0;
  let fail = false;
  const upstream = new Server({ name: "probe-fixture", version: "1" }, { capabilities: { tools: {} } });
  upstream.setRequestHandler("tools/list", async () => ({ tools: [{ name: "read", inputSchema: { type: "object" as const } }] }));
  upstream.setRequestHandler("tools/call", async () => {
    calls++;
    return { content: [{ type: "text", text: fail ? "failure" : "ok" }], ...(fail ? { isError: true } : {}) };
  });
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  await upstream.connect(transport);
  const http = createServer((req, res) => { void transport.handleRequest(req, res); });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const upstreamAddress = http.address(); assert(upstreamAddress && typeof upstreamAddress !== "string");
  const gateway = await startGateway({ servers: { fixture: { transport: "http", url: `http://127.0.0.1:${upstreamAddress.port}/mcp` } }, policy: { allow: [{ server: "fixture", tool: "read" }] } }, 0, {
    managed: true,
    sandbox: { image: "fixture", verifyGate: async () => ({ approved: true, profileId: "fixture", imageId: "fixture", platform: "test", serverVersion: "test" }), discoverOrphans: async () => [] },
    executionDependencies: { runInContainer: async (options) => {
      const ref = options.arguments as { server: string; tool: string; arguments: Record<string, unknown> };
      await options.onCall({ executionId: options.executionId, server: ref.server, tool: ref.tool, arguments: ref.arguments });
      return { status: "succeeded", result: "ok", truncations: [], totalBytes: 0 };
    } },
  });
  const address = gateway.http.address(); assert(address && typeof address !== "string");
  const approval = [{ server: "fixture", tool: "read" }];
  const request = { server: "fixture", tool: "read", arguments: {} };
  try {
    await probe(address.port, approval, request);
    assert.equal(calls, 1);
    fail = true;
    await assert.rejects(probe(address.port, approval, request), /dispatch smoke/);
    assert.equal(calls, 2);
  } finally { await gateway.close(); await upstream.close(); http.close(); }
});

test("scoped gateways isolate catalogs and dispatch for identically named tools", async () => {
  const fixtures = await Promise.all(["a", "b"].map(async (name) => {
    let calls = 0;
    const upstream = new Server({ name, version: "1" }, { capabilities: { tools: {} } });
    upstream.setRequestHandler("tools/list", async () => ({ tools: [{ name: "read", inputSchema: { type: "object" as const } }] }));
    upstream.setRequestHandler("tools/call", async () => { calls++; return { content: [{ type: "text", text: name }] }; });
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
    await upstream.connect(transport);
    const http = createServer((req, res) => { void transport.handleRequest(req, res); });
    http.listen(0, "127.0.0.1"); await once(http, "listening");
    const address = http.address(); assert(address && typeof address !== "string");
    const gateway = await startGateway({ servers: { [name]: { transport: "http", url: `http://127.0.0.1:${address.port}/mcp` } }, policy: { allow: [{ server: name, tool: "read" }] } }, 0, {
      managed: true, managedToken: `provider-${name}`,
      sandbox: { image: "fixture", verifyGate: async () => ({ approved: true, profileId: "fixture", imageId: "fixture", platform: "test", serverVersion: "test" }), discoverOrphans: async () => [] },
      executionDependencies: { runInContainer: async (options) => {
        const ref = options.arguments as { server: string; tool: string; arguments: Record<string, unknown> };
        await options.onCall({ executionId: options.executionId, server: ref.server, tool: ref.tool, arguments: ref.arguments });
        return { status: "succeeded", result: "ok", truncations: [], totalBytes: 0 };
      } },
    });
    const gatewayAddress = gateway.http.address(); assert(gatewayAddress && typeof gatewayAddress !== "string");
    const client = new Client({ name, version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gatewayAddress.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer provider-${name}` } } }));
    return { name, client, gateway, upstream, http, calls: () => calls };
  }));
  try {
    for (const [index, fixture] of fixtures.entries()) {
      const other = fixtures[1 - index];
      const search = await fixture.client.callTool({ name: "search", arguments: { server: other.name, tool: "read" } });
      const content = search.content as { text?: string }[];
      assert.deepEqual(JSON.parse(content[0].text ?? "[]"), []);
      const result = await fixture.client.callTool({ name: "execute", arguments: { code: "return await mcp.call(args.server, args.tool, args.arguments);", arguments: { server: other.name, tool: "read", arguments: {} } } });
      const text = JSON.stringify(result);
      assert(!text.includes('"status":"succeeded"'));
      assert.equal(other.calls(), 0);
    }
    for (const fixture of fixtures) {
      const address = fixture.gateway.http.address(); assert(address && typeof address !== "string");
      await probe(address.port, [{ server: fixture.name, tool: "read" }], { server: fixture.name, tool: "read", arguments: {} }, `provider-${fixture.name}`);
      assert.equal(fixture.calls(), 1);
    }
  } finally {
    for (const fixture of fixtures) { await fixture.client.close(); await fixture.gateway.close(); await fixture.upstream.close(); fixture.http.close(); }
  }
});

test("managed endpoint rejects missing and incorrect bearer credentials before session allocation", async () => {
  let stopped = false;
  const gateway = await startGateway({}, 0, { managed: true, managedToken: "scope-secret", managedControl: { token: "control-secret", shutdown: () => { stopped = true; } }, sandbox: {
    image: "fixture", verifyGate: async () => ({ approved: true, profileId: "fixture", imageId: "fixture", platform: "test", serverVersion: "test" }), discoverOrphans: async () => [],
  } });
  const address = gateway.http.address(); assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const client = new Client({ name: "authorized", version: "1" });
  try {
    assert.equal((await fetch(url, { method: "POST", headers, body })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: { ...headers, authorization: "Bearer wrong" }, body })).status, 401);
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: "Bearer scope-secret" } } }));
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), ["execute", "search"]);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/_managed/shutdown`, { method: "POST", headers: { authorization: "Bearer scope-secret" } })).status, 403);
    assert.equal(stopped, false);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/_managed/shutdown`, { method: "POST", headers: { authorization: "Bearer control-secret" } })).status, 204);
    assert.equal(stopped, true);
  } finally { await client.close(); await gateway.close(); }
});

test("managed listener fails closed without an approved sandbox", async () => {
  await assert.rejects(startGateway({}, 0, { managed: true }), /approved sandbox/);
});

async function probeFixture(payloadBytes: number, quotas?: Record<string, number>) {
  const scripts: string[] = [];
  const upstream = new Server({ name: "quota-fixture", version: "1" }, { capabilities: { tools: {} } });
  upstream.setRequestHandler("tools/list", async () => ({ tools: [{ name: "read", inputSchema: { type: "object" as const } }] }));
  upstream.setRequestHandler("tools/call", async () => ({ content: [{ type: "text", text: "x".repeat(payloadBytes) }] }));
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  await upstream.connect(transport);
  const http = createServer((req, res) => { void transport.handleRequest(req, res); });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const upstreamAddress = http.address(); assert(upstreamAddress && typeof upstreamAddress !== "string");
  const gateway = await startGateway({ servers: { fixture: { transport: "http", url: `http://127.0.0.1:${upstreamAddress.port}/mcp` } }, policy: { allow: [{ server: "fixture", tool: "read" }] } }, 0, {
    managed: true,
    managedToken: "quota-token",
    sandbox: {
      image: "fixture",
      verifyGate: async () => ({ approved: true, profileId: "fixture", imageId: "fixture", platform: "test", serverVersion: "test" }),
      discoverOrphans: async () => [],
      ...(quotas ? { quotas } : {}),
    },
    // Fake sandbox: executes the real script text with `args` and an `mcp.call` bound to the trusted broker.
    // Output size is enforced by the runner's own maxOutputBytes check on the returned value.
    executionDependencies: { runInContainer: async (options) => {
      scripts.push(options.script);
      const mcp = { call: async (server: string, tool: string, callArgs: Record<string, unknown>) => {
        const res = await options.onCall({ executionId: options.executionId, server, tool, arguments: callArgs });
        if (!res.success) throw new Error(res.error?.message ?? "Tool error");
        return res.result;
      } };
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...names: string[]) => (...values: unknown[]) => Promise<unknown>;
      try {
        const value = await new AsyncFunction("mcp", "args", options.script)(mcp, options.arguments);
        return { status: "succeeded", result: value, truncations: [], totalBytes: 0 };
      } catch (err) {
        return { status: "failed", truncations: [], totalBytes: 0, error: { code: "TOOL_ERROR", message: err instanceof Error ? err.message : String(err) } };
      }
    } },
  });
  const address = gateway.http.address(); assert(address && typeof address !== "string");
  const client = new Client({ name: "quota-probe", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), { requestInit: { headers: { Authorization: "Bearer quota-token" } } }));
  return { gateway, port: address.port, scripts, client, close: async () => { await client.close(); await gateway.close(); http.closeAllConnections(); http.close(); await once(http, "close"); } };
}

const probeApproval = [{ server: "fixture", tool: "read", arguments: {} }];
const probeReadProbe = { server: "fixture", tool: "read", arguments: {} };

type ExecuteEnvelope = { isError?: boolean; body: unknown };

// Real HTTP MCP server exposing the gateway tool surface (`execute`, `search`).
// `execute` returns a caller-chosen envelope so probe()'s gate is driven by exact response shapes.
async function envelopeProbe(envelope: ExecuteEnvelope) {
  const server = new Server({ name: "envelope-fixture", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({ tools: [
    { name: "execute", inputSchema: { type: "object" as const } },
    { name: "search", inputSchema: { type: "object" as const } },
  ] }));
  server.setRequestHandler("tools/call", async (request) => {
    if (request.params.name === "search") {
      return { content: [{ type: "text", text: JSON.stringify([{ permission: { allowed: true }, inputSchema: { type: "object" } }]) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify(envelope.body) }], ...(envelope.isError ? { isError: true } : {}) };
  });
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  await server.connect(transport);
  const http = createServer((req, res) => { void transport.handleRequest(req, res); });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address(); assert(address && typeof address !== "string");
  return { port: address.port, close: async () => { http.closeAllConnections(); http.close(); await once(http, "close"); } };
}

const succeededTrace = (overrides: Record<string, unknown> = {}) => ({
  status: "succeeded",
  result: true,
  trace: { records: [{ server: "fixture", tool: "read", status: "success", ...overrides }] },
});

test("probe gate fails when execute isError is true even with a succeeded trace success", async () => {
  const fixture = await envelopeProbe({ isError: true, body: succeededTrace() });
  try {
    await assert.rejects(probe(fixture.port, probeApproval, probeReadProbe, "quota-token"), /fixture:read/);
  } finally { await fixture.close(); }
});

test("probe gate fails when a non-error succeeded envelope has no matching trace success", async () => {
  // Trace records for the wrong server, wrong tool, or no record at all must not satisfy the gate.
  const cases: Array<{ name: string; body: unknown }> = [
    { name: "missing trace", body: { status: "succeeded", result: true } },
    { name: "empty records", body: { status: "succeeded", result: true, trace: { records: [] } } },
    { name: "wrong server", body: succeededTrace({ server: "other" }) },
    { name: "wrong tool", body: succeededTrace({ tool: "write" }) },
    { name: "non-success status", body: succeededTrace({ status: "error" }) },
  ];
  for (const { name, body } of cases) {
    const fixture = await envelopeProbe({ body });
    try {
      await assert.rejects(probe(fixture.port, probeApproval, probeReadProbe, "quota-token"), /fixture:read/, name);
    } finally { await fixture.close(); }
  }
});

test("probe gate passes only for a non-error succeeded envelope with the exact matching trace success", async () => {
  const fixture = await envelopeProbe({ body: succeededTrace() });
  try {
    await probe(fixture.port, probeApproval, probeReadProbe, "quota-token");
  } finally { await fixture.close(); }
});

test("probe uses root quota details when the matching trace error is generic and empty", async () => {
  // Trace error with the generic code but no quota metadata; root details carry the limit.
  const fixture = await envelopeProbe({ body: {
    status: "failed",
    error: { code: "QUOTA_EXCEEDED", message: "over", details: { code: "OUTPUT_LIMIT", originalSize: 4135, maxPerResultBytes: 512 } },
    trace: { records: [{ server: "fixture", tool: "read", status: "error", error: { code: "QUOTA_EXCEEDED", message: "over" } }] },
  } });
  try {
    await assert.rejects(probe(fixture.port, probeApproval, probeReadProbe, "quota-token"), (error: Error) => {
      assert.match(error.message, /\(QUOTA_EXCEEDED\) \[reason=OUTPUT_LIMIT maxPerResultBytes=512 observed=4135\]/);
      return true;
    });
  } finally { await fixture.close(); }
});

test("probe prefers a conflicting nonempty matching trace quota error over root details", async () => {
  // Matching trace error carries its own limit; the root limit must not override it.
  const fixture = await envelopeProbe({ body: {
    status: "failed",
    error: { code: "QUOTA_EXCEEDED", message: "over", details: { code: "OUTPUT_LIMIT", originalSize: 9999, maxPerResultBytes: 9999 } },
    trace: { records: [{ server: "fixture", tool: "read", status: "error", error: { code: "QUOTA_EXCEEDED", message: "over", details: { code: "OUTPUT_LIMIT", originalSize: 4135, maxPerResultBytes: 512 } } }] },
  } });
  try {
    await assert.rejects(probe(fixture.port, probeApproval, probeReadProbe, "quota-token"), (error: Error) => {
      assert.match(error.message, /\[reason=OUTPUT_LIMIT maxPerResultBytes=512 observed=4135\]/);
      assert.doesNotMatch(error.message, /9999/);
      return true;
    });
  } finally { await fixture.close(); }
});

test("setup probe returns true: a 4KB upstream payload passes a 1KB output cap", async () => {
  // The probe must not echo the upstream payload into the execute result; a 1KB output cap
  // would reject any echo of the 4KB response, so success proves the bool return.
  const fixture = await probeFixture(4096, { maxOutputBytes: 1024 });
  try {
    await probe(fixture.port, probeApproval, probeReadProbe, "quota-token");
    assert.equal(fixture.scripts.length, 1);
    assert.match(fixture.scripts[0], /await mcp\.call\(args\.server, args\.tool, args\.arguments\); return true;/);
  } finally { await fixture.close(); }
});

test("echoing the upstream payload is rejected by the 1KB output cap that the bool probe passes", async () => {
  // Same upstream and cap, script that returns the call result: the runner's maxOutputBytes check rejects it.
  const fixture = await probeFixture(4096, { maxOutputBytes: 1024 });
  try {
    const echo = await fixture.client.callTool({ name: "execute", arguments: { code: "return await mcp.call(args.server, args.tool, args.arguments);", arguments: probeReadProbe } });
    const body = JSON.parse((echo.content as Array<{ text: string }>)[0].text) as { status: string; error?: { code: string; details?: { code?: string; maxOutputBytes?: number } } };
    assert.equal(body.status, "failed");
    assert.equal(body.error?.code, "QUOTA_EXCEEDED");
    assert.equal(body.error?.details?.code, "OUTPUT_LIMIT");
    assert.equal(body.error?.details?.maxOutputBytes, 1024);
  } finally { await fixture.close(); }
});

test("setup probe passes a response above an artificial output limit but below the upstream cap", async () => {
  // Upstream result ~4KB is under the 256KiB per-result cap; the 1KB output cap applies only to the returned value.
  const fixture = await probeFixture(4096, { maxPerResultBytes: 256 * 1024, maxOutputBytes: 1024 });
  try {
    await probe(fixture.port, probeApproval, probeReadProbe, "quota-token");
  } finally { await fixture.close(); }
});

test("probe failure reads root execution quota details from the real MCP envelope when trace details lack them", async () => {
  // Per-result cap breach with a trace record whose error has no quota metadata: the root execute error supplies it.
  const fixture = await probeFixture(4096, { maxPerResultBytes: 512 });
  try {
    const envelope = await fixture.client.callTool({ name: "execute", arguments: { code: "await mcp.call(args.server, args.tool, args.arguments); return true;", arguments: probeReadProbe } });
    const body = JSON.parse((envelope.content as Array<{ text: string }>)[0].text) as { status: string; error?: { code: string; details?: unknown }; trace?: { records?: Array<{ status: string; error?: { code: string; details?: unknown } }> } };
    assert.equal(body.status, "failed");
    assert.equal(body.error?.code, "QUOTA_EXCEEDED");
    // The trace record for the failed call carries the message but no details; root details are the only metadata.
    const traceError = body.trace?.records?.find((record) => record.status === "error")?.error;
    assert.ok(traceError, "trace records the failed call");
    assert.equal(traceError.details, undefined);
    assert.equal((body.error?.details as { code?: string } | undefined)?.code, "OUTPUT_LIMIT");
    await assert.rejects(probe(fixture.port, probeApproval, probeReadProbe, "quota-token"), (error: Error) => {
      assert.match(error.message, /\(QUOTA_EXCEEDED\) \[reason=OUTPUT_LIMIT maxPerResultBytes=512 observed=\d+\]/);
      return true;
    });
  } finally { await fixture.close(); }
});

test("setup probe still fails with classified QUOTA_EXCEEDED when the upstream per-result cap is exceeded", async () => {
  const fixture = await probeFixture(4096, { maxPerResultBytes: 512 });
  try {
    await assert.rejects(probe(fixture.port, probeApproval, probeReadProbe, "quota-token"), (error: Error) => {
      assert.match(error.message, /fixture:read \(QUOTA_EXCEEDED\) \[reason=OUTPUT_LIMIT maxPerResultBytes=512 observed=\d+\]/);
      assert.doesNotMatch(error.message, /x{20}|originalSize/);
      return true;
    });
  } finally { await fixture.close(); }
});
