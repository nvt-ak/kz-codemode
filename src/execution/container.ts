import { spawn, type ChildProcess } from "child_process";
import {
  ExecutionError,
  type ExecutionOutput,
  type SerializedError,
  type ExecutionId,
} from "./types.js";
import type { BrokerRequest } from "./broker.js";
import type { BrokerCallResult } from "./broker.js";

export type ContainerProfile = Readonly<{
  available: boolean;
  version?: string;
  reason?: string;
}>;

/**
 * Probe container runtime availability.
 * Platform/profile handling: explicitly checks Docker client/daemon availability.
 * Environments without Docker daemon or where container execution lacks required
 * unprivileged capabilities fail with available: false (no silent emulation/fallback).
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
        ["version", "--format", "{{.Client.Version}}"],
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

export type ContainerRunOptions = Readonly<{
  dockerCommand?: DockerCommand;
  expectedImageId?: string;
  maxPendingCalls?: number;
  executionId: ExecutionId;
  script: string;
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
  if (!options.image)
    throw new ExecutionError(
      "TRANSPORT_ERROR",
      "An explicit sandbox image is required",
    );
  const timeoutMs = options.timeoutMs || 10000;
  const memoryLimitBytes = options.memoryLimitBytes || 64 * 1024 * 1024;
  const memoryMb = Math.ceil(memoryLimitBytes / (1024 * 1024));

  const lifecycle = new ContainerLifecycle(command);
  let ownedId: string;
  try {
    const image = await resolveContainerImage(
      options.image,
      options.expectedImageId,
      command,
      { signal: options.signal },
    );
    const created = await createOwnedContainer(
      image,
      ["-i", ...securityArgs(memoryMb)],
      command,
      { signal: options.signal },
    );
    ownedId = created.id;
    lifecycle.track(ownedId);
  } catch (error) {
    if (error instanceof ContainerCleanupPending) {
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
      options.signal?.aborted ||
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

  let cleanupPromise: Promise<void> | undefined;
  const cleanupContainer = () => {
    cleanupPromise ??= lifecycle.cleanup(ownedId);
    // The final await below reports cleanup failure; prevent an interim unhandled rejection.
    void cleanupPromise.catch(() => undefined);
  };
  const execution = await new Promise<ExecutionOutput>((resolve) => {
    let child: ChildProcess;
    const spawnCommand = options.spawnFn || spawn;
    try {
      child = spawnCommand("docker", dockerArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { PATH: process.env.PATH, HOME: process.env.HOME || "/tmp" },
        shell: false,
        signal: options.signal,
      });
    } catch (err) {
      const isCancelled =
        options.signal?.aborted ||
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

    let stdoutBuffer = "";
    let stderrBuffer = "";
    let settled = false;
    const stdin = child.stdin;
    const onStdinError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal && abortHandler)
        options.signal.removeEventListener("abort", abortHandler);
      try {
        child.kill("SIGKILL");
      } catch {}
      cleanupContainer();
      resolve({
        status: "failed",
        truncations: [],
        totalBytes: 0,
        error: { code: "TRANSPORT_ERROR", message: err.message },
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
        if (options.signal && abortHandler) {
          options.signal.removeEventListener("abort", abortHandler);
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
    if (options.signal) {
      if (options.signal.aborted) {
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
          if (options.signal && abortHandler) {
            options.signal.removeEventListener("abort", abortHandler);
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
      options.signal.addEventListener("abort", abortHandler, { once: true });
    }

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (options.signal && abortHandler) {
          options.signal.removeEventListener("abort", abortHandler);
        }
        cleanupContainer();
        const isCancelled =
          options.signal?.aborted ||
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
      stderrBuffer += data.toString();
      if (stderrBuffer.length > MAX_OUTPUT_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (options.signal && abortHandler) {
            options.signal.removeEventListener("abort", abortHandler);
          }
          try {
            child.kill("SIGKILL");
          } catch {}
          cleanupContainer();
          resolve({
            status: "failed",
            truncations: [],
            totalBytes: stderrBuffer.length,
            error: {
              code: "OUTPUT_LIMIT",
              message: "Container stderr exceeded 1MB output limit",
            },
          });
        }
      }
    });

    child.stdout?.on("data", (data: Buffer) => {
      stdoutBuffer += data.toString();
      if (stdoutBuffer.length > MAX_OUTPUT_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (options.signal && abortHandler) {
            options.signal.removeEventListener("abort", abortHandler);
          }
          try {
            child.kill("SIGKILL");
          } catch {}
          cleanupContainer();
          resolve({
            status: "failed",
            truncations: [],
            totalBytes: stdoutBuffer.length,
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
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as {
            type?: string;
            executionId?: string;
            callId?: string;
            server?: string;
            tool?: string;
            arguments?: Record<string, unknown>;
            success?: boolean;
            result?: unknown;
            error?: SerializedError;
          };

          if (msg.type === "call" && msg.callId && msg.server && msg.tool) {
            const req: BrokerRequest = {
              executionId: msg.executionId || options.executionId,
              server: msg.server,
              tool: msg.tool,
              ...(msg.arguments ? { arguments: msg.arguments } : {}),
            };

            options
              .onCall(req)
              .then((res) => {
                const responseLine =
                  JSON.stringify({
                    callId: msg.callId,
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
                    callId: msg.callId,
                    success: false,
                    error: errResult,
                  }) + "\n";
                writeFrame(responseLine);
              });
          } else if (msg.success !== undefined) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              if (options.signal && abortHandler) {
                options.signal.removeEventListener("abort", abortHandler);
              }
              try {
                child.kill("SIGTERM");
              } catch {}
              cleanupContainer();

              if (msg.success) {
                resolve({
                  status: "succeeded",
                  result: msg.result,
                  truncations: [],
                  totalBytes: JSON.stringify(msg.result || "").length,
                });
              } else {
                resolve({
                  status: "failed",
                  error: msg.error || {
                    code: "TOOL_ERROR",
                    message: "Unknown execution error",
                  },
                  truncations: [],
                  totalBytes: 0,
                });
              }
            }
          }
        } catch {
          // Ignore parse errors on partial stdout
        }
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (options.signal && abortHandler) {
          options.signal.removeEventListener("abort", abortHandler);
        }
        cleanupContainer();
        if (code === 0) {
          resolve({
            status: "succeeded",
            truncations: [],
            totalBytes: stdoutBuffer.length,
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

    const initPayload =
      JSON.stringify({
        executionId: options.executionId,
        script: options.script,
        timeoutMs,
        memoryLimitBytes,
        ...(options.maxPendingCalls !== undefined
          ? { maxPendingCalls: options.maxPendingCalls }
          : {}),
      }) + "\n";

    writeFrame(initPayload);
  });
  cleanupContainer();
  try {
    await cleanupPromise;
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
}
