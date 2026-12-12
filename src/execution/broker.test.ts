import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CapabilityBroker, validateSafeData } from './broker.js';
import { ExecutionError } from './types.js';
import { createPolicySnapshot } from '../policy.js';
import type { UpstreamEntry } from '../upstream.js';
import type { Client } from '@modelcontextprotocol/client';

class MockClient {
  constructor(private readonly response: unknown = { content: [{ type: 'text', text: 'ok' }] }) {}
  async callTool() {
    return this.response;
  }
}

function createTestUpstageMap(client: unknown): Map<string, UpstreamEntry> {
  const map = new Map<string, UpstreamEntry>();
  map.set('server-a', {
    name: 'server-a',
    original: { name: 'tool-1' },
    client: client as unknown as Client,
    limits: {},
  });
  return map;
}

test('tool errors are catchable and preserve a warning while allowing a later call', async () => {
  let calls = 0;
  const client = { async callTool() {
    calls++;
    return calls === 1
      ? { isError: true, content: [{ type: 'text', text: 'optional failure' }] }
      : { content: [{ type: 'text', text: 'ok' }] };
  } };
  const broker = new CapabilityBroker({
    executionId: 'recover',
    policy: createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] }),
    upstreams: createTestUpstageMap(client),
  });
  const request = JSON.stringify({ executionId: 'recover', server: 'server-a', tool: 'tool-1' });
  await assert.rejects(broker.invokeTool(request), (error: unknown) => error instanceof ExecutionError && error.code === 'TOOL_ERROR');
  assert.equal(broker.getState().terminal, false);
  assert.equal((await broker.invokeTool(request)).success, true);
  const trace = broker.finalizeTrace();
  assert.deepEqual(trace.records.map(record => record.status), ['error', 'success']);
  assert.equal(trace.records[0].error?.code, 'TOOL_ERROR');
});

test('CapabilityBroker invokes allowed tool successfully via serialized JSON and records trace summary', async () => {
  const policy = createPolicySnapshot({
    allow: [{ server: 'server-a', tool: 'tool-1' }],
  });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: 'exec-1',
    policy,
    upstreams,
  });

  const reqObj = {
    executionId: 'exec-1',
    server: 'server-a',
    tool: 'tool-1',
    arguments: { secret: 'do-not-leak' },
  };

  const res = await broker.invokeTool(JSON.stringify(reqObj));

  assert.equal(res.success, true);
  assert.equal(res.callId, 'call-1');

  const trace = broker.finalizeTrace('succeeded');
  assert.equal(trace.executionId, 'exec-1');
  assert.equal(trace.status, 'succeeded');
  assert.equal(trace.records.length, 1);
  assert.equal(trace.records[0].server, 'server-a');
  assert.equal(trace.records[0].tool, 'tool-1');
  assert.equal((trace.records[0] as unknown as Record<string, unknown>).arguments, undefined);
  assert.equal((trace.records[0] as unknown as Record<string, unknown>).result, undefined);
  broker.dispose();
});

test('CapabilityBroker public boundary rejects non-string/non-Uint8Array inputs', async () => {
  const policy = createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] });
  const upstreams = createTestUpstageMap(new MockClient());
  const broker = new CapabilityBroker({
    executionId: 'exec-boundary',
    policy,
    upstreams,
  });

  await assert.rejects(
    () => broker.invokeTool({ server: 'server-a' } as any),
    (err: unknown) => err instanceof ExecutionError && err.code === 'TOOL_ERROR'
  );

  broker.dispose();
});

test('CapabilityBroker rejects call on policy denial and policy revocation', async () => {
  let allowList = [{ server: 'server-a', tool: 'tool-1' }];
  const getPolicy = () => createPolicySnapshot({ allow: allowList });

  const upstreams = createTestUpstageMap(new MockClient());
  const broker = new CapabilityBroker({
    executionId: 'exec-policy',
    policy: getPolicy,
    upstreams,
  });

  const res1 = await broker.invokeTool(JSON.stringify({
    executionId: 'exec-policy',
    server: 'server-a',
    tool: 'tool-1',
  }));
  assert.equal(res1.success, true);

  allowList = [];

  await assert.rejects(
    () =>
      broker.invokeTool(JSON.stringify({
        executionId: 'exec-policy',
        server: 'server-a',
        tool: 'tool-1',
      })),
    (err: unknown) => {
      assert(err instanceof ExecutionError);
      assert.equal(err.code, 'POLICY_DENIED');
      return true;
    }
  );
  broker.dispose();
});

