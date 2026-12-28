import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { dispatchUpstream } from './upstream.js';
import { ExecutionError } from './execution/types.js';
import { Client } from '@modelcontextprotocol/client';
import { connectCatalog, listCatalog } from './upstream-catalog.js';
import type { Config } from './config.js';

test('real MCP SDK handshake accepts a deadline crossing its 60s default without waiting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const sent: unknown[] = [];
  const transport = {
    start: async () => {},
    send: async (message: unknown) => { sent.push(message); },
    close: async () => {},
  };
  const client = new Client({ name: 'deadline-test', version: '1' });
  const pending = client.connect(transport as never, { timeout: 90_000, maxTotalTimeout: 90_000 });
  await setImmediate();
  assert.equal(sent.length, 1);
  t.mock.timers.tick(60_001);
  await setImmediate();
  assert.equal(sent.length, 1);
  t.mock.timers.tick(29_999);
  await assert.rejects(pending, /timed out/i);
  await client.close().catch(() => {});
});

test('catalog pagination consumes one aggregate deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const timeouts: number[] = [];
  let page = 0;
  const spec = { transport: 'stdio', command: process.execPath, args: [] } as Config['servers'][string];
  const mock = {
    request: async (_request: unknown, options: { timeout: number }) => {
      timeouts.push(options.timeout);
      page++;
      if (page === 1) {
        t.mock.timers.tick(40_000);
        return { tools: [{ name: 'one' }], nextCursor: 'next' };
      }
      return { tools: [{ name: 'two' }] };
    },
  } as unknown as Client;
  const result = await listCatalog(mock, spec, new AbortController().signal, Date.now() + 90_000);
  assert.deepEqual(result.map(({ name }) => name), ['one', 'two']);
  assert.deepEqual(timeouts, [90_000, 50_000]);
});


test('catalog discovery passes deadlines beyond SDK default and bounds each page to remaining time', async () => {
  const originalConnect = Client.prototype.connect;
  const connectOptions: Array<unknown> = [];
  Client.prototype.connect = async function (_transport, options) {
    connectOptions.push(options);
  };
  try {
    const spec = { transport: 'stdio', command: process.execPath, args: [] } as Config['servers'][string];
    const client = await connectCatalog(spec, new AbortController().signal, 90_000);
    assert.equal(connectOptions.length, 1);
    assert.equal((connectOptions[0] as { timeout: number }).timeout, 90_000);
    assert.equal((connectOptions[0] as { maxTotalTimeout: number }).maxTotalTimeout, 90_000);
    await client.close();

    const requests: Array<unknown> = [];
    const mock = { request: async (_request: unknown, options: unknown) => { requests.push(options); return { tools: [] }; } } as unknown as Client;
    await listCatalog(mock, spec, new AbortController().signal, Date.now() + 90_000);
    assert.ok((requests[0] as { timeout: number }).timeout >= 89_999 && (requests[0] as { timeout: number }).timeout <= 90_000);
    assert.equal((requests[0] as { maxTotalTimeout: number }).maxTotalTimeout, 90_000);
  } finally {
    Client.prototype.connect = originalConnect;
  }
});
class MockClient {
  constructor(private readonly response: unknown) {}
  async callTool() {
    return this.response;
  }
}

test('dispatchUpstream throws ExecutionError on isError: true in execution mode', async () => {
  const client = new MockClient({
    isError: true,
    content: [{ type: 'text', text: 'error happened' }],
    _meta: { custom: 'meta' },
  });

  const entry = {
    name: 'test-tool',
    original: { name: 'original-tool' },
    client: client as unknown as Client,
    limits: {},
  };

  await assert.rejects(
    () =>
      dispatchUpstream({
        entry,
        isExecutionMode: true,
      }),
    (err: unknown) => {
      assert(err instanceof ExecutionError);
      assert.equal(err.code, 'TOOL_ERROR');
      assert.equal(err.message, 'Upstream tool reported isError: true');
      const details = err.details as Record<string, unknown>;
      assert.equal(details.isError, true);
      assert.deepEqual(details._meta, { custom: 'meta' });
      return true;
    }
  );
});

test('dispatchUpstream rejects oversized result with structured OUTPUT_LIMIT quota exceeded', async () => {
  const client = new MockClient({
    content: [{ type: 'text', text: '1234567890abcdefghijklmnopqrstuvwxyz' }],
  });

  const entry = {
    name: 'test-tool',
    original: { name: 'original-tool' },
    client: client as unknown as Client,
    limits: {},
  };

  await assert.rejects(
    () =>
      dispatchUpstream({
        entry,
        quotas: { maxPerResultBytes: 10 },
      }),
    (err: unknown) => {
      assert(err instanceof ExecutionError);
      assert.equal(err.code, 'QUOTA_EXCEEDED');
      const details = err.details as Record<string, unknown>;
      assert.equal(details.code, 'OUTPUT_LIMIT');
      return true;
    }
  );
});

test('dispatchUpstream distinguishes CANCELLED from TIMEOUT', async () => {
  const controller = new AbortController();
  controller.abort();

  class SlowClient {
    async callTool(_req: unknown, opts: { signal?: AbortSignal }) {
      if (opts?.signal?.aborted) {
        throw new Error('aborted');
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return {};
    }
  }

  const entry = {
    name: 'test-tool',
    original: { name: 'original-tool' },
    client: new SlowClient() as unknown as Client,
    limits: { idleTimeoutMs: 1 },
  };

  await assert.rejects(
    () =>
      dispatchUpstream({
        entry,
        signal: controller.signal,
      }),
    (err: unknown) => {
      assert(err instanceof ExecutionError);
      assert.equal(err.code, 'CANCELLED');
      return true;
    }
  );
});

