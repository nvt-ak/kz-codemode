import { test } from "node:test";
import assert from "node:assert/strict";
import { CapabilityBroker, validateSafeData } from "./broker.js";
import { ExecutionError, McpToolResultError } from "./types.js";
import { createPolicySnapshot } from "../policy.js";
import type { UpstreamEntry } from "../upstream.js";
import type { Client } from "@modelcontextprotocol/client";

class MockClient {
  constructor(
    private readonly response: unknown = {
      content: [{ type: "text", text: "ok" }],
    },
  ) {}
  async callTool() {
    return this.response;
  }
}

function createTestUpstageMap(client: unknown): Map<string, UpstreamEntry> {
  const map = new Map<string, UpstreamEntry>();
  map.set("server-a", {
    name: "server-a",
    original: { name: "tool-1" },
    client: client as unknown as Client,
    limits: {},
  });
  return map;
}

function testResolver(client: unknown) {
  const upstreams = createTestUpstageMap(client);
  return (server: string, tool: string) => {
    const entry = upstreams.get(server);
    return entry?.original.name === tool ? entry : undefined;
  };
}

test("queued tool removed before dequeue never dispatches despite unchanged allowlist", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const dispatched: string[] = [];
  const client = {
    async callTool(request: { name: string }) {
      dispatched.push(request.name);
      if (request.name === "hold") await gate;
      return { content: [] };
    },
  } as unknown as Client;
  let catalog = new Map(["hold", "removed"].map((tool) => [tool, {
    name: "s", original: { name: tool }, client, limits: {},
  }]));
  const broker = new CapabilityBroker({
    executionId: "queued-removal",
    policy: createPolicySnapshot({ allow: [
      { server: "s", tool: "hold" }, { server: "s", tool: "removed" },
    ] }),
    resolveTool: (server, tool) => server === "s" ? catalog.get(tool) : undefined,
    quotas: { maxConcurrency: 1 },
  });
  try {
    const active = broker.invokeTrusted({ executionId: "queued-removal", server: "s", tool: "hold" });
    const queued = broker.invokeTrusted({ executionId: "queued-removal", server: "s", tool: "removed" });
    const rejected = assert.rejects(queued, /Upstream tool not found: s:removed/);
    catalog = new Map([["hold", catalog.get("hold")!]]);
    release();
    await active;
    await rejected;
    assert.deepEqual(dispatched, ["hold"]);
    assert.equal(broker.getState().activeConcurrency, 0);
    assert.deepEqual(broker.finalizeTrace().records.map((r) => [r.tool, r.status]), [
      ["hold", "success"], ["removed", "error"],
    ]);
  } finally {
    release();
    broker.dispose();
  }
});

test("failPendingCalls forwards the serialized error details to queued calls", async () => {
  // ES2022 lib has no Promise.withResolvers; capture the resolver in a stored gate.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const client = {
    async callTool(request: { name: string }) {
      if (request.name === "hold") await gate;
      return { content: [] };
    },
  } as unknown as Client;
  const broker = new CapabilityBroker({
    executionId: "fail-pending-details",
    policy: createPolicySnapshot({ allow: [{ server: "s", tool: "hold" }, { server: "s", tool: "queued" }] }),
    resolveTool: (server, tool) => server === "s" ? { name: "s", original: { name: tool }, client, limits: {} } : undefined,
    quotas: { maxConcurrency: 1 },
  });
  try {
    const active = broker.invokeTrusted({ executionId: "fail-pending-details", server: "s", tool: "hold" });
    const queued = broker.invokeTrusted({ executionId: "fail-pending-details", server: "s", tool: "queued" });
    const rejected = assert.rejects(queued, (error: unknown) => {
      assert.ok(error instanceof ExecutionError);
      assert.equal(error.code, "QUOTA_EXCEEDED");
      assert.deepEqual(error.details, { code: "OUTPUT_LIMIT", originalSize: 9, maxPerResultBytes: 4 });
      return true;
    });
    broker.failPendingCalls({ code: "QUOTA_EXCEEDED", message: "over", details: { code: "OUTPUT_LIMIT", originalSize: 9, maxPerResultBytes: 4 } });
    await rejected;
    release();
    await active.catch(() => undefined);
  } finally {
    release();
  }
});

