export class ManagedError extends Error {}

const safeCodes: Record<string, true> = { EACCES: true, EPERM: true, ENOENT: true, EADDRINUSE: true, ECONNREFUSED: true, ECONNRESET: true, ETIMEDOUT: true, EPIPE: true, ERR_DLOPEN_FAILED: true };
const probeCodes: Record<string, true> = { TRANSPORT_ERROR: true, POLICY_DENIED: true, TIMEOUT: true, CANCELLED: true, TOOL_ERROR: true, QUOTA_EXCEEDED: true, OUTPUT_LIMIT: true, UNKNOWN: true };

export function probeError(server: string, tool: string, code?: unknown): ManagedError {
  const label = (value: string) => value.replace(/[^a-zA-Z0-9_.-]/g, "?").slice(0, 80);
  const suffix = typeof code === "string" && Object.hasOwn(probeCodes, code) ? ` (${code})` : "";
  return new ManagedError(`Managed setup read probe dispatch smoke failed for ${label(server)}:${label(tool)}${suffix}; sensitive details suppressed.`);
}

export function stageError(stage: string, error: unknown): ManagedError {
  if (error instanceof ManagedError) return error;
  const value = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = typeof value?.code === "string" ? value.code : value?.cause?.code;
  return new ManagedError(`Managed setup ${stage} failed${typeof code === "string" && Object.hasOwn(safeCodes, code) ? ` (${code})` : ""}; sensitive details suppressed.`);
}

export function cleanupWarning(error: unknown, stage: string): ManagedError {
  const primary = error instanceof ManagedError ? error : stageError("operation", error);
  return new ManagedError(`${primary.message} Cleanup requires attention (${stage}); recovery state was retained.`);
}

export async function stage<T>(name: string, action: () => Promise<T>): Promise<T> {
  console.error(`Managed setup: ${name}...`);
  try { return await action(); } catch (error) { throw stageError(name, error); }
}
