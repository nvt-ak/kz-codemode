import {
  dockerCommand,
  ContainerLifecycle,
  type DockerCommand,
} from "./container-lifecycle.js";
import { createOwnedContainer } from "./container-create.js";

export const securityArgs = (memoryMb: number): string[] => [
  "--network",
  "none",
  "--read-only",
  "--tmpfs",
  "/tmp:rw,noexec,nosuid,size=64m",
  "--user",
  "1000:1000",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges=true",
  "--pids-limit",
  "64",
  "--memory",
  `${memoryMb}m`,
  "--memory-swap",
  `${memoryMb}m`,
  "--cpus",
  "1.0",
];

export async function probeProfile(
  imageId: string,
  command: DockerCommand = dockerCommand,
): Promise<{ available: boolean; reason?: string }> {
  const lifecycle = new ContainerLifecycle(command);
  let reason: string | undefined;
  try {
    const { id } = await createOwnedContainer(
      imageId,
      [...securityArgs(64), "--entrypoint", "/bin/true"],
      command,
    );
    lifecycle.track(id);
    const started = await command(["start", "-a", id]);
    if (started.code !== 0) reason = `profile start failed: ${started.stderr}`;
  } catch (error) {
    reason = `profile probe failed: ${error instanceof Error ? error.message : "Unknown failure"}`;
  }
  try {
    await lifecycle.closeAll();
  } catch {
    reason = "profile cleanup verification failed";
  }
  return reason ? { available: false, reason } : { available: true };
}