test("serialized pre-admission failures terminate execution", async () => {
  for (const input of [
    "{",
    JSON.stringify({
      executionId: "pre",
      server: "s",
      tool: "t",
      arguments: "bad",
    }),
    JSON.stringify({ executionId: "wrong", server: "s", tool: "t" }),
  ]) {
    const broker = new CapabilityBroker({
      executionId: "pre",
      policy: createPolicySnapshot({ allow: [] }),
      resolveTool: () => undefined,
    });
    await assert.rejects(broker.invokeTool(input));
    assert.equal(broker.getState().terminal, true);
    assert.equal(broker.getState().error?.code, "TOOL_ERROR");
    assert.equal(broker.getState().callsCount, 0);
  }
});

test("pre-admission invalid requests and queue overflow terminate execution", async () => {
  for (const request of [
    { executionId: "wrong", server: "s", tool: "t" },
    { executionId: "pre", server: "s", tool: "t", arguments: "bad" },
  ]) {
    const broker = new CapabilityBroker({
      executionId: "pre",
      policy: createPolicySnapshot({ allow: [] }),
      resolveTool: () => undefined,
    });
    await assert.rejects(broker.invokeTrusted(request as any));
    assert.equal(broker.getState().terminal, true);
    assert.equal(broker.getState().callsCount, 0);
    assert.equal(broker.getState().error?.code, "TOOL_ERROR");
  }
  let release!: () => void;
  const client = {
    callTool: async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { content: [] };
    },
  };
  const broker = new CapabilityBroker({
    executionId: "pre",
    policy: createPolicySnapshot({ allow: [{ server: "s", tool: "t" }] }),
    resolveTool: (server, tool) => server === "s" && tool === "t"
      ? { name: "s", original: { name: "t" }, client: client as unknown as Client, limits: {} }
      : undefined,
    quotas: { maxConcurrency: 1 },
    maxQueueSize: 1,
  });
  const request = { executionId: "pre", server: "s", tool: "t" };
  const active = broker.invokeTrusted(request).catch(() => {});
  const queued = broker.invokeTrusted(request).catch(() => {});
  await assert.rejects(
    broker.invokeTrusted(request),
    (error: any) => error.code === "QUOTA_EXCEEDED",
  );
  assert.equal(broker.getState().terminal, true);
  assert.equal(broker.getState().error?.code, "QUOTA_EXCEEDED");
  release();
  await Promise.all([active, queued]);
});

test("fatal policy denial records one trace entry", async () => {
  const broker = new CapabilityBroker({
    executionId: "single-denial",
    policy: createPolicySnapshot({ allow: [] }),
    resolveTool: () => undefined,
  });
  await assert.rejects(
    broker.invokeTool(
      Buffer.from(
        JSON.stringify({
          executionId: "single-denial",
          server: "s",
          tool: "t",
        }),
      ),
    ),
    (err: any) => err.code === "POLICY_DENIED",
  );
  assert.equal(broker.finalizeTrace().records.length, 1);
});

test("tight trace quota does not replace a recorded fatal policy error", async () => {
  const options = {
    executionId: "tight",
    policy: createPolicySnapshot({ allow: [] }),
    resolveTool: () => undefined,
  };
  const request = Buffer.from(
    JSON.stringify({ executionId: "tight", server: "s", tool: "t" }),
  );
  const baseline = new CapabilityBroker(options);
  await assert.rejects(baseline.invokeTool(request));
  const record = baseline.finalizeTrace().records[0];
  const broker = new CapabilityBroker({
    ...options,
    quotas: { maxTraceBytes: Buffer.byteLength(JSON.stringify(record)) + 10 },
  });
  await assert.rejects(
    broker.invokeTool(request),
    (err: any) => err.code === "POLICY_DENIED",
  );
  assert.equal(broker.finalizeTrace().records.length, 1);
});

test("missing upstream and aggregate precheck each record once", async () => {
  for (const scenario of ["missing", "aggregate"] as const) {
    const broker = new CapabilityBroker({
      executionId: scenario,
      policy: createPolicySnapshot({ allow: [{ server: "s", tool: "t" }] }),
      resolveTool: (server, tool) =>
        scenario !== "missing" && server === "s" && tool === "t"
          ? {
              name: "s",
              original: { name: "t" },
              client: new MockClient() as unknown as Client,
              limits: {},
            }
          : undefined,
      quotas: scenario === "aggregate" ? { maxAggregateBytes: 0 } : {},
    });
    await assert.rejects(
      broker.invokeTool(
        Buffer.from(
          JSON.stringify({ executionId: scenario, server: "s", tool: "t" }),
        ),
      ),
    );
    assert.equal(broker.finalizeTrace().records.length, 1, scenario);
  }
});

