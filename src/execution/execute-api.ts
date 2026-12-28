import { randomUUID } from "node:crypto";
import type { PolicySnapshot } from "../policy.js";
import { createPolicySnapshot } from "../policy.js";
import type { UpstreamEntry } from "../upstream.js";
import { preflightExecuteCode } from "./preflight.js";
import { executeCodeWithDependencies, type ExecutionDependencies } from "./runner.js";
import type { ContainerRuntime } from "./container-runtime.js";
import type { ExecutionOutput, Quotas, SerializedError } from "./types.js";
import type { ExecutionTrace } from "./trace.js";

export const MAX_EXECUTE_CODE_BYTES = 64 * 1024;
export const MAX_EXECUTE_ARGS_BYTES = 64 * 1024;

export const DEFAULT_EXECUTE_QUOTAS: Quotas = {
  maxCalls: 32,
  maxConcurrency: 4,
  maxPerResultBytes: 256 * 1024,
  maxAggregateBytes: 512 * 1024,
  maxOutputBytes: 256 * 1024,
  maxTraceBytes: 64 * 1024,
};

export const EXECUTE_TOOL_DEFINITION = {
  name: "execute",
  description: [
    "Execute read-only JavaScript orchestration inside an isolated QuickJS sandbox.",
    "Call tools with `mcp.call(server, tool, arguments)` using the `server` and `originalName` fields from `search`/`describe`, or equivalently `mcp.call(toolRef, arguments)` where `toolRef` is exactly `{ server, tool }` from those results.",
    "Passed `arguments` are available as `args`. Helpers: `mcp.text(res)` joins text content and `mcp.json(res)` parses it, extracting data from raw MCP tool envelopes returned by `mcp.call`.",
    "Example: `const r = await mcp.call('s', 't', { q: args.q }); return mcp.json(r);`",
    "Return only a JSON value (no functions, symbols, bigint, cyclic, non-finite, or nested undefined values); unsupported values fail the execution explicitly.",
    "Tool errors (`isError: true`) can be caught with `try/catch`: error.message contains upstream text, error.code and error.callId identify the failure, and error.details contains text content and structuredContent (not _meta or host stack). Return only necessary diagnostics; upstream content may be sensitive. Warnings omit upstream details. Policy denials, malformed calls, and quota errors are fatal and are never auto-granted or retried.",
  ].join(" "),
  inputSchema: {
    type: "object" as const,
    properties: {
      code: {
        type: "string",
        description:
          "Async JavaScript body to execute. Use `await mcp.call(server, tool, arguments)` or `await mcp.call({ server, tool }, arguments)`; return the final JSON value.",
      },
      arguments: {
        type: "object",
        description:
          "Optional JSON object exposed as `args` inside the script.",
        additionalProperties: true,
      },
    },
    required: ["code"],
    additionalProperties: false,
  },
} as const;

export type ExecuteGateState =
  | Readonly<{
      approved: true;
      image: string;
      expectedImageId?: string;
      // Read-only startup detection of labeled containers left by a
      // previous (possibly SIGKILLed) gateway instance. Never deleted
      // automatically: a prior instance's containers need operator action.
      orphanedSandboxContainers?: readonly string[];
    }>
  | Readonly<{ approved: false; reason: string }>;

export type ExecuteApiResponse = Readonly<{
  status: ExecutionOutput["status"];
  result?: unknown;
  error?: SerializedError;
  warnings?: readonly SerializedError[];
  truncations: ExecutionOutput["truncations"];
  totalBytes: number;
  trace?: ExecutionTrace;
}>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateSafePlainValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): void {
  if (depth > 32) {
    throw new Error("Execute arguments exceed maximum nesting depth (32)");
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Execute arguments cannot contain non-finite numbers");
    }
    return;
  }
  if (typeof value !== "object") {
    throw new Error(
      `Unsupported value type in execute arguments: ${typeof value}`,
    );
  }
  if (seen.has(value)) {
    throw new Error("Execute arguments cannot contain cyclic references");
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      validateSafePlainValue(item, seen, depth + 1);
    }
    return;
  }
  if (!isPlainObject(value)) {
    throw new Error("Execute arguments must contain only plain objects");
  }
  for (const key of Object.keys(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new Error(`Forbidden key in execute arguments: ${key}`);
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && (desc.get || desc.set)) {
      throw new Error(
        "Execute arguments cannot contain getter/setter properties",
      );
    }
    validateSafePlainValue(value[key], seen, depth + 1);
  }
}

