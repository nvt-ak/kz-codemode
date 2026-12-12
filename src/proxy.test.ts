import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startGateway } from './gateway.js';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';

test('proxy discovers paginated upstream tools and preserves native result', async () => {
  const fixture = fileURLToPath(new URL('./mock-upstream.js', import.meta.url));
  const gateway = await startGateway({ servers: { fixture: { transport: 'stdio', command: process.execPath, args: [fixture] } }, policy: { allow: [{ server: 'fixture', tool: 'first' }] } }, 0);
  const address = gateway.http.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/mcp`;
  const native = new Client({ name: 'test', version: '1' });
  const discover = new Client({ name: 'test', version: '1' });
  try {
    await native.connect(new StreamableHTTPClientTransport(new URL(base + '?codemode=false')));
    const tools = (await native.listTools()).tools;
    assert.equal(tools.length, 2);
    assert(tools.every(tool => tool.name.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(tool.name)));
    assert.notEqual(tools[0].name, tools[1].name);
    const first = tools.find(t => t.description === 'example fixture'); assert(first);
    const progress: number[] = [];
    const result = await native.callTool({ name: first.name, arguments: { value: 'hello' }, _meta: { custom: 'present' } }, { onprogress: event => { progress.push(event.progress); } });
    assert.deepEqual(result.content, [{ type: 'text', text: 'hello' }]);
    assert.equal(result.isError, true); assert.deepEqual(result.structuredContent, { ok: true }); assert.deepEqual(result._meta, { fixture: true, receivedMeta: 'present' }); assert.deepEqual(progress, [1]);
    await discover.connect(new StreamableHTTPClientTransport(new URL(base)));
    const search = await discover.callTool({ name: 'search', arguments: { query: 'example' } });
    assert.equal(search.content[0].type, 'text');
    if (search.content[0].type === 'text') assert.match(search.content[0].text, new RegExp(first.name));
  } finally { await native.close(); await discover.close(); await gateway.close(); }
});

test('connects to an HTTP mock upstream', async () => {
  const upstream = new Server({ name: 'http-fixture', version: '1' }, { capabilities: { tools: {} } });
  upstream.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'remote', inputSchema: { type: 'object' } }] }));
  upstream.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'http result' }] }));
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  await upstream.connect(transport);
  const server = createServer((req, res) => { void transport.handleRequest(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const gateway = await startGateway({ servers: { fixture: { transport: 'http', url: `http://127.0.0.1:${address.port}/mcp` } }, policy: { allow: [{ server: 'fixture', tool: 'remote' }] } }, 0);
  const gatewayAddress = gateway.http.address(); assert(gatewayAddress && typeof gatewayAddress !== 'string');
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gatewayAddress.port}/mcp?codemode=false`)));
    const tools = (await client.listTools()).tools; assert.equal(tools.length, 1);
    const result = await client.callTool({ name: tools[0].name, arguments: {} });
    assert.deepEqual(result.content, [{ type: 'text', text: 'http result' }]);
  } finally {
    await client.close(); await gateway.close(); await upstream.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});



test('stdio environment is allowlisted and explicit values win', async () => {
  const fixture = fileURLToPath(new URL('./mock-upstream.js', import.meta.url));
  process.env.KZ_TEST_SECRET = 'hidden'; process.env.KZ_TEST_ALLOWED = 'inherited'; process.env.KZ_TEST_CONFIGURED = 'parent';
  const gateway = await startGateway({ servers: { fixture: { transport: 'stdio', command: process.execPath, args: [fixture], inheritEnv: ['KZ_TEST_ALLOWED', 'KZ_TEST_CONFIGURED'], env: { KZ_TEST_CONFIGURED: 'explicit' } } }, policy: { allow: [{ server: 'fixture', tool: 'first' }] } }, 0);
  const address = gateway.http.address(); assert(address && typeof address !== 'string');
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp?codemode=false`)));
    const tool = (await client.listTools()).tools.find(t => t.description === 'example fixture'); assert(tool);
    const result = await client.callTool({ name: tool.name, arguments: { value: 'env' } });
    assert.deepEqual(JSON.parse((result.content as { text: string }[])[0].text), { secret: null, allowed: 'inherited', configured: 'explicit', home: null });
  } finally { await client.close(); await gateway.close(); delete process.env.KZ_TEST_SECRET; delete process.env.KZ_TEST_ALLOWED; delete process.env.KZ_TEST_CONFIGURED; }
});

test('cyclic upstream pagination fails bootstrap', async () => {
  const fixture = fileURLToPath(new URL('./mock-upstream.js', import.meta.url));
  await assert.rejects(startGateway({ servers: { fixture: { transport: 'stdio', command: process.execPath, args: [fixture], env: { FIXTURE_CYCLE: 'yes' } } } }, 0), /pagination|cursor repeated/);
});