test("tool errors are catchable and preserve a warning while allowing a later call", async () => {
  let calls = 0;
  const client = {
    async callTool() {
      calls++;
      return calls === 1
        ? {
            isError: true,
            content: [{ type: "text", text: "optional failure" }],
          }
        : { content: [{ type: "text", text: "ok" }] };
    },
  };
  const broker = new CapabilityBroker({
    executionId: "recover",
    policy: createPolicySnapshot({
      allow: [{ server: "server-a", tool: "tool-1" }],
    }),
    resolveTool: testResolver(client),
  });
  const request = JSON.stringify({
    executionId: "recover",
    server: "server-a",
    tool: "tool-1",
  });
  await assert.rejects(
    broker.invokeTool(request),
    (error: unknown) =>
      error instanceof ExecutionError && error.code === "TOOL_ERROR",
  );
  assert.equal(broker.getState().terminal, false);
  assert.equal((await broker.invokeTool(request)).success, true);
  const trace = broker.finalizeTrace();
  assert.deepEqual(
    trace.records.map((record) => record.status),
    ["error", "success"],
  );
  assert.equal(trace.records[0].error?.code, "TOOL_ERROR");
});

test("CapabilityBroker invokes allowed tool successfully via serialized JSON and records trace summary", async () => {
  const policy = createPolicySnapshot({
    allow: [{ server: "server-a", tool: "tool-1" }],
  });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: "exec-1",
    policy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
  });

  const reqObj = {
    executionId: "exec-1",
    server: "server-a",
    tool: "tool-1",
    arguments: { secret: "do-not-leak" },
  };

  const res = await broker.invokeTool(JSON.stringify(reqObj));

  assert.equal(res.success, true);
  assert.equal(res.callId, "call-1");

  const trace = broker.finalizeTrace("succeeded");
  assert.equal(trace.executionId, "exec-1");
  assert.equal(trace.status, "succeeded");
  assert.equal(trace.records.length, 1);
  assert.equal(trace.records[0].server, "server-a");
  assert.equal(trace.records[0].tool, "tool-1");
  assert.equal(
    (trace.records[0] as unknown as Record<string, unknown>).arguments,
    undefined,
  );
  assert.equal(
    (trace.records[0] as unknown as Record<string, unknown>).result,
    undefined,
  );
  broker.dispose();
});

test("CapabilityBroker public boundary rejects non-string/non-Uint8Array inputs", async () => {
  const policy = createPolicySnapshot({
    allow: [{ server: "server-a", tool: "tool-1" }],
  });
  const upstreams = createTestUpstageMap(new MockClient());
  const broker = new CapabilityBroker({
    executionId: "exec-boundary",
    policy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
  });

  await assert.rejects(
    () => broker.invokeTool({ server: "server-a" } as any),
    (err: unknown) =>
      err instanceof ExecutionError && err.code === "TOOL_ERROR",
  );

  broker.dispose();
});

test("CapabilityBroker rejects call on policy denial and policy revocation", async () => {
  let allowList = [{ server: "server-a", tool: "tool-1" }];
  const getPolicy = () => createPolicySnapshot({ allow: allowList });

  const upstreams = createTestUpstageMap(new MockClient());
  const broker = new CapabilityBroker({
    executionId: "exec-policy",
    policy: getPolicy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
  });

  const res1 = await broker.invokeTool(
    JSON.stringify({
      executionId: "exec-policy",
      server: "server-a",
      tool: "tool-1",
    }),
  );
  assert.equal(res1.success, true);

  allowList = [];

  await assert.rejects(
    () =>
      broker.invokeTool(
        JSON.stringify({
          executionId: "exec-policy",
          server: "server-a",
          tool: "tool-1",
        }),
      ),
    (err: unknown) => {
      assert(err instanceof ExecutionError);
      assert.equal(err.code, "POLICY_DENIED");
      return true;
    },
  );
  broker.dispose();
});

