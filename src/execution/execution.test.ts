import { test } from "node:test";
import assert from "node:assert/strict";
import { ExecutionError } from "./types.js";
import { ExecutionTraceBuilder } from "./trace.js";
import { ExecutionStateManager } from "./state.js";

test("ExecutionError serializes correctly", () => {
  const err = new ExecutionError(
    "QUOTA_EXCEEDED",
    "Limit reached",
    "call-123",
    { limit: 100 },
  );
  const json = err.toJSON();
  assert.equal(json.code, "QUOTA_EXCEEDED");
  assert.equal(json.message, "Limit reached");
  assert.equal(json.callId, "call-123");
  assert.deepEqual(json.details, { limit: 100 });
});

test("ExecutionTraceBuilder records and finalizes trace", () => {
  const builder = new ExecutionTraceBuilder("exec-001", 1000);
  builder.addRecord({
    callId: "call-1",
    server: "s1",
    tool: "t1",
    startTime: 1000,
    durationMs: 50,
    status: "success",
    outputBytes: 150,
    truncation: {
      truncated: true,
      warning: "Truncated output",
      originalSize: 500,
      retainedSize: 150,
    },
    rawEnvelopeSummary: { ok: true },
  });

  builder.setStatus("succeeded");
  const trace = builder.finalize();

  assert.equal(trace.executionId, "exec-001");
  assert.equal(trace.status, "succeeded");
  assert.equal(trace.records.length, 1);
  assert.equal(trace.totalBytes, 150);
  assert.equal(trace.truncations.length, 1);
  assert.equal(trace.truncations[0].truncated, true);
  assert.equal(trace.truncations[0].warning, "Truncated output");
});

test("ExecutionStateManager enforces maxCalls quota", () => {
  const sm = new ExecutionStateManager("exec-1", { maxCalls: 2 });
  sm.admitCall();
  sm.admitCall();
  assert.throws(
    () => sm.admitCall(),
    (err: any) =>
      err instanceof ExecutionError && err.code === "QUOTA_EXCEEDED",
  );
});

test("ExecutionStateManager enforces maxConcurrency quota", () => {
  const sm = new ExecutionStateManager("exec-1", { maxConcurrency: 1 });
  const c1 = sm.admitCall();
  assert.throws(
    () => sm.admitCall(),
    (err: any) =>
      err instanceof ExecutionError && err.code === "QUOTA_EXCEEDED",
  );
  sm.completeCall(c1.callId, 10);
  const c2 = sm.admitCall();
  assert.ok(c2.callId);
});

test("ExecutionStateManager enforces maxAggregateBytes quota", () => {
  const sm = new ExecutionStateManager("exec-1", { maxAggregateBytes: 100 });
  const c1 = sm.admitCall();
  assert.throws(
    () => sm.completeCall(c1.callId, 150),
    (err: any) =>
      err instanceof ExecutionError && err.code === "QUOTA_EXCEEDED",
  );
});

test("ExecutionStateManager terminal-once and closing admission after cancel", () => {
  const sm = new ExecutionStateManager("exec-1");
  sm.cancel("User cancelled");
  assert.equal(sm.getState().terminal, true);
  assert.equal(sm.getState().status, "cancelled");
  assert.throws(
    () => sm.admitCall(),
    (err: any) => err instanceof ExecutionError && err.code === "CANCELLED",
  );
});

test("ExecutionStateManager rejects late completion after terminal state", () => {
  const sm = new ExecutionStateManager("exec-1");
  const c1 = sm.admitCall();
  sm.cancel("Cancelled");
  assert.doesNotThrow(() => sm.completeCall(c1.callId, 10));
  assert.equal(sm.getState().status, "cancelled");
});

