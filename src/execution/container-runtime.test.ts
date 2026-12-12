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