test("CapabilityBroker rejects malformed, oversized, and prototype-bearing payloads", async () => {
  const policy = createPolicySnapshot({
    allow: [{ server: "server-a", tool: "tool-1" }],
  });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: "exec-malformed",
    policy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
    maxPayloadBytes: 100,
  });

  // 1. Malformed JSON
  await assert.rejects(
    () => broker.invokeTool("invalid json"),
    (err: unknown) =>
      err instanceof ExecutionError && err.code === "TOOL_ERROR",
  );

  assert.equal(broker.getState().terminal, true);

  // 2. Oversized payload
  const hugePayload = JSON.stringify({
    executionId: "exec-malformed",
    server: "server-a",
    tool: "tool-1",
    arguments: { data: "a".repeat(200) },
  });
  await assert.rejects(
    () =>
      new CapabilityBroker({
        executionId: "exec-malformed",
        policy,
        resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
        maxPayloadBytes: 100,
      }).invokeTool(hugePayload),
    (err: unknown) =>
      err instanceof ExecutionError && err.code === "QUOTA_EXCEEDED",
  );

  // 3. Prototype pollution using own keys (__proto__, constructor, prototype)
  for (const protoKey of ["__proto__", "constructor", "prototype"]) {
    const payload = JSON.stringify({
      executionId: "exec-malformed",
      server: "server-a",
      tool: "tool-1",
      [protoKey]: { admin: true },
    });
    await assert.rejects(
      () =>
        new CapabilityBroker({
          executionId: "exec-malformed",
          policy,
          resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
          maxPayloadBytes: 100,
        }).invokeTool(payload),
      (err: unknown) =>
        err instanceof ExecutionError && err.code === "TOOL_ERROR",
    );
  }
  broker.dispose();
});

test("CapabilityBroker rejects object with getter/toJSON without invoking them at trusted boundary", async () => {
  const policy = createPolicySnapshot({
    allow: [{ server: "server-a", tool: "tool-1" }],
  });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: "exec-security",
    policy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
  });

  // 1. Object with malicious getter
  let getterInvoked = false;
  const maliciousGetter = {
    executionId: "exec-security",
    server: "server-a",
    tool: "tool-1",
    get malicious() {
      getterInvoked = true;
      return "bad";
    },
  };
  await assert.rejects(
    () => broker.invokeTrusted(maliciousGetter as any),
    (err: unknown) =>
      err instanceof ExecutionError && err.code === "TOOL_ERROR",
  );
  assert.equal(getterInvoked, false);

  // 2. Object with forbidden toJSON property
  let toJSONInvoked = false;
  const maliciousToJSON = {
    executionId: "exec-security",
    server: "server-a",
    tool: "tool-1",
    toJSON() {
      toJSONInvoked = true;
      return { server: "server-a", tool: "tool-1" };
    },
  };
  await assert.rejects(
    () =>
      new CapabilityBroker({
        executionId: "exec-security",
        policy,
        resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
      }).invokeTrusted(maliciousToJSON as any),
    (err: unknown) =>
      err instanceof ExecutionError && err.code === "TOOL_ERROR",
  );
  assert.equal(toJSONInvoked, false);

  broker.dispose();
});

test("CapabilityBroker rejects cyclic references and deep nesting (> 32)", async () => {
  const policy = createPolicySnapshot({
    allow: [{ server: "server-a", tool: "tool-1" }],
  });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: "exec-security",
    policy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
  });

  // 1. Cyclic object reference
  const cyclic: Record<string, unknown> = {
    executionId: "exec-security",
    server: "server-a",
    tool: "tool-1",
  };
  cyclic.self = cyclic;
  await assert.rejects(
    () => broker.invokeTrusted(cyclic as any),
    (err: unknown) =>
      err instanceof ExecutionError && err.code === "TOOL_ERROR",
  );

  // 2. Deep nesting (> 32)
  let deep: unknown = { value: 1 };
  for (let i = 0; i < 35; i++) {
    deep = { nested: deep };
  }
  const deepPayload = JSON.stringify({
    executionId: "exec-security",
    server: "server-a",
    tool: "tool-1",
    arguments: { deep },
  });
  await assert.rejects(
    () =>
      new CapabilityBroker({
        executionId: "exec-security",
        policy,
        resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
      }).invokeTool(deepPayload),
    (err: unknown) =>
      err instanceof ExecutionError && err.code === "TOOL_ERROR",
  );

  broker.dispose();
});

