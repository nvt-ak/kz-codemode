import { CapabilityBroker } from "./broker.js";
import { ExecutionStateManager } from "./state.js";
import { ExecutionTraceBuilder } from "./trace.js";
import { runInContainer } from "./container.js";
import type { ContainerRuntime } from "./container-runtime.js";
import { ExecutionError } from "./types.js";
import type { ExecutionId, ExecutionOutput, Quotas } from "./types.js";
import type { PolicySnapshot } from "../policy.js";
import type { UpstreamEntry } from "../upstream.js";

export type CodeExecutionOptions = Readonly<{
  executionId: ExecutionId;
  script: string;
  arguments?: Record<string, unknown>;
  policy: PolicySnapshot | (() => PolicySnapshot);
  resolveTool: (server: string, tool: string) => UpstreamEntry | undefined;
  quotas?: Quotas;
  timeoutMs?: number;
  memoryLimitBytes?: number;
  maxQueueSize?: number;
  image: string;
  expectedImageId?: string;
  maxPendingCalls?: number;
  runtime?: ContainerRuntime;
  signal?: AbortSignal;
}>;

export type ExecutionDependencies = Readonly<{
  runInContainer?: typeof runInContainer;
}>;

/** @internal */
export async function executeCodeWithDependencies(
  options: CodeExecutionOptions,
  deps: ExecutionDependencies = {},
): Promise<{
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
    resolveTool: options.resolveTool,
    quotas,
    traceBuilder,
    stateManager,
    maxQueueSize: options.maxQueueSize,
    signal: options.signal,
  });

  const pending = new Set<Promise<unknown>>();
  const runFn = deps.runInContainer || runInContainer;
  let output: ExecutionOutput;
  try {
    output = await runFn({
      executionId: options.executionId,
      script: options.script,
      ...(options.arguments !== undefined
        ? { arguments: options.arguments }
        : {}),
      image: options.image,
      expectedImageId: options.expectedImageId,
      maxPendingCalls: options.maxPendingCalls,
      runtime: options.runtime,
      timeoutMs: options.timeoutMs,
      memoryLimitBytes: options.memoryLimitBytes,
      signal: options.signal,
      onCall: async (req) => {
        const call = broker.invokeTrusted(req);
        pending.add(call);
        try {
          const res = await call;
          return {
            callId: res.callId,
            success: res.success,
            ...(res.result !== undefined ? { result: res.result } : {}),
            ...(res.error ? { error: res.error } : {}),
            outputBytes: res.outputBytes,
            ...(res.truncation ? { truncation: res.truncation } : {}),
          };
        } finally {
          pending.delete(call);
        }
      },
    });
  } catch (err: unknown) {
    output = {
      status: "failed",
      truncations: [],
      totalBytes: 0,
      error: {
        code: "TRANSPORT_ERROR",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }

  const brokerStateBefore = broker.getState();

  if (output.status === "cancelled") {
    broker.cancel(output.error?.message);
  } else if (output.status === "timed_out") {
    broker.timeout(output.error?.message);
  } else if (brokerStateBefore.status !== "blocked") {
    if (pending.size > 0) {
      broker.failPendingCalls(output.error);
    } else if (output.error) {
      stateManager.failExecution(output.error);
    }
  }

  if (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }

  const brokerState = broker.getState();
  if (brokerState.terminal) {
    output = {
      ...output,
      status: brokerState.status,
      ...(brokerState.error ? { error: brokerState.error } : {}),
      result: undefined,
    };
  }

  if (output.status === "cancelled") {
    stateManager.cancel(output.error?.message);
  } else if (output.status === "timed_out") {
    stateManager.timeout(output.error?.message);
  } else if (
    output.status === "failed" &&
    !stateManager.getState().terminal &&
    output.error
  ) {
    stateManager.failExecution(output.error);
  }

  if (output.status === "succeeded" && output.result !== undefined) {
    try {
      stateManager.validateOutputBytes(output.result);
    } catch (err: unknown) {
      const serializedErr =
        err instanceof ExecutionError
          ? err.toJSON()
          : {
              code: "QUOTA_EXCEEDED" as const,
              message: err instanceof Error ? err.message : String(err),
            };
      output = {
        ...output,
        status: "failed",
        error: serializedErr,
        result: undefined,
      };
      stateManager.failExecution(serializedErr);
    }
  }

  traceBuilder.setStatus(output.status);
  const trace = traceBuilder.finalize();
  const warnings = trace.records
    .filter((r) => r.status === "error" && r.error)
    .map((r) => r.error!);

  if (warnings.length > 0) {
    output = { ...output, warnings };
  }
  const state = stateManager.getState();

  return { output, trace, state };
}

export async function executeCode(options: CodeExecutionOptions): Promise<{
  output: ExecutionOutput;
  trace: ReturnType<ExecutionTraceBuilder["finalize"]>;
  state: ReturnType<ExecutionStateManager["getState"]>;
}> {
  return executeCodeWithDependencies(options, {});
}