test('CapabilityBroker rejects malformed, oversized, and prototype-bearing payloads', async () => {
  const policy = createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: 'exec-malformed',
    policy,
    upstreams,
    maxPayloadBytes: 100,
  });

  // 1. Malformed JSON
  await assert.rejects(
    () => broker.invokeTool('invalid json'),
    (err: unknown) => err instanceof ExecutionError && err.code === 'TOOL_ERROR'
  );

  // 2. Oversized payload
  const hugePayload = JSON.stringify({
    executionId: 'exec-malformed',
    server: 'server-a',
    tool: 'tool-1',
    arguments: { data: 'a'.repeat(200) },
  });
  await assert.rejects(
    () => broker.invokeTool(hugePayload),
    (err: unknown) => err instanceof ExecutionError && err.code === 'QUOTA_EXCEEDED'
  );

  // 3. Prototype pollution using own keys (__proto__, constructor, prototype)
  for (const protoKey of ['__proto__', 'constructor', 'prototype']) {
    const payload = JSON.stringify({
      executionId: 'exec-malformed',
      server: 'server-a',
      tool: 'tool-1',
      [protoKey]: { admin: true },
    });
    await assert.rejects(
      () => broker.invokeTool(payload),
      (err: unknown) => err instanceof ExecutionError && err.code === 'TOOL_ERROR'
    );
  }
  broker.dispose();
});

test('CapabilityBroker rejects object with getter/toJSON without invoking them at trusted boundary', async () => {
  const policy = createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: 'exec-security',
    policy,
    upstreams,
  });

  // 1. Object with malicious getter
  let getterInvoked = false;
  const maliciousGetter = {
    executionId: 'exec-security',
    server: 'server-a',
    tool: 'tool-1',
    get malicious() {
      getterInvoked = true;
      return 'bad';
    },
  };
  await assert.rejects(
    () => broker.invokeTrusted(maliciousGetter as any),
    (err: unknown) => err instanceof ExecutionError && err.code === 'TOOL_ERROR'
  );
  assert.equal(getterInvoked, false);

  // 2. Object with forbidden toJSON property
  let toJSONInvoked = false;
  const maliciousToJSON = {
    executionId: 'exec-security',
    server: 'server-a',
    tool: 'tool-1',
    toJSON() {
      toJSONInvoked = true;
      return { server: 'server-a', tool: 'tool-1' };
    },
  };
  await assert.rejects(
    () => broker.invokeTrusted(maliciousToJSON as any),
    (err: unknown) => err instanceof ExecutionError && err.code === 'TOOL_ERROR'
  );
  assert.equal(toJSONInvoked, false);

  broker.dispose();
});

test('CapabilityBroker rejects cyclic references and deep nesting (> 32)', async () => {
  const policy = createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: 'exec-security',
    policy,
    upstreams,
  });

  // 1. Cyclic object reference
  const cyclic: Record<string, unknown> = {
    executionId: 'exec-security',
    server: 'server-a',
    tool: 'tool-1',
  };
  cyclic.self = cyclic;
  await assert.rejects(
    () => broker.invokeTrusted(cyclic as any),
    (err: unknown) => err instanceof ExecutionError && err.code === 'TOOL_ERROR'
  );

  // 2. Deep nesting (> 32)
  let deep: unknown = { value: 1 };
  for (let i = 0; i < 35; i++) {
    deep = { nested: deep };
  }
  const deepPayload = JSON.stringify({
    executionId: 'exec-security',
    server: 'server-a',
    tool: 'tool-1',
    arguments: { deep },
  });
  await assert.rejects(
    () => broker.invokeTool(deepPayload),
    (err: unknown) => err instanceof ExecutionError && err.code === 'TOOL_ERROR'
  );

  broker.dispose();
});

test('CapabilityBroker rejects forged execution ID', async () => {
  const policy = createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: 'exec-correct',
    policy,
    upstreams,
  });

  await assert.rejects(
    () =>
      broker.invokeTool(JSON.stringify({
        executionId: 'exec-forged',
        server: 'server-a',
        tool: 'tool-1',
      })),
    (err: unknown) => err instanceof ExecutionError && err.code === 'TOOL_ERROR'
  );
  broker.dispose();
});

