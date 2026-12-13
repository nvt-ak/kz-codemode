import { spawn, type ChildProcess } from "child_process";
import { StringDecoder } from "string_decoder";
import {
  ExecutionError,
  type ExecutionOutput,
  type SerializedError,
  type ExecutionId,
} from "./types.js";
import type { BrokerRequest, BrokerCallResult } from "./broker.js";
import { parseContainerProtocolLine } from "./container-protocol.js";
import {
  createOwnedContainer,
  ContainerCleanupPending,
} from "./container-create.js";
import {
  ContainerLifecycle,
  dockerCommand,
  type DockerCommand,
} from "./container-lifecycle.js";
import { resolveContainerImage } from "./container-image.js";
import { securityArgs, probeProfile } from "./container-profile.js";
import type { ContainerRuntime } from "./container-runtime.js";

export type ContainerProfile = Readonly<{
  available: boolean;
  version?: string;
  reason?: string;
}>;

/**
 * Probe container runtime availability.
 * When `image` is provided, verifies both image identity and the full hardened
 * container profile (`probeProfile`). Without `image`, checks Docker daemon
 * reachability via `docker info`. Fails closed without insecure fallback.
 */
export async function probeContainerRuntime(
  image?: string,
): Promise<ContainerProfile> {
  try {
    if (image) {
      const imageId = await resolveContainerImage(image);
      return await probeProfile(imageId);
    }
    return await new Promise((resolve) => {
      const child = spawn(
        "docker",
        ["info", "--format", "{{.ServerVersion}}"],
        {
          timeout: 3000,
          shell: false,
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += d.toString();
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      child.on("close", (code) => {
        if (code === 0) {
          resolve({ available: true, version: stdout.trim() });
        } else {
          resolve({
            available: false,
            reason: stderr.trim() || `Exit code ${code}`,
          });
        }
      });
      child.on("error", (err) => {
        resolve({ available: false, reason: err.message });
      });
    });
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export type ContainerRunOptions = Readonly<{
  dockerCommand?: DockerCommand;
  expectedImageId?: string;
  maxPendingCalls?: number;
  runtime?: ContainerRuntime;
  executionId: ExecutionId;
  script: string;
  arguments?: Record<string, unknown>;
  image?: string;
  timeoutMs?: number;
  memoryLimitBytes?: number;
  onCall: (req: BrokerRequest) => Promise<BrokerCallResult>;
  signal?: AbortSignal;
  spawnFn?: typeof spawn;
}>;

const MAX_OUTPUT_BYTES = 1024 * 1024; // 1MB bounded output limit

export async function runInContainer(
  options: ContainerRunOptions,
): Promise<ExecutionOutput> {
  const command = options.dockerCommand ?? dockerCommand;
  const imageName = options.image;
  if (!imageName)
    throw new ExecutionError(
      "TRANSPORT_ERROR",
      "An explicit sandbox image is required",
    );
  const timeoutMs = options.timeoutMs || 10000;
  const memoryLimitBytes = options.memoryLimitBytes || 64 * 1024 * 1024;
  const memoryMb = Math.ceil(memoryLimitBytes / (1024 * 1024));

  // Pre-serialize init payload before Docker / image resolution / runtime registration
  let initPayload: string;
  try {
    initPayload =
      JSON.stringify({
        executionId: options.executionId,
        script: options.script,
        ...(options.arguments !== undefined
          ? { arguments: options.arguments }
          : {}),
        timeoutMs,
        memoryLimitBytes,
        ...(options.maxPendingCalls !== undefined
          ? { maxPendingCalls: options.maxPendingCalls }
          : {}),
      }) + "\n";
  } catch (error) {
    return {
      status: "failed",
      truncations: [],
      totalBytes: 0,
      error: {
        code: "TRANSPORT_ERROR",
        message: error instanceof Error ? error.message : "Failed to serialize execution payload",
      },
    };
  }

  const lifecycle = new ContainerLifecycle(command);
  const runtimeAbortController = new AbortController();
  const effectiveSignal = options.signal
    ? AbortSignal.any([options.signal, runtimeAbortController.signal])
    : runtimeAbortController.signal;

  let cleanupPromise: Promise<void> | undefined;
  let ownedId: string | undefined;
  let pendingRecovery: ContainerCleanupPending | undefined;
  const cleanupContainer = (): Promise<void> => {
    if (!cleanupPromise) {
      const attempt = (async () => {
        if (ownedId) {
          await lifecycle.cleanup(ownedId);
        } else if (pendingRecovery) {
          // Retry unresolved ownership: recover() only returns an ID whose
          // name, owner token, and sandbox label all match this execution.
          const recoveredId = await pendingRecovery.recover();
          ownedId = recoveredId;
          lifecycle.track(recoveredId);
          pendingRecovery = undefined;
          await lifecycle.cleanup(recoveredId);
        }
      })();
      cleanupPromise = attempt;
      void attempt.catch(() => {
        if (cleanupPromise === attempt) cleanupPromise = undefined;
      });
    }
    return cleanupPromise;
  };
  let unregisterRuntime: (() => void) | undefined;
  let finishExecution!: (output: ExecutionOutput) => void;
  const executionDone = new Promise<ExecutionOutput>((resolve) => {
    finishExecution = resolve;
  });

  if (options.runtime) {
    unregisterRuntime = options.runtime.register({
      signal: effectiveSignal,
      close: async () => {
        runtimeAbortController.abort(new Error("Container runtime closed"));
        await executionDone;
        await cleanupContainer();
      },
    });
  }

  const executeLifecycle = async (): Promise<ExecutionOutput> => {
  try {
    const image = await resolveContainerImage(
      imageName,
      options.expectedImageId,
      command,
      { signal: effectiveSignal },
    );
    const created = await createOwnedContainer(
      image,
      ["-i", ...securityArgs(memoryMb)],
      command,
      { signal: effectiveSignal },
    );
    ownedId = created.id;
    lifecycle.track(ownedId);
  } catch (error) {
    if (error instanceof ContainerCleanupPending) {
      // Retain the recovery handle and the runtime registration so a later
      // ContainerRuntime.closeAll() can retry exact-ownership cleanup.
      pendingRecovery = error;
      return {
        status: "failed",
        truncations: [],
        totalBytes: 0,
        error: {
          code: "TRANSPORT_ERROR",
          message: error.message,
          details: { cleanup: "pending" },
        },
      };
    }
    if (
      effectiveSignal.aborted ||
      (error instanceof Error &&
        (error.name === "AbortError" ||
          error.message.toLowerCase().includes("abort") ||
          error.message.toLowerCase().includes("cancel") ||
          error.message.toLowerCase().includes("aborted")))
    ) {
      return {
        status: "cancelled",
        truncations: [],
        totalBytes: 0,
        error: { code: "CANCELLED", message: "Execution cancelled" },
      };
    }
    return {
      status: "failed",
      truncations: [],
      totalBytes: 0,
      error: {
        code: "TRANSPORT_ERROR",
        message:
          error instanceof Error ? error.message : "Container setup failed",
      },
    };
  }

  const dockerArgs = ["start", "-a", "-i", ownedId];

  const executionPromise = new Promise<ExecutionOutput>((resolve) => {
    let child: ChildProcess;
    const spawnCommand = options.spawnFn || spawn;
    try {
      child = spawnCommand("docker", dockerArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { PATH: process.env.PATH, HOME: process.env.HOME || "/tmp" },
        shell: false,
        signal: effectiveSignal,
      });
    } catch (err) {
      const isCancelled =
        effectiveSignal.aborted ||
        (err instanceof Error &&
          (err.name === "AbortError" ||
            err.message.toLowerCase().includes("abort") ||
            err.message.toLowerCase().includes("cancel")));
      resolve({
        status: isCancelled ? "cancelled" : "failed",
        truncations: [],
        totalBytes: 0,
        error: {
          code: isCancelled ? "CANCELLED" : "TRANSPORT_ERROR",
          message: `Failed to spawn container: ${err instanceof Error ? err.message : String(err)}`,
        },
      });
      return;
    }

    const decoder = new StringDecoder("utf8");
    let stdoutBuffer = "";
    let stdoutTotalBytes = 0;
    let stderrBuffer = "";
    let stderrTotalBytes = 0;
    let settled = false;
    const stdin = child.stdin;
    const onStdinError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortHandler)
        effectiveSignal.removeEventListener("abort", abortHandler);
      try {
        child.kill("SIGKILL");
      } catch {}
      cleanupContainer();
      const isCancelled =
        effectiveSignal.aborted ||
        err.message.toLowerCase().includes("abort");
      resolve({
        status: isCancelled ? "cancelled" : "failed",
        truncations: [],
        totalBytes: 0,
        error: {
          code: isCancelled ? "CANCELLED" : "TRANSPORT_ERROR",
          message: err.message,
        },
      });
    };
    stdin?.on("error", onStdinError);
    stdin?.once("close", () => stdin.removeListener("error", onStdinError));
    const writeFrame = (frame: string) => {
      if (settled) return;
      if (!stdin || stdin.destroyed || !stdin.writable) {
        onStdinError(new Error("Container stdin is not writable"));
        return;
      }
      try {
        stdin.write(frame, (err) => {
          if (err) onStdinError(err);
        });
      } catch (err) {
        onStdinError(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (abortHandler) {
          effectiveSignal.removeEventListener("abort", abortHandler);
        }
        try {
          child.kill("SIGKILL");
        } catch {}
        cleanupContainer();
        resolve({
          status: "timed_out",
          truncations: [],
          totalBytes: 0,
          error: {
            code: "TIMEOUT",
            message: `Execution timed out after ${timeoutMs}ms`,
          },
        });
      }
    }, timeoutMs);

    let abortHandler: (() => void) | undefined;
    if (effectiveSignal.aborted) {
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {}
      cleanupContainer();
      resolve({
        status: "cancelled",
        truncations: [],
        totalBytes: 0,
        error: { code: "CANCELLED", message: "Execution cancelled" },
      });
      return;
    }
    abortHandler = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (abortHandler) {
          effectiveSignal.removeEventListener("abort", abortHandler);
        }
        try {
          child.kill("SIGKILL");
        } catch {}
        cleanupContainer();
        resolve({
          status: "cancelled",
          truncations: [],
          totalBytes: 0,
          error: { code: "CANCELLED", message: "Execution cancelled" },
        });
      }
    };
    effectiveSignal.addEventListener("abort", abortHandler, { once: true });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (abortHandler) {
          effectiveSignal.removeEventListener("abort", abortHandler);
        }
        cleanupContainer();
        const isCancelled =
          effectiveSignal.aborted ||
          err.name === "AbortError" ||
          err.message.toLowerCase().includes("abort");
        resolve({
          status: isCancelled ? "cancelled" : "failed",
          truncations: [],
          totalBytes: 0,
          error: {
            code: isCancelled ? "CANCELLED" : "TRANSPORT_ERROR",
            message: err.message,
          },
        });
      }
    });

    child.stderr?.on("data", (data: Buffer) => {
      if (settled) return;
      stderrTotalBytes += data.length;
      stderrBuffer += data.toString();
      if (stderrTotalBytes > MAX_OUTPUT_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (abortHandler) {
            effectiveSignal.removeEventListener("abort", abortHandler);
          }
          try {
            child.kill("SIGKILL");
          } catch {}
          cleanupContainer();
          resolve({
            status: "failed",
            truncations: [],
            totalBytes: stderrTotalBytes,
            error: {
              code: "OUTPUT_LIMIT",
              message: "Container stderr exceeded 1MB output limit",
            },
          });
        }
      }
    });

    child.stdout?.on("data", (data: Buffer) => {
      if (settled) return;
      stdoutTotalBytes += data.length;
      stdoutBuffer += decoder.write(data);
      if (stdoutTotalBytes > MAX_OUTPUT_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (abortHandler) {
            effectiveSignal.removeEventListener("abort", abortHandler);
          }
          try {
            child.kill("SIGKILL");
          } catch {}
          cleanupContainer();
          resolve({
            status: "failed",
            truncations: [],
            totalBytes: stdoutTotalBytes,
            error: {
              code: "OUTPUT_LIMIT",
              message: "Container stdout exceeded 1MB output limit",
            },
          });
        }
        return;
      }

      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() || "";

      for (const line of lines) {
        if (settled) break;
        if (!line.trim()) continue;
        let parsedMsg: ReturnType<typeof parseContainerProtocolLine>;
        try {
          parsedMsg = parseContainerProtocolLine(line);
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            if (abortHandler) {
              effectiveSignal.removeEventListener("abort", abortHandler);
            }
            try {
              child.kill("SIGKILL");
            } catch {}
            cleanupContainer();
            resolve({
              status: "failed",
              truncations: [],
              totalBytes: stdoutTotalBytes,
              error: {
                code: "TRANSPORT_ERROR",
                message: err instanceof Error ? err.message : "Malformed container protocol message",
              },
            });
          }
          return;
        }

        if ("type" in parsedMsg && parsedMsg.type === "call") {
          const req: BrokerRequest = {
            executionId: options.executionId,
            server: parsedMsg.server,
            tool: parsedMsg.tool,
            ...(parsedMsg.arguments !== undefined
              ? { arguments: parsedMsg.arguments }
              : {}),
          };

          options
            .onCall(req)
            .then((res) => {
              const responseLine =
                JSON.stringify({
                  callId: parsedMsg.callId,
                  success: res.success,
                  ...(res.result !== undefined ? { result: res.result } : {}),
                  ...(res.error ? { error: res.error } : {}),
                }) + "\n";
              writeFrame(responseLine);
            })
            .catch((err) => {
              const errResult: SerializedError =
                err instanceof ExecutionError
                  ? err.toJSON()
                  : {
                      code: "TOOL_ERROR",
                      message:
                        err instanceof Error ? err.message : String(err),
                    };
              const responseLine =
                JSON.stringify({
                  callId: parsedMsg.callId,
                  success: false,
                  error: errResult,
                }) + "\n";
              writeFrame(responseLine);
            });
        } else if ("success" in parsedMsg) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            if (abortHandler) {
              effectiveSignal.removeEventListener("abort", abortHandler);
            }
            try {
              child.kill("SIGTERM");
            } catch {}
            cleanupContainer();

            if (parsedMsg.success) {
              resolve({
                status: "succeeded",
                result: parsedMsg.result,
                truncations: [],
                totalBytes:
                  parsedMsg.result !== undefined
                    ? Buffer.byteLength(JSON.stringify(parsedMsg.result))
                    : 0,
              });
            } else {
              resolve({
                status: "failed",
                error: parsedMsg.error,
                truncations: [],
                totalBytes: 0,
              });
            }
          }
        }
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (abortHandler) {
          effectiveSignal.removeEventListener("abort", abortHandler);
        }
        cleanupContainer();
        if (code === 0) {
          resolve({
            status: "failed",
            error: {
              code: "TRANSPORT_ERROR",
              message: "Container exited without a result",
            },
            truncations: [],
            totalBytes: stdoutTotalBytes,
          });
        } else {
          resolve({
            status: "failed",
            error: {
              code: "TOOL_ERROR",
              message: `Container exited with code ${code}${stderrBuffer ? ": " + stderrBuffer : ""}`,
            },
            truncations: [],
            totalBytes: 0,
          });
        }
      }
    });

    writeFrame(initPayload);
  });

  const execution = await executionPromise;
  try {
    await cleanupContainer();
    return execution;
  } catch (error) {
    return {
      status: "failed",
      truncations: execution.truncations,
      totalBytes: execution.totalBytes,
      error: {
        code: "TRANSPORT_ERROR",
        message:
          error instanceof Error ? error.message : "Container cleanup failed",
        details: { cleanup: "pending" },
      },
    };
  }
  };

  try {
    const output = await executeLifecycle();
    finishExecution(output);
    return output;
  } catch (error) {
    let cleanupFailed = false;
    try {
      await cleanupContainer();
    } catch {
      cleanupFailed = true;
    }
    const output: ExecutionOutput = {
      status: "failed",
      truncations: [],
      totalBytes: 0,
      error: {
        code: "TRANSPORT_ERROR",
        message: error instanceof Error ? error.message : "Container execution failed",
        ...(cleanupFailed ? { details: { cleanup: "pending" } } : {}),
      },
    };
    finishExecution(output);
    return output;
  } finally {
    // Keep the runtime registration while ownership is unresolved (tracked
    // container or pending recovery) so closeAll() can retry cleanup.
    if (lifecycle.activeIds().length === 0 && !pendingRecovery)
      unregisterRuntime?.();
  }
}
