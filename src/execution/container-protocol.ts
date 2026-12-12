import { ExecutionError, type ErrorCode, type SerializedError } from "./types.js";

export type ContainerProtocolMessage =
  | {
      type: "call";
      callId: string;
      server: string;
      tool: string;
      arguments?: Record<string, unknown>;
    }
  | { success: true; result?: unknown }
  | { success: false; error: SerializedError };

const errorCodes: ReadonlySet<string> = new Set<ErrorCode>([
  "TRANSPORT_ERROR",
  "POLICY_DENIED",
  "TIMEOUT",
  "CANCELLED",
  "TOOL_ERROR",
  "QUOTA_EXCEEDED",
  "OUTPUT_LIMIT",
  "UNKNOWN",
]);

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && errorCodes.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function invalidMessage(): never {
  throw new ExecutionError("TRANSPORT_ERROR", "Malformed container protocol message");
}

export function parseContainerProtocolLine(line: string): ContainerProtocolMessage {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return invalidMessage();
  }
  if (!isRecord(value)) return invalidMessage();
  if (value.type === "call") {
    if (
      typeof value.callId !== "string" ||
      !value.callId ||
      typeof value.server !== "string" ||
      typeof value.tool !== "string" ||
      ("arguments" in value && !isRecord(value.arguments))
    ) {
      return invalidMessage();
    }
    return {
      type: "call",
      callId: value.callId,
      server: value.server,
      tool: value.tool,
      ...(isRecord(value.arguments) ? { arguments: value.arguments } : {}),
    };
  }
  if (value.type !== undefined) return invalidMessage();
  if (value.success === true) {
    return {
      success: true,
      ...("result" in value ? { result: value.result } : {}),
    };
  }
  if (value.success !== false || !isRecord(value.error)) return invalidMessage();
  const error = value.error;
  const code = error.code === "MALFORMED_IPC" ? "TRANSPORT_ERROR" : error.code;
  if (
    !isErrorCode(code) ||
    typeof error.message !== "string" ||
    ("callId" in error && typeof error.callId !== "string") ||
    ("stack" in error && typeof error.stack !== "string")
  ) {
    return invalidMessage();
  }
  return {
    success: false,
    error: {
      code,
      message: error.message,
      ...(typeof error.callId === "string" ? { callId: error.callId } : {}),
      ...("details" in error ? { details: error.details } : {}),
      ...(typeof error.stack === "string" ? { stack: error.stack } : {}),
    },
  };
}
