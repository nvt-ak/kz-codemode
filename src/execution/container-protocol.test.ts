import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseContainerProtocolLine } from "./container-protocol.js";
import { ExecutionError } from "./types.js";

const parse = (value: unknown) => parseContainerProtocolLine(JSON.stringify(value));

test("parses calls and terminal successes", () => {
  for (const frame of [
    { type: "call", callId: "1", server: "", tool: "" },
    { type: "call", callId: "2", server: "s", tool: "t", arguments: { x: [1] } },
    { success: true },
    { success: true, result: null },
  ]) assert.deepEqual(parse(frame), frame);
});

test("accepts all error codes and preserves optional fields", () => {
  for (const code of ["TRANSPORT_ERROR", "POLICY_DENIED", "TIMEOUT", "CANCELLED", "TOOL_ERROR", "QUOTA_EXCEEDED", "OUTPUT_LIMIT", "UNKNOWN"]) {
    const frame = { success: false, error: { code, message: "", callId: "", details: { x: 1 }, stack: "stack" } };
    assert.deepEqual(parse(frame), frame);
  }
  assert.deepEqual(parse({ success: false, error: { code: "MALFORMED_IPC", message: "bad" } }),
    { success: false, error: { code: "TRANSPORT_ERROR", message: "bad" } });
});

test("rejects malformed and unknown frames as transport errors", () => {
  const invalid: unknown[] = [null, [], 1, "text", {}, { type: "unknown" },
    { type: "call", callId: "", server: "s", tool: "t" },
    { type: "call", callId: 1, server: "s", tool: "t" },
    { type: "call", callId: "x", server: null, tool: "t" },
    { type: "call", callId: "x", server: "s", tool: 1 },
    ...[null, [], "x", 1, true].map((arguments_) => ({ type: "call", callId: "x", server: "s", tool: "t", arguments: arguments_ })),
    { success: 1 }, { success: "true" }, { success: null },
    { success: false }, { success: false, error: null }, { success: false, error: [] },
    { success: false, error: { code: "OTHER", message: "x" } },
    { success: false, error: { code: "UNKNOWN", message: 2 } },
    { success: false, error: { code: "UNKNOWN", message: "x", callId: null } },
    { success: false, error: { code: "UNKNOWN", message: "x", stack: 2 } },
  ];
  for (const line of ["{", "", ...invalid.map((value) => JSON.stringify(value))]) {
    assert.throws(() => parseContainerProtocolLine(line), (error: unknown) =>
      error instanceof ExecutionError && error.code === "TRANSPORT_ERROR", line);
  }
});
