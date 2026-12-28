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