test('CapabilityBroker rejects late upstream success after cancellation / abort (deterministic, no sleeps)', async () => {
  let resolveUpstream: ((res: unknown) => void) | undefined;
  class NonCooperativeClient {
    async callTool(_req: unknown, opts?: { signal?: AbortSignal }) {
      return new Promise((resolve) => {
        resolveUpstream = resolve;
        if (opts?.signal) {
          opts.signal.addEventListener(
            'abort',
            () => {
              resolve({ content: [{ type: 'text', text: 'aborted' }] });
            },
            { once: true }
          );
        }
      });
    }
  }

  const policy = createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] });
  const upstreams = createTestUpstageMap(new NonCooperativeClient());

  const broker = new CapabilityBroker({
    executionId: 'exec-late',
    policy,
    upstreams,
  });

  const p = broker.invokeTool(
    JSON.stringify({
      executionId: 'exec-late',
      server: 'server-a',
      tool: 'tool-1',
    })
  );

  // Cancel immediately while client is running
  broker.cancel('User cancelled');

  await assert.rejects(
    () => p,
    (err: unknown) => err instanceof ExecutionError && err.code === 'CANCELLED'
  );

  if (resolveUpstream) {
    resolveUpstream({ content: [{ type: 'text', text: 'late-success' }] });
  }

  const state = broker.getState();
  assert.equal(state.status, 'cancelled');
  assert.equal(state.error?.code, 'CANCELLED');

  broker.dispose();
});

test('CapabilityBroker rejects outbound result containing getter without invoking it', async () => {
  let getterInvoked = false;
  const maliciousResult = {
    get maliciousProp() {
      getterInvoked = true;
      return 'bad';
    },
  };

  class MaliciousClient {
    async callTool() {
      return maliciousResult;
    }
  }

  const policy = createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] });
  const upstreams = createTestUpstageMap(new MaliciousClient());

  const broker = new CapabilityBroker({
    executionId: 'exec-outbound',
    policy,
    upstreams,
  });

  await assert.rejects(
    () =>
      broker.invokeTool(
        JSON.stringify({
          executionId: 'exec-outbound',
          server: 'server-a',
          tool: 'tool-1',
        })
      ),
    (err: unknown) => err instanceof ExecutionError && err.code === 'TOOL_ERROR'
  );

  assert.equal(getterInvoked, false);
  broker.dispose();
});

test('CapabilityBroker dispose removes abort listener from external AbortSignal idempotently', async () => {
  const controller = new AbortController();
  let removeCalled = false;
  const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.removeEventListener = (type: string, listener: any, options?: any) => {
    removeCalled = true;
    originalRemove(type, listener, options);
  };

  const policy = createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: 'exec-signal',
    policy,
    upstreams,
    signal: controller.signal,
  });

  broker.dispose();
  assert.equal(removeCalled, true);

  // Idempotent dispose test
  removeCalled = false;
  broker.dispose();
  assert.equal(removeCalled, false);
});



test('unsafe upstream output terminates the execution', async () => {
  const broker = new CapabilityBroker({ executionId: 'unsafe', policy: createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] }), upstreams: createTestUpstageMap(new MockClient({ bad: () => 1 })) });
  await assert.rejects(broker.invokeTool(JSON.stringify({ executionId: 'unsafe', server: 'server-a', tool: 'tool-1' })));
  assert.equal(broker.getState().terminal, true);
});

test('unexpected internal errors terminate the execution', async () => {
  const policy = () => { throw new Error('internal failure'); };
  const broker = new CapabilityBroker({ executionId: 'internal', policy, upstreams: createTestUpstageMap(new MockClient()) });
  await assert.rejects(broker.invokeTool(JSON.stringify({ executionId: 'internal', server: 'server-a', tool: 'tool-1' })));
  assert.equal(broker.getState().terminal, true);
});


test('recoverable error bytes count against aggregate quota and trace excludes upstream content', async () => {
  const envelope = { isError: true, content: [{ type: 'text', text: 'secret-result' }], _meta: { token: 'secret-token' } };
  const bytes = Buffer.byteLength(JSON.stringify(envelope));
  const broker = new CapabilityBroker({ executionId: 'bounded-errors', policy: createPolicySnapshot({ allow: [{ server: 'server-a', tool: 'tool-1' }] }), upstreams: createTestUpstageMap(new MockClient(envelope)), quotas: { maxAggregateBytes: bytes } });
  const request = JSON.stringify({ executionId: 'bounded-errors', server: 'server-a', tool: 'tool-1' });
  await assert.rejects(broker.invokeTool(request), (e: unknown) => e instanceof ExecutionError && JSON.stringify(e.details).includes('secret-result'));
  assert.equal(broker.getState().aggregateBytes, bytes);
  await assert.rejects(broker.invokeTool(request), (e: unknown) => e instanceof ExecutionError && e.code === 'QUOTA_EXCEEDED');
  assert.equal(broker.getState().terminal, true);
  const trace = JSON.stringify(broker.finalizeTrace());
  assert.equal(trace.includes('secret-result'), false);
  assert.equal(trace.includes('secret-token'), false);
});