test("CapabilityBroker rejects forged execution ID", async () => {
  const policy = createPolicySnapshot({
    allow: [{ server: "server-a", tool: "tool-1" }],
  });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: "exec-correct",
    policy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
  });

  await assert.rejects(
    () =>
      broker.invokeTool(
        JSON.stringify({
          executionId: "exec-forged",
          server: "server-a",
          tool: "tool-1",
        }),
      ),
    (err: unknown) =>
      err instanceof ExecutionError && err.code === "TOOL_ERROR",
  );
  broker.dispose();
});

test("CapabilityBroker rejects late upstream success after cancellation / abort (deterministic, no sleeps)", async () => {
  let resolveUpstream: ((res: unknown) => void) | undefined;
  class NonCooperativeClient {
    async callTool(_req: unknown, opts?: { signal?: AbortSignal }) {
      return new Promise((resolve) => {
        resolveUpstream = resolve;
        if (opts?.signal) {
          opts.signal.addEventListener(
            "abort",
            () => {
              resolve({ content: [{ type: "text", text: "aborted" }] });
            },
            { once: true },
          );
        }
      });
    }
  }

  const policy = createPolicySnapshot({
    allow: [{ server: "server-a", tool: "tool-1" }],
  });
  const upstreams = createTestUpstageMap(new NonCooperativeClient());

  const broker = new CapabilityBroker({
    executionId: "exec-late",
    policy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
  });

  const p = broker.invokeTool(
    JSON.stringify({
      executionId: "exec-late",
      server: "server-a",
      tool: "tool-1",
    }),
  );

  // Cancel immediately while client is running
  broker.cancel("User cancelled");

  await assert.rejects(
    () => p,
    (err: unknown) => err instanceof ExecutionError && err.code === "CANCELLED",
  );

  if (resolveUpstream) {
    resolveUpstream({ content: [{ type: "text", text: "late-success" }] });
  }

  const state = broker.getState();
  assert.equal(state.status, "cancelled");
  assert.equal(state.error?.code, "CANCELLED");

  broker.dispose();
});

test("CapabilityBroker rejects outbound result containing getter without invoking it", async () => {
  let getterInvoked = false;
  const maliciousResult = {
    get maliciousProp() {
      getterInvoked = true;
      return "bad";
    },
  };

  class MaliciousClient {
    async callTool() {
      return maliciousResult;
    }
  }

  const policy = createPolicySnapshot({
    allow: [{ server: "server-a", tool: "tool-1" }],
  });
  const upstreams = createTestUpstageMap(new MaliciousClient());

  const broker = new CapabilityBroker({
    executionId: "exec-outbound",
    policy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
  });

  await assert.rejects(
    () =>
      broker.invokeTool(
        JSON.stringify({
          executionId: "exec-outbound",
          server: "server-a",
          tool: "tool-1",
        }),
      ),
    (err: unknown) =>
      err instanceof ExecutionError && err.code === "TOOL_ERROR",
  );

  assert.equal(getterInvoked, false);
  broker.dispose();
});

test("CapabilityBroker dispose removes abort listener from external AbortSignal idempotently", async () => {
  const controller = new AbortController();
  let removeCalled = false;
  const originalRemove = controller.signal.removeEventListener.bind(
    controller.signal,
  );
  controller.signal.removeEventListener = (
    type: string,
    listener: any,
    options?: any,
  ) => {
    removeCalled = true;
    originalRemove(type, listener, options);
  };

  const policy = createPolicySnapshot({
    allow: [{ server: "server-a", tool: "tool-1" }],
  });
  const upstreams = createTestUpstageMap(new MockClient());

  const broker = new CapabilityBroker({
    executionId: "exec-signal",
    policy,
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
    signal: controller.signal,
  });

  broker.dispose();
  assert.equal(removeCalled, true);

  // Idempotent dispose test
  removeCalled = false;
  broker.dispose();
  assert.equal(removeCalled, false);
});

