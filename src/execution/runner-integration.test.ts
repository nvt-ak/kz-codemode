import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Client } from '@modelcontextprotocol/client';
import { executeCode } from './runner.js';
import { createPolicySnapshot } from '../policy.js';
import type { UpstreamEntry } from '../upstream.js';

const realTest = (name: string, fn: () => Promise<void>) => test(name, { skip: process.env.KZ_RUN_CONTAINER_TESTS !== '1' }, fn);
const policy = createPolicySnapshot({ allow: [{ server: 's', tool: 'tool' }] });
function upstreams(client: unknown): Map<string, UpstreamEntry> {
  return new Map([['s', { name: 's', original: { name: 'fixture' }, client: client as Client, limits: {} }]]);
}

realTest('runner retains sanitized recoverable warning and permits subsequent call', async () => {
  let calls = 0;
  const client = { callTool: async () => ++calls === 1 ? { isError: true, content: [{ type: 'text', text: 'private-error' }], _meta: { token: 'private-token' } } : { content: [{ type: 'text', text: 'ok' }] } };
  const result = await executeCode({ executionId: 'runner-recover', script: "try { await mcp.call('s', 'tool', {}); } catch {} return await mcp.call('s', 'tool', {});", policy, upstreams: upstreams(client) });
  assert.equal(result.output.status, 'succeeded');
  assert.deepEqual(result.trace.records.map(r => r.status), ['error', 'success']);
  assert.equal(result.trace.records[0].error?.code, 'TOOL_ERROR');
  assert.equal(JSON.stringify(result.trace).includes('private-error'), false);
  assert.equal(JSON.stringify(result.trace).includes('private-token'), false);
  assert.equal((result.output as any).warnings?.length, 1);
});

realTest('runner cannot turn caught policy denial into success', async () => {
  const result = await executeCode({ executionId: 'runner-policy', script: "try { await mcp.call('s', 'tool', {}); } catch {} return 'success';", policy: createPolicySnapshot({ allow: [] }), upstreams: new Map() });
  assert.notEqual(result.output.status, 'succeeded');
});

realTest('runner fails on uncaught MCP tool error', async () => {
  const result = await executeCode({ executionId: 'runner-uncaught', script: "return await mcp.call('s', 'tool', {});", policy, upstreams: upstreams({ callTool: async () => ({ isError: true, content: [{ type: 'text', text: 'failed' }] }) }) });
  assert.equal(result.output.status, 'failed');
  assert.equal(result.trace.records[0].error?.code, 'TOOL_ERROR');
});

realTest('runner fails on trace quota exceeded', async () => {
  const result = await executeCode({ executionId: 'runner-trace-quota', script: "return await mcp.call('s', 'tool', {});", policy, upstreams: upstreams({ callTool: async () => ({ content: [{ type: 'text', text: 'data' }] }) }), quotas: { maxTraceBytes: 1 } });
  assert.notEqual(result.output.status, 'succeeded');
  assert.equal(result.output.error?.code, 'QUOTA_EXCEEDED');
});

realTest('runner enforces final output quota', async () => {
  const result = await executeCode({ executionId: 'runner-output-quota', script: "return 'too long output string';", policy, upstreams: new Map(), quotas: { maxOutputBytes: 4 } });
  assert.notEqual(result.output.status, 'succeeded');
  assert.equal(result.output.error?.code, 'QUOTA_EXCEEDED');
});