test("ExecutionTraceBuilder rejects late mutation, repeated finalize, and seals returned trace", () => {
  const builder = new ExecutionTraceBuilder("exec-002", 1000);
  builder.addRecord({
    callId: "call-1",
    server: "s1",
    tool: "t1",
    startTime: 1000,
    status: "success",
    outputBytes: 50,
  });
  const trace1 = builder.finalize("succeeded");
  assert.equal(trace1.status, "succeeded");

  // Attempting to add record or change status after finalize should throw
  assert.throws(() => {
    builder.addRecord({
      callId: "call-2",
      server: "s1",
      tool: "t1",
      startTime: 1000,
      status: "success",
      outputBytes: 50,
    });
  });

  assert.throws(() => {
    builder.setStatus("failed");
  });

  assert.throws(() => {
    builder.finalize("failed");
  });

  // Returned trace arrays should be frozen/immutable
  assert.throws(() => {
    (trace1.records as Array<any>).push({} as any);
  });
});

test("ExecutionStateManager enforces maxOutputBytes with UTF-8 multibyte accuracy", () => {
  const sm = new ExecutionStateManager("exec-1", { maxOutputBytes: 10 });
  const multibyteData = { text: "こんにちは世界" };
  const utf8Len = Buffer.byteLength(JSON.stringify(multibyteData), "utf8");
  assert.ok(utf8Len > 10);
  assert.throws(
    () => sm.validateOutputBytes(multibyteData),
    (err: any) =>
      err instanceof ExecutionError && err.code === "QUOTA_EXCEEDED",
  );

  const sm2 = new ExecutionStateManager("exec-2", { maxOutputBytes: 50 });
  const smallData = { text: "hi" };
  assert.doesNotThrow(() => sm2.validateOutputBytes(smallData));
});

test("ExecutionTraceBuilder enforces maxTraceBytes with UTF-8 accuracy", () => {
  const builder = new ExecutionTraceBuilder("exec-trace-1", 1000, {
    maxTraceBytes: 30,
  });
  assert.throws(
    () => {
      builder.addRecord({
        callId: "call-1",
        server: "s1-very-long-server-name-that-exceeds-trace-limit",
        tool: "t1",
        startTime: 1000,
        status: "success",
        outputBytes: 50,
      });
    },
    (err: any) =>
      err instanceof ExecutionError && err.code === "QUOTA_EXCEEDED",
  );
});

test("ExecutionTraceBuilder deep freezes and protects against input/output mutation", () => {
  const builder = new ExecutionTraceBuilder("exec-freeze-1", 1000);
  const inputRecord: any = {
    callId: "call-1",
    server: "s1",
    tool: "t1",
    startTime: 1000,
    status: "success",
    outputBytes: 10,
    rawEnvelopeSummary: { nested: { value: 1 } },
  };
  builder.addRecord(inputRecord);
  inputRecord.rawEnvelopeSummary.nested.value = 999;

  const trace = builder.finalize();
  assert.equal((trace.records[0].rawEnvelopeSummary as any).nested.value, 1);

  assert.throws(() => {
    (trace.records[0] as any).status = "error";
  });
  assert.throws(() => {
    (trace.records[0].rawEnvelopeSummary as any).nested.value = 999;
  });
});

test("ExecutionStateManager tracks callIds, rejects duplicate completion, and unknown completion", () => {
  const sm = new ExecutionStateManager("exec-call-1");
  const { callId } = sm.admitCall();

  assert.doesNotThrow(() => sm.completeCall(callId, 20));
  assert.throws(
    () => sm.completeCall(callId, 10),
    (err: any) => err instanceof ExecutionError,
  );
  assert.throws(
    () => sm.completeCall("call-unknown", 10),
    (err: any) => err instanceof ExecutionError,
  );
});

test("ExecutionStateManager handles interleaved calls and duplicate failure rejection", () => {
  const sm = new ExecutionStateManager("exec-interleaved");
  const c1 = sm.admitCall();
  const c2 = sm.admitCall();

  assert.doesNotThrow(() => sm.completeCall(c2.callId, 15));
  assert.doesNotThrow(() =>
    sm.failCall(c1.callId, { code: "TOOL_ERROR", message: "failed" }),
  );

  assert.throws(
    () => sm.failCall(c1.callId, { code: "TOOL_ERROR", message: "fail again" }),
    (err: any) => err instanceof ExecutionError,
  );
  assert.throws(
    () => sm.completeCall(c2.callId, 10),
    (err: any) => err instanceof ExecutionError,
  );
});