test("unsafe upstream output terminates the execution", async () => {
  const broker = new CapabilityBroker({
    executionId: "unsafe",
    policy: createPolicySnapshot({
      allow: [{ server: "server-a", tool: "tool-1" }],
    }),
    resolveTool: testResolver(new MockClient({ bad: () => 1 })),
  });
  await assert.rejects(
    broker.invokeTool(
      JSON.stringify({
        executionId: "unsafe",
        server: "server-a",
        tool: "tool-1",
      }),
    ),
  );
  assert.equal(broker.getState().terminal, true);
});

test("unexpected internal errors terminate the execution", async () => {
  const policy = () => {
    throw new Error("internal failure");
  };
  const broker = new CapabilityBroker({
    executionId: "internal",
    policy,
    resolveTool: testResolver(new MockClient()),
  });
  await assert.rejects(
    broker.invokeTool(
      JSON.stringify({
        executionId: "internal",
        server: "server-a",
        tool: "tool-1",
      }),
    ),
  );
  assert.equal(broker.getState().terminal, true);
});

test("recoverable error bytes count against aggregate quota and trace excludes upstream content", async () => {
  const envelope = {
    isError: true,
    content: [{ type: "text", text: "secret-result" }],
    _meta: { token: "secret-token" },
  };
  const bytes = Buffer.byteLength(JSON.stringify(envelope));
  const broker = new CapabilityBroker({
    executionId: "bounded-errors",
    policy: createPolicySnapshot({
      allow: [{ server: "server-a", tool: "tool-1" }],
    }),
    resolveTool: testResolver(new MockClient(envelope)),
    quotas: { maxAggregateBytes: bytes },
  });
  const request = JSON.stringify({
    executionId: "bounded-errors",
    server: "server-a",
    tool: "tool-1",
  });
  await assert.rejects(
    broker.invokeTool(request),
    (e: unknown) =>
      e !== null &&
      typeof e === "object" &&
      JSON.stringify((e as any).details).includes("secret-result"),
  );
  assert.equal(broker.getState().aggregateBytes, bytes);
  await assert.rejects(
    broker.invokeTool(request),
    (e: unknown) =>
      e !== null &&
      typeof e === "object" &&
      (e as any).code === "QUOTA_EXCEEDED",
  );
  assert.equal(broker.getState().terminal, true);
  const trace = JSON.stringify(broker.finalizeTrace());
  assert.equal(trace.includes("secret-result"), false);
  assert.equal(trace.includes("secret-token"), false);
});

test("broker dispatches the exact catalog-resolved and policy-checked tool name", async () => {
  const forwarded: string[] = [];
  const client = {
    callTool: async (request: { name: string }) => {
      forwarded.push(request.name);
      return { content: [{ type: "text", text: "ok" }] };
    },
  } as unknown as Client;
  const upstreams = createTestUpstageMap(client);
  upstreams.get("server-a")!.original.name = "other-tool";
  const broker = new CapabilityBroker({
    executionId: "forward-tool-name",
    policy: createPolicySnapshot({
      allow: [{ server: "server-a", tool: "other-tool" }],
    }),
    resolveTool: (server, tool) => {
      const entry = upstreams.get(server);
      return entry?.original.name === tool ? entry : undefined;
    },
  });
  const res = await broker.invokeTrusted({
    executionId: "forward-tool-name",
    server: "server-a",
    tool: "other-tool",
    arguments: { q: 1 },
  });
  assert.equal(res.success, true);
  assert.deepEqual(forwarded, ["other-tool"]);
});

test("broker policy denial carries exact identity and config suggestion without granting access", async () => {
  const broker = new CapabilityBroker({
    executionId: "denial-suggestion",
    policy: createPolicySnapshot({ allow: [] }),
    resolveTool: () => undefined,
  });
  const err = await broker
    .invokeTrusted({
      executionId: "denial-suggestion",
      server: "alpha",
      tool: "secret_tool",
      arguments: {},
    })
    .then(
      () => null,
      (e: unknown) => e,
    );
  assert.ok(err instanceof ExecutionError);
  assert.equal(err.code, "POLICY_DENIED");
  const details = err.details as {
    server: string;
    tool: string;
    configSuggestions: { policy: { allow: Array<{ server: string; tool: string }> } };
  };
  assert.equal(details.server, "alpha");
  assert.equal(details.tool, "secret_tool");
  assert.deepEqual(details.configSuggestions.policy.allow, [
    { server: "alpha", tool: "secret_tool" },
  ]);
  assert.equal(
    broker.getState().error?.details,
    err.details,
  );
});
