import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startGateway } from './gateway.js';
import { previewImport } from './import.js';
import { configSchema } from './config.js';

test('strict config rejects unsupported fields', () => {
  assert.throws(() => configSchema.parse({ servers: { x: { transport: 'stdio', command: 'x', extra: true } } }));
});
test('import redacts secrets without mutating input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kz-test-'));
  try {
    const path = join(dir, 'fixture.json');
    const source = JSON.stringify({ mcpServers: { api: { type: 'http', url: 'https://user:pass@example.com/mcp?secret=value', headers: { Authorization: 'secret', Ref: '${TOKEN}' } }, local: { command: 'node', args: ['secret'] } } });
    await writeFile(path, source);
    const result = await previewImport('claude', path);
    const text = JSON.stringify(result);
    assert(!text.includes('secret')); assert(!text.includes('user:pass')); assert(text.includes('${TOKEN}'));
    const local = result.config.servers.local; assert.equal(local.transport, 'stdio');
    if (local.transport === 'stdio') assert.deepEqual(local.args, ['<REDACTED>']);
    await assert.rejects(previewImport('claude', join(dir, 'missing')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('native and discovery sessions and origin protection', async () => {
  const gateway = await startGateway({ servers: {} }, 0);
  const addr = gateway.http.address(); assert(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}/mcp`;
  const discovery = new Client({ name: 'test', version: '1' });
  const native = new Client({ name: 'test', version: '1' });
  try {
    const discoveryTransport = new StreamableHTTPClientTransport(new URL(base));
    await discovery.connect(discoveryTransport);
    assert.deepEqual((await discovery.listTools()).tools.map(t => t.name), ['search', 'describe']);
    const result = await discovery.callTool({ name: 'search', arguments: { query: 'anything' } });
    assert.equal(result.content[0].type, 'text');
    await native.connect(new StreamableHTTPClientTransport(new URL(base + '?codemode=false')));
    assert.equal((await native.listTools()).tools.length, 0);
    const rejected = await fetch(base, { method: 'POST', headers: { origin: 'https://evil.example' } });
    assert.equal(rejected.status, 403);
    const unknown = await fetch(base, { method: 'POST', headers: { 'mcp-session-id': 'unknown', 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }) });
    assert.equal(unknown.status, 404);
    assert(discoveryTransport.sessionId);
    const switched = await fetch(base + '?codemode=false', { method: 'POST', headers: { 'mcp-session-id': discoveryTransport.sessionId } });
    assert.equal(switched.status, 404);
    for (let i = 0; i < 5; i++) {
      const malformed = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{' });
      assert(malformed.status >= 400);
    }
    const badHost = await fetch(base, { headers: { host: 'evil.example' } });
    assert(badHost.status >= 400 && badHost.status < 500);
  } finally { await discovery.close(); await native.close(); await gateway.close(); }
});