test('progress resets idle timeout but cannot extend hard deadline', async () => {
  const fixture = fileURLToPath(new URL('./mock-upstream.js', import.meta.url));
  const gateway = await startGateway({ servers: { fixture: { transport: 'stdio', command: process.execPath, args: [fixture], idleTimeoutMs: 100, maxTotalTimeoutMs: 180 } }, policy: { allow: [{ server: 'fixture', tool: 'first' }] } }, 0);
  const address = gateway.http.address(); assert(address && typeof address !== 'string');
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp?codemode=false`)));
    const tool = (await client.listTools()).tools.find(t => t.description === 'example fixture'); assert(tool);
    let progress = 0; const started = Date.now();
    await assert.rejects(client.callTool({ name: tool.name, arguments: { value: 'slow' } }, { onprogress: () => { progress++; } }), /Upstream tool call failed/);
    assert(progress >= 2); assert(Date.now() - started < 800);
  } finally { await client.close(); await gateway.close(); }
});

test('catalog refresh discovers new tools without granting native access', async () => {
  let calls = 0;
  let includeNew = false;
  const upstream = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: { listChanged: true } } });
  upstream.setRequestHandler('tools/list', async () => ({ tools: [
    { name: 'existing', inputSchema: { type: 'object' } },
    ...(includeNew ? [{ name: 'new_tool', inputSchema: { type: 'object' as const } }] : []),
  ] }));
  upstream.setRequestHandler('tools/call', async () => { calls++; return { content: [] }; });
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  await upstream.connect(transport);
  const server = createServer((req, res) => { void transport.handleRequest(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const gateway = await startGateway({ servers: { fixture: { transport: 'http', url: `http://127.0.0.1:${address.port}/mcp` } }, policy: { allow: [{ server: 'fixture', tool: 'existing' }] } }, 0);
  const gatewayAddress = gateway.http.address(); assert(gatewayAddress && typeof gatewayAddress !== 'string');
  const base = `http://127.0.0.1:${gatewayAddress.port}/mcp`;
  const native = new Client({ name: 'test', version: '1' });
  const discovery = new Client({ name: 'test', version: '1' });
  try {
    await native.connect(new StreamableHTTPClientTransport(new URL(base + '?codemode=false')));
    await discovery.connect(new StreamableHTTPClientTransport(new URL(base)));
    assert.equal((await native.listTools()).tools.length, 1);
    includeNew = true;
    await upstream.sendToolListChanged();
    const deadline = Date.now() + 5000;
    let found: { name: string; originalName: string; permission: { allowed: boolean } } | undefined;
    while (!found && Date.now() < deadline) {
      const result = await discovery.callTool({ name: 'search', arguments: { query: 'new_tool' } });
      assert.equal(result.content[0].type, 'text');
      if (result.content[0].type === 'text') found = JSON.parse(result.content[0].text)[0];
    }
    assert(found, 'new tool should appear in discovery after catalog refresh');
    assert.equal(found.originalName, 'new_tool');
    assert.equal(found.permission.allowed, false);
    const nativeTools = (await native.listTools({ }, { cacheMode: 'bypass' })).tools;
    assert(nativeTools.some(tool => tool.name === found.name));
    await assert.rejects(native.callTool({ name: found.name }), /Policy denied/);
    assert.equal(calls, 0);
  } finally {
    await native.close(); await discovery.close(); await gateway.close(); await upstream.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('native denied calls never reach upstream', async () => {
  let calls = 0;
  const upstream = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
  upstream.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'remote', inputSchema: { type: 'object' } }] }));
  upstream.setRequestHandler('tools/call', async () => { calls++; return { content: [] }; });
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  await upstream.connect(transport);
  const server = createServer((req, res) => { void transport.handleRequest(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const gateway = await startGateway({ servers: { fixture: { transport: 'http', url: `http://127.0.0.1:${address.port}/mcp` } } }, 0);
  const gatewayAddress = gateway.http.address(); assert(gatewayAddress && typeof gatewayAddress !== 'string');
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gatewayAddress.port}/mcp?codemode=false`)));
    const tool = (await client.listTools()).tools[0];
    await assert.rejects(client.callTool({ name: tool.name }), /Policy denied/);
    assert.equal(calls, 0);
    await gateway.reloadPolicy(async () => ({ policy: { allow: [{ server: 'fixture', tool: 'remote' }] } }));
    await client.callTool({ name: tool.name }); assert.equal(calls, 1);
    await gateway.reloadPolicy(async () => { throw new Error('unreadable'); });
    await assert.rejects(client.callTool({ name: tool.name }), /Policy denied/); assert.equal(calls, 1);
  } finally {
    await client.close(); await gateway.close(); await upstream.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
