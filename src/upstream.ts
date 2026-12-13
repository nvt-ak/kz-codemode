import { Client } from '@modelcontextprotocol/client';
import { ExecutionError, McpToolResultError } from './execution/types.js';
import type { Quotas, TruncationMarker } from './execution/types.js';
import { validateSafeData } from './execution/broker.js';

export type UpstreamLimits = {
  idleTimeoutMs?: number;
  maxTotalTimeoutMs?: number;
};

export type UpstreamEntry = {
  name: string;
  original: { name: string };
  client: Client;
  limits: UpstreamLimits;
};

export type UpstreamOptions = {
  entry: UpstreamEntry;
  // Exact tool name to forward. Execution dispatch must pass the
  // policy-checked requested tool; entry.original.name is only the
  // per-server fallback used by native dispatch.
  toolName?: string;
  args?: Record<string, unknown>;
  signal?: AbortSignal;
  meta?: Record<string, unknown>;
  progressToken?: string | number;
  onProgress?: (progress: { progress: number; total?: number }) => void;
  quotas?: Quotas;
  isExecutionMode?: boolean;
};

export type UpstreamResult = {
  result: Record<string, unknown>;
  truncation?: TruncationMarker;
  rawEnvelope?: unknown;
  outputBytes: number;
};

export function limitsFor(spec: UpstreamLimits) {
  return {
    timeout: spec.idleTimeoutMs ?? 60_000,
    maxTotalTimeout: spec.maxTotalTimeoutMs ?? 300_000,
  };
}

export function requestDeadline(signal: AbortSignal | undefined, ms: number) {
  const deadline = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export async function dispatchUpstream(options: UpstreamOptions): Promise<UpstreamResult> {
  const { entry, toolName, args, signal, meta, progressToken, onProgress, quotas, isExecutionMode } = options;
  if (toolName !== undefined && toolName.length === 0) {
    throw new ExecutionError('TOOL_ERROR', 'Upstream tool name must not be empty');
  }
  if (signal?.aborted) {
    throw new ExecutionError('CANCELLED', 'Upstream call cancelled before start');
  }
  const limits = limitsFor(entry.limits);
  const deadline = requestDeadline(signal, limits.maxTotalTimeout);

  const forwardedMeta = meta ? { ...meta } : undefined;
  if (forwardedMeta && 'progressToken' in forwardedMeta) {
    delete forwardedMeta.progressToken;
  }

  let rawResult: unknown;
  try {
    rawResult = await entry.client.callTool(
      {
        name: toolName ?? entry.original.name,
        arguments: args,
        ...(forwardedMeta ? { _meta: forwardedMeta } : {}),
      },
      {
        timeout: limits.timeout,
        maxTotalTimeout: limits.maxTotalTimeout,
        signal: deadline,
        resetTimeoutOnProgress: true,
        onprogress: (progress) => {
          if (onProgress) {
            onProgress(progress);
          }
        },
      },
    );
  } catch (err: unknown) {
    const errMessage = err instanceof Error ? err.message : String(err);
    if (signal?.aborted) {
      throw new ExecutionError('CANCELLED', `Upstream call cancelled: ${errMessage}`);
    }
    if (deadline.aborted) {
      throw new ExecutionError('TIMEOUT', `Upstream call timed out: ${errMessage}`);
    }
    throw new ExecutionError('TRANSPORT_ERROR', `Upstream tool call failed: ${errMessage}`, undefined, err);
  }

  validateSafeData(rawResult);
  const responseString = JSON.stringify(rawResult);
  const responseBytes = Buffer.byteLength(responseString, 'utf8');

  if (quotas?.maxPerResultBytes !== undefined && responseBytes > quotas.maxPerResultBytes) {
    throw new ExecutionError(
      'QUOTA_EXCEEDED',
      `Result size ${responseBytes} bytes exceeds maxPerResultBytes quota of ${quotas.maxPerResultBytes} bytes (OUTPUT_LIMIT)`,
      undefined,
      { code: 'OUTPUT_LIMIT', originalSize: responseBytes, maxPerResultBytes: quotas.maxPerResultBytes }
    );
  }

  const resObj = rawResult as Record<string, unknown> | null;
  if (resObj && resObj.isError === true) {
    const boundEnvelope = {
      isError: true,
      content: resObj.content,
      structuredContent: resObj.structuredContent,
      _meta: resObj._meta,
    };
    if (isExecutionMode) {
      throw new McpToolResultError(boundEnvelope, responseBytes);
    }
  }

  const resultRecord = (rawResult !== null && typeof rawResult === 'object')
    ? (rawResult as Record<string, unknown>)
    : { content: [{ type: 'text', text: String(rawResult) }] };

  return {
    result: resultRecord,
    rawEnvelope: rawResult,
    outputBytes: responseBytes,
  };
}
