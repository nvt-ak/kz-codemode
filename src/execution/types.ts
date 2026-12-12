export type ExecutionId = string;
export type CallId = string;

export type ExecutionStatus =
  | "succeeded"
  | "failed"
  | "blocked"
  | "timed_out"
  | "cancelled";

export type ErrorCode =
  | "TRANSPORT_ERROR"
  | "POLICY_DENIED"
  | "TIMEOUT"
  | "CANCELLED"
  | "TOOL_ERROR"
  | "QUOTA_EXCEEDED"
  | "OUTPUT_LIMIT"
  | "UNKNOWN";

export type SerializedError = Readonly<{
  code: ErrorCode;
  message: string;
  callId?: CallId;
  details?: unknown;
  stack?: string;
}>;

export class ExecutionError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly callId?: CallId,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ExecutionError";
    (this as any)[Symbol.for("kz.ExecutionError")] = true;
  }

  toJSON(): SerializedError {
    return {
      code: this.code,
      message: this.message,
      ...(this.callId ? { callId: this.callId } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
      ...(this.stack ? { stack: this.stack } : {}),
    };
  }
}

// Only this trusted upstream result type can be recovered by sandbox code.
export class McpToolResultError extends ExecutionError {
  constructor(
    details: unknown,
    public readonly outputBytes: number,
  ) {
    super(
      "TOOL_ERROR",
      "Upstream tool reported isError: true",
      undefined,
      details,
    );
    this.name = "McpToolResultError";
  }
}

export type Quotas = Readonly<{
  maxCalls?: number;
  maxConcurrency?: number;
  maxPerResultBytes?: number;
  maxAggregateBytes?: number;
  maxOutputBytes?: number;
  maxTraceBytes?: number;
}>;

export type TruncationMarker = Readonly<{
  truncated: boolean;
  warning?: string;
  originalSize?: number;
  retainedSize?: number;
}>;

export type ExecutionInput = Readonly<{
  code: string;
  arguments?: Record<string, unknown>;
  quotas?: Quotas;
}>;

export type ExecutionOutput = Readonly<{
  status: ExecutionStatus;
  result?: unknown;
  error?: SerializedError;
  truncations: readonly TruncationMarker[];
  totalBytes: number;
  warnings?: readonly SerializedError[];
}>;

export type ExecutionState = Readonly<{
  id: ExecutionId;
  status: ExecutionStatus;
  callsCount: number;
  activeConcurrency: number;
  aggregateBytes: number;
  error?: SerializedError;
  terminal: boolean;
  truncations: readonly TruncationMarker[];
}>;
