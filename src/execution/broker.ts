import { z } from "zod";
import {
  ExecutionError,
  McpToolResultError,
  type Quotas,
  type TruncationMarker,
  type SerializedError,
  type ExecutionId,
  type CallId,
  type ExecutionStatus,
} from "./types.js";
import { ExecutionStateManager } from "./state.js";
import { ExecutionTraceBuilder } from "./trace.js";
import { dispatchUpstream, type UpstreamEntry } from "../upstream.js";
import type { PolicySnapshot } from "../policy.js";

export const BrokerRequestSchema = z.object({
  executionId: z.string().min(1),
  server: z.string().min(1),
  tool: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export type BrokerRequest = z.infer<typeof BrokerRequestSchema>;

export type BrokerOptions = {
  executionId: ExecutionId;
  policy: PolicySnapshot | (() => PolicySnapshot);
  resolveTool: (server: string, tool: string) => UpstreamEntry | undefined;
  quotas?: Quotas;
  maxPayloadBytes?: number;
  maxQueueSize?: number;
  signal?: AbortSignal;
  traceBuilder?: ExecutionTraceBuilder;
  stateManager?: ExecutionStateManager;
};

export type BrokerCallResult = {
  callId: CallId;
  success: boolean;
  result?: unknown;
  error?: SerializedError;
  outputBytes: number;
  truncation?: TruncationMarker;
};

type QueuedItem = {
  req: BrokerRequest;
  resolve: (res: BrokerCallResult) => void;
  reject: (err: unknown) => void;
};

export function validateSafeData(
  value: unknown,
  visited = new Set<object>(),
  depth = 0,
): void {
  if (depth > 32) {
    throw new ExecutionError(
      "TOOL_ERROR",
      "Payload exceeds maximum nesting depth of 32",
    );
  }
  if (value === null || value === undefined) return;
  const t = typeof value;
  if (t === "function" || t === "symbol" || t === "bigint") {
    throw new ExecutionError("TOOL_ERROR", `Forbidden type ${t} in payload`);
  }
  if (t !== "object") return;

  const obj = value as object;
  if (visited.has(obj)) {
    throw new ExecutionError(
      "TOOL_ERROR",
      "Cyclic reference detected in payload",
    );
  }
  visited.add(obj);

  if (Array.isArray(obj)) {
    for (const item of obj) {
      validateSafeData(item, visited, depth + 1);
    }
  } else {
    const proto = Object.getPrototypeOf(obj);
    if (
      proto !== null &&
      proto !== Object.prototype &&
      proto !== Array.prototype
    ) {
      throw new ExecutionError(
        "TOOL_ERROR",
        "Only plain data objects are allowed in payload",
      );
    }

    const keys = Object.getOwnPropertyNames(obj);
    for (const key of keys) {
      if (
        key === "__proto__" ||
        key === "constructor" ||
        key === "prototype" ||
        key === "toJSON"
      ) {
        throw new ExecutionError(
          "TOOL_ERROR",
          `Forbidden property key ${key} in payload`,
        );
      }
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (desc) {
        if (desc.get || desc.set) {
          throw new ExecutionError(
            "TOOL_ERROR",
            "Accessors (getters/setters) are not allowed in payload",
          );
        }
        if (typeof desc.value === "function") {
          throw new ExecutionError(
            "TOOL_ERROR",
            "Functions are not allowed in payload",
          );
        }
        validateSafeData(desc.value, visited, depth + 1);
      } else {
        const val = (obj as Record<string, unknown>)[key];
        validateSafeData(val, visited, depth + 1);
      }
    }
  }
}

export class CapabilityBroker {
  private stateManager: ExecutionStateManager;
  private traceBuilder: ExecutionTraceBuilder;
  private resolveTool: BrokerOptions["resolveTool"];
  private policySource: PolicySnapshot | (() => PolicySnapshot);
  private maxPayloadBytes: number;
  private maxQueueSize: number;
  private queue: QueuedItem[] = [];
  private abortController = new AbortController();
  private abortListener?: () => void;
  private signal?: AbortSignal;

  constructor(options: BrokerOptions) {
    this.stateManager =
      options.stateManager ??
      new ExecutionStateManager(options.executionId, options.quotas);
    this.traceBuilder =
      options.traceBuilder ??
      new ExecutionTraceBuilder(
        options.executionId,
        Date.now(),
        options.quotas,
      );
    this.resolveTool = options.resolveTool;
    this.policySource = options.policy;
    this.maxPayloadBytes = options.maxPayloadBytes ?? 1_048_576; // 1MB default payload limit
    this.maxQueueSize = options.maxQueueSize ?? 100;
    this.signal = options.signal;

    if (this.signal) {
      if (this.signal.aborted) {
        this.cancel("Execution cancelled via signal");
      } else {
        this.abortListener = () => {
          this.cancel("Execution cancelled via signal");
        };
        this.signal.addEventListener("abort", this.abortListener, {
          once: true,
        });
      }
    }
  }

  dispose(): void {
    if (this.stateManager.getState().terminal) return;
    if (this.signal && this.abortListener) {
      this.signal.removeEventListener("abort", this.abortListener);
      this.abortListener = undefined;
    }
    this.cancel("Broker disposed");
  }

  private getCurrentPolicy(): PolicySnapshot {
    return typeof this.policySource === "function"
      ? this.policySource()
      : this.policySource;
  }

  getState() {
    return this.stateManager.getState();
  }

  finalizeTrace(status?: ExecutionStatus) {
    return this.traceBuilder.finalize(status);
  }

  cancel(reason = "Execution cancelled"): void {
    if (this.stateManager.getState().terminal) return;
    this.abortController.abort();
    this.stateManager.cancel(reason);
    for (const item of this.queue) {
      item.reject(new ExecutionError("CANCELLED", reason));
    }
    this.queue = [];
  }

  timeout(reason = "Execution timed out"): void {
    if (this.stateManager.getState().terminal) return;
    this.abortController.abort();
    this.stateManager.timeout(reason);
    for (const item of this.queue) {
      item.reject(new ExecutionError("TIMEOUT", reason));
    }
    this.queue = [];
  }

  failPendingCalls(error?: SerializedError): void {
    this.fatalPreAdmission(
      error
        ? new ExecutionError(error.code, error.message, error.callId, error.details)
        : new ExecutionError(
            "TOOL_ERROR",
            "Script completed with pending tool calls",
          ),
    );
  }

  private fatalPreAdmission(error: unknown): ExecutionError {
    const failure =
      error instanceof ExecutionError
        ? error
        : new ExecutionError(
            "TOOL_ERROR",
            error instanceof Error ? error.message : String(error),
          );
    this.stateManager.failExecution(failure.toJSON());
    this.abortController.abort();
    for (const item of this.queue.splice(0)) item.reject(failure);
    return failure;
  }

  async invokeTrusted(req: BrokerRequest): Promise<BrokerCallResult> {
    if (this.stateManager.getState().terminal) {
      const status = this.stateManager.getState().status;
      const code =
        status === "cancelled"
          ? "CANCELLED"
          : status === "timed_out"
            ? "TIMEOUT"
            : "QUOTA_EXCEEDED";
      throw new ExecutionError(code, `Broker is in terminal state: ${status}`);
    }

    let parsedReq: BrokerRequest;
    try {
      validateSafeData(req);
      parsedReq = BrokerRequestSchema.parse(req);
      if (parsedReq.executionId !== this.stateManager.getState().id) {
        throw new ExecutionError(
          "TOOL_ERROR",
          `ExecutionId mismatch: expected ${this.stateManager.getState().id}, got ${parsedReq.executionId}`,
        );
      }
    } catch (error) {
      throw this.fatalPreAdmission(error);
    }

    const maxConcurrency = this.stateManager.quotas.maxConcurrency;
    const activeConcurrency = this.stateManager.getState().activeConcurrency;

    if (maxConcurrency !== undefined && activeConcurrency >= maxConcurrency) {
      if (this.queue.length >= this.maxQueueSize) {
        throw this.fatalPreAdmission(
          new ExecutionError(
            "QUOTA_EXCEEDED",
            `Queue capacity exceeded: queue length ${this.queue.length} >= maxQueueSize ${this.maxQueueSize}`,
          ),
        );
      }
      return new Promise<BrokerCallResult>((resolve, reject) => {
        this.queue.push({
          req: parsedReq,
          resolve,
          reject,
        });
      });
    }

    return this.executeAdmittedCall(parsedReq);
  }

  async invokeTool(rawInput: string | Uint8Array): Promise<BrokerCallResult> {
    if (typeof rawInput !== "string" && !(rawInput instanceof Uint8Array)) {
      throw this.fatalPreAdmission(
        new ExecutionError(
          "TOOL_ERROR",
          "Broker public boundary accepts serialized JSON string or Uint8Array only",
        ),
      );
    }

    if (this.stateManager.getState().terminal) {
      const status = this.stateManager.getState().status;
      const code =
        status === "cancelled"
          ? "CANCELLED"
          : status === "timed_out"
            ? "TIMEOUT"
            : "QUOTA_EXCEEDED";
      throw new ExecutionError(code, `Broker is in terminal state: ${status}`);
    }

    const rawBytes =
      typeof rawInput === "string"
        ? Buffer.byteLength(rawInput, "utf8")
        : rawInput.byteLength;

    if (rawBytes > this.maxPayloadBytes) {
      throw this.fatalPreAdmission(
        new ExecutionError(
          "QUOTA_EXCEEDED",
          `Payload size ${rawBytes} bytes exceeds maxPayloadBytes limit of ${this.maxPayloadBytes} bytes`,
        ),
      );
    }

    const jsonString =
      typeof rawInput === "string"
        ? rawInput
        : Buffer.from(rawInput).toString("utf8");

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonString);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw this.fatalPreAdmission(
        new ExecutionError(
          "TOOL_ERROR",
          `Invalid JSON payload: ${message}`,
          undefined,
          { details: message },
        ),
      );
    }

    try {
      validateSafeData(parsed);
      const parseResult = BrokerRequestSchema.safeParse(parsed);
      if (!parseResult.success) {
        throw new ExecutionError(
          "TOOL_ERROR",
          `Invalid broker request schema: ${parseResult.error.message}`,
        );
      }
      return this.invokeTrusted(parseResult.data);
    } catch (error) {
      throw this.fatalPreAdmission(error);
    }
  }

  private async executeAdmittedCall(
    parsedReq: BrokerRequest,
  ): Promise<BrokerCallResult> {
    let callId: CallId;
    try {
      const admission = this.stateManager.admitCall();
      callId = admission.callId;
    } catch (err: unknown) {
      this.processQueue();
      throw err;
    }

    const startTime = Date.now();
    let status: "success" | "error" | "blocked" | "timed_out" | "cancelled" =
      "success";
    let outputBytes = 0;
    let finalResult: unknown;
    let finalError: SerializedError = {
      code: "UNKNOWN",
      message: "Unknown error",
    };
    let truncation: TruncationMarker | undefined;
    let recorded = false;

    try {
      // 5. Current policy check immediately before dispatch
      const policy = this.getCurrentPolicy();
      const decision = policy.evaluate(parsedReq.server, parsedReq.tool);
      if (!decision.allowed) {
        status = "blocked";
        const err = new ExecutionError(
          "POLICY_DENIED",
          `Policy denied tool access for ${parsedReq.server}:${parsedReq.tool} (reason: ${decision.reason}, version: ${decision.version})`,
          callId,
          {
            server: parsedReq.server,
            tool: parsedReq.tool,
            version: decision.version,
            reason: decision.reason,
            configSuggestions: {
              policy: {
                allow: [{ server: parsedReq.server, tool: parsedReq.tool }],
              },
            },
          },
        );
        finalError = err.toJSON();
        this.stateManager.failCall(callId, finalError);
        this.traceBuilder.addRecord({
          callId,
          server: parsedReq.server,
          tool: parsedReq.tool,
          startTime,
          durationMs: Date.now() - startTime,
          status: "blocked",
          error: finalError,
          outputBytes: 0,
          rawEnvelopeSummary: {
            policyVersion: decision.version,
            reason: decision.reason,
          },
        });
        recorded = true;
        this.processQueue();
        throw err;
      }

      // Resolve the exact identity against the live catalog at dequeue/dispatch.
      const upstreamEntry = this.resolveTool(parsedReq.server, parsedReq.tool);
      if (!upstreamEntry) {
        status = "error";
        const err = new ExecutionError(
          "UNKNOWN",
          `Upstream tool not found: ${parsedReq.server}:${parsedReq.tool}`,
          callId,
        );
        finalError = err.toJSON();
        this.stateManager.failCall(callId, finalError);
        this.traceBuilder.addRecord({
          callId,
          server: parsedReq.server,
          tool: parsedReq.tool,
          startTime,
          durationMs: Date.now() - startTime,
          status: "error",
          error: finalError,
          outputBytes: 0,
          rawEnvelopeSummary: { policyVersion: policy.version },
        });
        recorded = true;
        this.processQueue();
        throw err;
      }

      // 6b. Check aggregate bytes quota before dispatch
      if (
        this.stateManager.quotas.maxAggregateBytes !== undefined &&
        this.stateManager.getState().aggregateBytes >=
          this.stateManager.quotas.maxAggregateBytes
      ) {
        status = "error";
        const err = new ExecutionError(
          "QUOTA_EXCEEDED",
          `Max aggregate bytes quota exceeded: ${this.stateManager.getState().aggregateBytes} >= ${this.stateManager.quotas.maxAggregateBytes}`,
          callId,
          {
            code: "QUOTA_EXCEEDED",
            aggregateBytes: this.stateManager.getState().aggregateBytes,
            maxAggregateBytes: this.stateManager.quotas.maxAggregateBytes,
          },
        );
        finalError = err.toJSON();
        this.stateManager.failCall(callId, finalError);
        this.traceBuilder.addRecord({
          callId,
          server: parsedReq.server,
          tool: parsedReq.tool,
          startTime,
          durationMs: Date.now() - startTime,
          status: "error",
          error: finalError,
          outputBytes: 0,
          rawEnvelopeSummary: { policyVersion: policy.version },
        });
        recorded = true;
        this.processQueue();
        throw err;
      }

      // 7. Dispatch upstream
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        const signal = this.abortController.signal;
        onAbort = () =>
          reject(
            new ExecutionError("CANCELLED", "Broker execution stopped", callId),
          );
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      let upstreamResult: Awaited<ReturnType<typeof dispatchUpstream>>;
      try {
        upstreamResult = await Promise.race([
          dispatchUpstream({
            entry: upstreamEntry,
            toolName: parsedReq.tool,
            args: parsedReq.arguments,
            signal: this.abortController.signal,
            quotas: this.stateManager.quotas,
            isExecutionMode: true,
          }),
          aborted,
        ]);
      } finally {
        if (onAbort)
          this.abortController.signal.removeEventListener("abort", onAbort);
      }

      // 7b. Security re-check: late success after cancel/timeout must never return success
      const currentState = this.stateManager.getState();
      if (currentState.terminal) {
        const termStatus = currentState.status;
        const errCode =
          termStatus === "cancelled"
            ? "CANCELLED"
            : termStatus === "timed_out"
              ? "TIMEOUT"
              : "QUOTA_EXCEEDED";
        const lateErr = new ExecutionError(
          errCode,
          `Execution reached terminal state ${termStatus} while upstream was executing`,
          callId,
        );
        finalError = lateErr.toJSON();
        this.stateManager.failCall(callId, finalError);
        this.traceBuilder.addRecord({
          callId,
          server: parsedReq.server,
          tool: parsedReq.tool,
          startTime,
          durationMs: Date.now() - startTime,
          status: termStatus === "cancelled" ? "cancelled" : "timed_out",
          error: finalError,
          outputBytes: upstreamResult.outputBytes,
          rawEnvelopeSummary: {
            policyVersion: policy.version,
            lateAbort: true,
          },
        });
        this.processQueue();
        throw lateErr;
      }

      outputBytes = upstreamResult.outputBytes;
      finalResult = upstreamResult.result;
      truncation = upstreamResult.truncation;

      try {
        this.traceBuilder.addRecord({
          callId,
          server: parsedReq.server,
          tool: parsedReq.tool,
          startTime,
          durationMs: Date.now() - startTime,
          status: "success",
          outputBytes,
          ...(truncation ? { truncation } : {}),
          rawEnvelopeSummary: {
            policyVersion: policy.version,
            hasResult: true,
          },
        });
      } catch (traceError) {
        const isTraceErr =
          traceError instanceof ExecutionError ||
          (traceError !== null &&
            typeof traceError === "object" &&
            "code" in traceError);
        const traceFailure = isTraceErr
          ? (traceError as ExecutionError)
          : new ExecutionError("UNKNOWN", "Trace recording failed", callId);
        const traceJson =
          isTraceErr && typeof (traceError as any).toJSON === "function"
            ? (traceError as any).toJSON()
            : traceFailure.toJSON();
        if (!this.stateManager.getState().terminal)
          this.stateManager.failCall(callId, traceJson);
        throw traceFailure;
      }

      // 8. Complete call in state manager
      this.stateManager.completeCall(callId, outputBytes, truncation);

      this.processQueue();

      return {
        callId,
        success: true,
        result: finalResult,
        outputBytes,
        ...(truncation ? { truncation } : {}),
      };
    } catch (err: unknown) {
      const isExecErr =
        err instanceof ExecutionError ||
        (err !== null &&
          typeof err === "object" &&
          ("code" in err || typeof (err as any)?.toJSON === "function"));
      if (status === "success") {
        status =
          isExecErr && (err as any).code === "TIMEOUT"
            ? "timed_out"
            : isExecErr && (err as any).code === "CANCELLED"
              ? "cancelled"
              : "error";
      }
      finalError = isExecErr
        ? typeof (err as any).toJSON === "function"
          ? (err as any).toJSON()
          : {
              code: (err as any).code,
              message: String((err as any).message),
              callId,
            }
        : {
            code: "UNKNOWN",
            message: err instanceof Error ? err.message : String(err),
            callId,
            stack: err instanceof Error ? err.stack : undefined,
          };

      let thrown: unknown = err;
      if ((err as any)?.name === "McpToolResultError")
        outputBytes = (err as any).outputBytes;
      try {
        if (
          !this.stateManager.isCallCompleted(callId) &&
          this.stateManager.isCallActive(callId)
        ) {
          if (
            !this.stateManager.getState().terminal &&
            (err as any)?.name === "McpToolResultError"
          ) {
            this.stateManager.completeCall(callId, outputBytes);
          } else {
            this.stateManager.failCall(callId, finalError);
          }
        }
      } catch (accountingError) {
        const isAccErr =
          accountingError instanceof ExecutionError ||
          (accountingError !== null &&
            typeof accountingError === "object" &&
            "code" in accountingError);
        finalError = isAccErr
          ? typeof (accountingError as any).toJSON === "function"
            ? (accountingError as any).toJSON()
            : {
                code: (accountingError as any).code,
                message: String((accountingError as any).message),
                callId,
              }
          : { code: "UNKNOWN", message: "Call accounting failed", callId };
      }

      try {
        if (!recorded)
          this.traceBuilder.addRecord({
            callId,
            server: parsedReq.server,
            tool: parsedReq.tool,
            startTime,
            durationMs: Date.now() - startTime,
            status:
              status === "blocked"
                ? "blocked"
                : status === "timed_out"
                  ? "timed_out"
                  : status === "cancelled"
                    ? "cancelled"
                    : "error",
            error: {
              code: finalError.code,
              message: finalError.message,
              callId,
            },
            outputBytes,
          });
      } catch (traceError) {
        const isTraceErr =
          traceError instanceof ExecutionError ||
          (traceError !== null &&
            typeof traceError === "object" &&
            "code" in traceError);
        const traceFailure = isTraceErr
          ? (traceError as ExecutionError)
          : new ExecutionError("UNKNOWN", "Trace recording failed", callId);
        const traceJson =
          isTraceErr && typeof (traceError as any).toJSON === "function"
            ? (traceError as any).toJSON()
            : traceFailure.toJSON();
        if (!this.stateManager.getState().terminal)
          this.stateManager.failCall(callId, traceJson);
        thrown = traceFailure;
      }

      this.processQueue();
      throw thrown;
    }
  }

  private processQueue() {
    const maxConcurrency = this.stateManager.quotas.maxConcurrency;
    while (this.queue.length > 0) {
      const activeConcurrency = this.stateManager.getState().activeConcurrency;
      if (maxConcurrency !== undefined && activeConcurrency >= maxConcurrency) {
        break;
      }
      const nextItem = this.queue.shift();
      if (nextItem) {
        this.executeAdmittedCall(nextItem.req)
          .then((res) => nextItem.resolve(res))
          .catch((err) => nextItem.reject(err));
      } else {
        break;
      }
    }
  }
}
