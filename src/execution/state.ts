import {
  ExecutionError,
  type ExecutionId,
  type ExecutionStatus,
  type Quotas,
  type TruncationMarker,
  type CallId,
  type SerializedError,
} from "./types.js";

export class ExecutionStateManager {
  private status: ExecutionStatus = "succeeded";
  private callsCount = 0;
  private activeConcurrency = 0;
  private aggregateBytes = 0;
  private terminal = false;
  private truncations: TruncationMarker[] = [];
  private error?: SerializedError;
  private nextCallId = 1;
  private activeCalls = new Set<CallId>();
  private completedCalls = new Set<CallId>();

  constructor(
    public readonly id: ExecutionId,
    private readonly quotasSpec: Quotas = {},
  ) {}

  get quotas(): Quotas {
    return this.quotasSpec;
  }

  isCallActive(callId: CallId): boolean {
    return this.activeCalls.has(callId);
  }

  isCallCompleted(callId: CallId): boolean {
    return this.completedCalls.has(callId);
  }

  getState() {
    return {
      id: this.id,
      status: this.status,
      callsCount: this.callsCount,
      activeConcurrency: this.activeConcurrency,
      aggregateBytes: this.aggregateBytes,
      terminal: this.terminal,
      truncations: [...this.truncations],
      ...(this.error ? { error: this.error } : {}),
    };
  }

  admitCall(): { callId: CallId } {
    if (this.terminal) {
      const code =
        this.status === "cancelled"
          ? "CANCELLED"
          : this.status === "timed_out"
            ? "TIMEOUT"
            : "QUOTA_EXCEEDED";
      throw new ExecutionError(
        code,
        `Admission closed due to execution status: ${this.status}`,
      );
    }

    if (
      this.quotasSpec.maxCalls !== undefined &&
      this.callsCount >= this.quotasSpec.maxCalls
    ) {
      throw new ExecutionError(
        "QUOTA_EXCEEDED",
        `Max calls quota exceeded: ${this.callsCount} >= ${this.quotasSpec.maxCalls}`,
      );
    }

    if (
      this.quotasSpec.maxConcurrency !== undefined &&
      this.activeConcurrency >= this.quotasSpec.maxConcurrency
    ) {
      throw new ExecutionError(
        "QUOTA_EXCEEDED",
        `Max concurrency quota exceeded: ${this.activeConcurrency} >= ${this.quotasSpec.maxConcurrency}`,
      );
    }

    this.callsCount++;
    this.activeConcurrency++;
    const callId = `call-${this.nextCallId++}`;
    this.activeCalls.add(callId);
    return { callId };
  }

  completeCall(
    callId: CallId,
    outputBytes: number,
    truncation?: TruncationMarker,
  ): void {
    if (this.completedCalls.has(callId)) {
      throw new ExecutionError(
        "QUOTA_EXCEEDED",
        `Duplicate completion for callId: ${callId}`,
        callId,
      );
    }
    if (!this.activeCalls.has(callId)) {
      throw new ExecutionError(
        "UNKNOWN",
        `Unknown or unadmitted callId: ${callId}`,
        callId,
      );
    }

    this.activeCalls.delete(callId);
    this.completedCalls.add(callId);

    if (this.terminal) {
      this.activeConcurrency = Math.max(0, this.activeConcurrency - 1);
      return;
    }

    this.activeConcurrency = Math.max(0, this.activeConcurrency - 1);
    const newAggregate = this.aggregateBytes + outputBytes;

    if (
      this.quotasSpec.maxAggregateBytes !== undefined &&
      newAggregate > this.quotasSpec.maxAggregateBytes
    ) {
      this.terminal = true;
      this.status = "failed";
      this.error = {
        code: "QUOTA_EXCEEDED",
        message: `Max aggregate bytes quota exceeded: ${newAggregate} > ${this.quotasSpec.maxAggregateBytes}`,
        callId,
      };
      throw new ExecutionError("QUOTA_EXCEEDED", this.error.message, callId);
    }

    this.aggregateBytes = newAggregate;
    if (truncation) {
      this.truncations.push(truncation);
    }
  }

  failCall(callId: CallId, error: SerializedError): void {
    if (this.completedCalls.has(callId)) {
      throw new ExecutionError(
        "QUOTA_EXCEEDED",
        `Duplicate failure for callId: ${callId}`,
        callId,
      );
    }
    if (!this.activeCalls.has(callId)) {
      throw new ExecutionError(
        "UNKNOWN",
        `Unknown or unadmitted callId: ${callId}`,
        callId,
      );
    }

    this.activeCalls.delete(callId);
    this.completedCalls.add(callId);

    if (this.terminal) {
      this.activeConcurrency = Math.max(0, this.activeConcurrency - 1);
      return;
    }
    this.activeConcurrency = Math.max(0, this.activeConcurrency - 1);
    this.terminal = true;
    this.status = error.code === "POLICY_DENIED" ? "blocked" : "failed";
    this.error = error;
  }

  failExecution(error: SerializedError): void {
    if (this.terminal) return;
    this.terminal = true;
    this.status = "failed";
    this.error = error;
  }

  cancel(reason = "Execution cancelled"): void {
    if (this.terminal) return;
    this.terminal = true;
    this.status = "cancelled";
    this.error = {
      code: "CANCELLED",
      message: reason,
    };
  }

  timeout(reason = "Execution timed out"): void {
    if (this.terminal) return;
    this.terminal = true;
    this.status = "timed_out";
    this.error = {
      code: "TIMEOUT",
      message: reason,
    };
  }

  validateOutputBytes(output: unknown): void {
    if (this.quotasSpec.maxOutputBytes === undefined) return;
    const serialized = JSON.stringify(output);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > this.quotasSpec.maxOutputBytes) {
      this.terminal = true;
      this.status = "failed";
      this.error = {
        code: "QUOTA_EXCEEDED",
        message: `Final output size ${bytes} bytes exceeds maxOutputBytes quota of ${this.quotasSpec.maxOutputBytes} bytes`,
      };
      throw new ExecutionError(
        "QUOTA_EXCEEDED",
        this.error.message,
        undefined,
        {
          code: "OUTPUT_LIMIT",
          originalSize: bytes,
          maxOutputBytes: this.quotasSpec.maxOutputBytes,
        },
      );
    }
  }
}
