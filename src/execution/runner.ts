import { CapabilityBroker } from "./broker.js";
import { ExecutionStateManager } from "./state.js";
import { ExecutionTraceBuilder } from "./trace.js";
import { runInContainer } from "./container.js";
import { ExecutionError } from "./types.js";
import type { ExecutionId, ExecutionOutput, Quotas } from "./types.js";
import type { PolicySnapshot } from "../policy.js";
import type { UpstreamEntry } from "../upstream.js";

export type CodeExecutionOptions = Readonly<{
  executionId: ExecutionId;
  script: string;
  policy: PolicySnapshot | (() => PolicySnapshot);
  upstreams: Map<string, UpstreamEntry>;
  quotas?: Quotas;
  timeoutMs?: number;
  memoryLimitBytes?: number;
  signal?: AbortSignal;
}>;

export async function executeCode(options: CodeExecutionOptions): Promise<{
  output: ExecutionOutput;
  trace: ReturnType<ExecutionTraceBuilder["finalize"]>;
  state: ReturnType<ExecutionStateManager["getState"]>;
}> {
  const quotas = options.quotas || {};
  const stateManager = new ExecutionStateManager(options.executionId, quotas);
  const traceBuilder = new ExecutionTraceBuilder(
    options.executionId,
    Date.now(),
    quotas,
  );

  const broker = new CapabilityBroker({
    executionId: options.executionId,
    policy: options.policy,
    upstreams: options.upstreams,
    quotas,
    traceBuilder,
    signal: options.signal,
  });

  let output = await runInContainer({
    executionId: options.executionId,
    script: options.script,
    timeoutMs: options.timeoutMs,
    memoryLimitBytes: options.memoryLimitBytes,
    signal: options.signal,
    onCall: async (req) => {
      const res = await broker.invokeTrusted(req);
      return {
        callId: res.callId,
        success: res.success,
        ...(res.result !== undefined ? { result: res.result } : {}),
        ...(res.error ? { error: res.error } : {}),
        outputBytes: res.outputBytes,
        ...(res.truncation ? { truncation: res.truncation } : {}),
      };
    },
  });

  const brokerState = broker.getState();
  if (brokerState.terminal) {
    output = { ...output, status: brokerState.status, ...(brokerState.error ? { error: brokerState.error } : {}), result: undefined };
  } else if (output.error) {
    try {
      stateManager.failCall("call-1", output.error);
    } catch {}
  }

  if (output.status === "cancelled") {
    stateManager.cancel(output.error?.message);
  } else if (output.status === "timed_out") {
    stateManager.timeout(output.error?.message);
  } else if (output.status === "succeeded" && output.result !== undefined) {
    try {
      stateManager.validateOutputBytes(output.result);
    } catch (err: unknown) {
      if (err instanceof ExecutionError) {
        output = {
          ...output,
          status: "failed",
          error: err.toJSON(),
          result: undefined,
        };
        stateManager.failCall("call-1", err.toJSON());
      } else {
        throw err;
      }
    }
  }

  traceBuilder.setStatus(output.status);
  const trace = traceBuilder.finalize();
  const warnings = trace.records
    .filter(r => r.status === 'error' && r.error)
    .map(r => r.error!);

  if (warnings.length > 0) {
    (output as any).warnings = warnings;
  }
  const state = stateManager.getState();

  return { output, trace, state };
}