export function validateExecuteInput(
  raw: unknown,
):
  | Readonly<{ ok: true; code: string; arguments?: Record<string, unknown> }>
  | Readonly<{ ok: false; error: SerializedError }> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: {
        code: "TOOL_ERROR",
        message: "Execute input must be a plain object",
      },
    };
  }
  for (const key of Object.keys(raw)) {
    if (key !== "code" && key !== "arguments") {
      return {
        ok: false,
        error: {
          code: "TOOL_ERROR",
          message: `Unsupported execute parameter: ${key}`,
        },
      };
    }
  }
  if (typeof raw.code !== "string" || raw.code.trim().length === 0) {
    return {
      ok: false,
      error: {
        code: "TOOL_ERROR",
        message: "Execute `code` must be a non-empty string",
      },
    };
  }
  if (Buffer.byteLength(raw.code, "utf8") > MAX_EXECUTE_CODE_BYTES) {
    return {
      ok: false,
      error: {
        code: "QUOTA_EXCEEDED",
        message: `Execute \`code\` exceeds ${MAX_EXECUTE_CODE_BYTES} bytes`,
      },
    };
  }
  if (raw.arguments !== undefined) {
    if (!isPlainObject(raw.arguments)) {
      return {
        ok: false,
        error: {
          code: "TOOL_ERROR",
          message: "Execute `arguments` must be a plain JSON object",
        },
      };
    }
    try {
      validateSafePlainValue(raw.arguments, new WeakSet(), 0);
      const serialized = JSON.stringify(raw.arguments);
      if (Buffer.byteLength(serialized, "utf8") > MAX_EXECUTE_ARGS_BYTES) {
        return {
          ok: false,
          error: {
            code: "QUOTA_EXCEEDED",
            message: `Execute \`arguments\` exceeds ${MAX_EXECUTE_ARGS_BYTES} bytes`,
          },
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: {
          code: "TOOL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }
  return {
    ok: true,
    code: raw.code,
    ...(raw.arguments !== undefined ? { arguments: raw.arguments } : {}),
  };
}

export async function handleExecuteToolCall(params: {
  args: unknown;
  policy: () => { degraded: boolean; snapshot: PolicySnapshot };
  resolveTool: (server: string, tool: string) => UpstreamEntry | undefined;
  /** @internal Deterministic host execution tests without a container runtime. */
  executionDependencies?: ExecutionDependencies;
  runtime: ContainerRuntime;
  gate: ExecuteGateState;
  signal?: AbortSignal;
  quotas?: Quotas;
  timeoutMs?: number;
  memoryLimitBytes?: number;
}): Promise<ExecuteApiResponse> {
  if (!params.gate.approved) {
    return {
      status: "failed",
      error: {
        code: "TRANSPORT_ERROR",
        message: params.gate.reason,
      },
      truncations: [],
      totalBytes: 0,
    };
  }

  const validated = validateExecuteInput(params.args);
  if (!validated.ok) {
    return {
      status: "failed",
      error: validated.error,
      truncations: [],
      totalBytes: 0,
    };
  }

  const currentPolicy = params.policy();
  if (currentPolicy.degraded) {
    return {
      status: "blocked",
      error: {
        code: "POLICY_DENIED",
        message: "Policy is in degraded state; execute is blocked",
        details: {
          policyVersion: currentPolicy.snapshot.version,
          reason: "policy_degraded",
        },
      },
      truncations: [],
      totalBytes: 0,
    };
  }

  const preflight = preflightExecuteCode(validated.code, (server, tool) =>
    currentPolicy.snapshot.evaluate(server, tool),
  );
  if (preflight.deniedRefs.length > 0) {
    return {
      status: "blocked",
      error: {
        code: "POLICY_DENIED",
        message: `Execution blocked by policy preflight (${preflight.deniedRefs.length} denied tool reference(s))`,
        details: {
          policyVersion: currentPolicy.snapshot.version,
          denied: preflight.deniedRefs,
          configSuggestions: preflight.configSuggestions,
        },
      },
      truncations: [],
      totalBytes: 0,
    };
  }

  const { output, trace } = await executeCodeWithDependencies({
    executionId: randomUUID(),
    script: validated.code,
    ...(validated.arguments !== undefined
      ? { arguments: validated.arguments }
      : {}),
    policy: () => {
      const latest = params.policy();
      return latest.degraded
        ? createPolicySnapshot({ allow: [] })
        : latest.snapshot;
    },
    resolveTool: params.resolveTool,
    quotas: params.quotas ?? DEFAULT_EXECUTE_QUOTAS,
    image: params.gate.image,
    expectedImageId: params.gate.expectedImageId,
    runtime: params.runtime,
    signal: params.signal,
    timeoutMs: params.timeoutMs,
    memoryLimitBytes: params.memoryLimitBytes,
  }, params.executionDependencies);

  return {
    status: output.status,
    ...(output.result !== undefined ? { result: output.result } : {}),
    ...(output.error ? { error: output.error } : {}),
    ...(output.warnings?.length ? { warnings: output.warnings } : {}),
    truncations: output.truncations,
    totalBytes: output.totalBytes,
    trace,
  };
}
