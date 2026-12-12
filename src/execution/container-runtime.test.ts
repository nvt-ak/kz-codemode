import { test } from "node:test";
import assert from "node:assert/strict";
import { ContainerRuntime } from "./container-runtime.js";

test("ContainerRuntime tracks active execution handles and closeAll closes and awaits them", async () => {
  const runtime = new ContainerRuntime();
  let closed = 0;
  const unregister = runtime.register({
    close: async () => {
      closed++;
    },
  });

  await runtime.closeAll();
  assert.equal(closed, 1);

  // Unregister should be idempotent and safe
  unregister();
});

test("closeAll retries failed handles without repeating successful closes", async () => {
  const runtime = new ContainerRuntime();
  let failedCalls = 0;
  let successfulCalls = 0;
  runtime.register({ close: () => {
    failedCalls++;
    if (failedCalls === 1) throw new Error("temporary failure");
  } });
  runtime.register({ close: () => { successfulCalls++; } });

  await assert.rejects(runtime.closeAll(), AggregateError);
  await runtime.closeAll();
  assert.equal(failedCalls, 2);
  assert.equal(successfulCalls, 1);
});

test("concurrent closeAll calls share an in-flight close", async () => {
  const runtime = new ContainerRuntime();
  let calls = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  runtime.register({ close: async () => { calls++; await pending; } });
  const first = runtime.closeAll();
  const second = runtime.closeAll();
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  await runtime.closeAll();
  assert.equal(calls, 1);
});

test("ContainerRuntime closeAll handles failures via AggregateError", async () => {
  const runtime = new ContainerRuntime();
  runtime.register({
    close: async () => {
      throw new Error("fail 1");
    },
  });
  runtime.register({
    close: async () => {
      throw new Error("fail 2");
    },
  });

  await assert.rejects(
    async () => {
      await runtime.closeAll();
    },
    (err: any) => err instanceof AggregateError && err.errors.length === 2,
  );
});
