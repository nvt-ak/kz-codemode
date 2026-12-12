import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchUpstream } from './upstream.js';
import { ExecutionError } from './execution/types.js';
import { Client } from '@modelcontextprotocol/client';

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

