import { ExecutionError } from "./types.js";
import type {
  CallId,
  ExecutionId,
  ExecutionStatus,
  Quotas,
  SerializedError,
  TruncationMarker,
} from "./types.js";

export type TraceRecord = Readonly<{
  callId: CallId;
  server: string;
  tool: string;
  startTime: number;
  durationMs?: number;
  status: "success" | "error" | "blocked" | "timed_out" | "cancelled";
  error?: SerializedError;
  truncation?: TruncationMarker;
  outputBytes: number;
  rawEnvelopeSummary?: unknown;
}>;

export type ExecutionTrace = Readonly<{
  executionId: ExecutionId;
  startTime: number;
  endTime?: number;
  status: ExecutionStatus;
  records: readonly TraceRecord[];
  totalBytes: number;
  truncations: readonly TruncationMarker[];
}>;

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    Object.getOwnPropertyNames(obj).forEach((prop) => {
      deepFreeze((obj as any)[prop]);
    });
  }
  return obj;
}

export class ExecutionTraceBuilder {
  private records: TraceRecord[] = [];
  private truncations: TruncationMarker[] = [];
  private totalBytes = 0;
  private traceBytes = 0;
  private endTime?: number;
  private status: ExecutionStatus = "succeeded";
  private finalized = false;

  constructor(
    public readonly executionId: ExecutionId,
    public readonly startTime: number = Date.now(),
    private readonly quotas: Quotas = {},
  ) {}

  addRecord(record: TraceRecord): void {
    if (this.finalized) {
      throw new ExecutionError(
        "QUOTA_EXCEEDED",
        "Cannot add record to finalized ExecutionTraceBuilder",
      );
    }
    const clonedRecord = deepFreeze(
      JSON.parse(JSON.stringify(record)),
    ) as TraceRecord;
    const recordSerialized = JSON.stringify(clonedRecord);
    const recordBytes = Buffer.byteLength(recordSerialized, "utf8");

    if (
      this.quotas.maxTraceBytes !== undefined &&
      this.traceBytes + recordBytes > this.quotas.maxTraceBytes
    ) {
      throw new ExecutionError(
        "QUOTA_EXCEEDED",
        `Trace size ${this.traceBytes + recordBytes} bytes exceeds maxTraceBytes quota of ${this.quotas.maxTraceBytes} bytes`,
        clonedRecord.callId,
        {
          code: "TRACE_LIMIT",
          originalSize: this.traceBytes + recordBytes,
          maxTraceBytes: this.quotas.maxTraceBytes,
        },
      );
    }

    this.records.push(clonedRecord);
    this.totalBytes += clonedRecord.outputBytes;
    this.traceBytes += recordBytes;
    if (clonedRecord.truncation) {
      this.truncations.push(
        deepFreeze(JSON.parse(JSON.stringify(clonedRecord.truncation))),
      );
    }
  }

  setStatus(status: ExecutionStatus): void {
    if (this.finalized) {
      throw new ExecutionError(
        "QUOTA_EXCEEDED",
        "Cannot set status on finalized ExecutionTraceBuilder",
      );
    }
    this.status = status;
  }

  finalize(status?: ExecutionStatus): ExecutionTrace {
    if (this.finalized) {
      throw new ExecutionError(
        "QUOTA_EXCEEDED",
        "ExecutionTraceBuilder is already finalized",
      );
    }
    if (status) {
      this.status = status;
    }
    this.endTime = Date.now();
    this.finalized = true;

    return deepFreeze({
      executionId: this.executionId,
      startTime: this.startTime,
      endTime: this.endTime,
      status: this.status,
      records: [...this.records],
      totalBytes: this.totalBytes,
      truncations: [...this.truncations],
    });
  }
}
