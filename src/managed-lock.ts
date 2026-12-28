import { open, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { ManagedError } from "./managed-error.js";

const require = createRequire(import.meta.url);

type Flock = (
  fd: number,
  operation: "ex" | "exnb" | "un",
  callback: (error: NodeJS.ErrnoException | null) => void,
) => void;

/** Lock a stable inode; the kernel releases ownership when the process exits. */
export async function withManagedLock<T>(
  dir: string,
  name: string,
  action: () => Promise<T>,
  nonBlocking = false,
): Promise<T> {
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new ManagedError(
      "Managed setup requires advisory locking on macOS or Linux",
    );
  let flock: Flock;
  try {
    const module: unknown = require("fs-ext");
    if (
      !module ||
      typeof module !== "object" ||
      !("flock" in module) ||
      typeof module.flock !== "function"
    )
      throw new Error("Missing flock");
    flock = module.flock as Flock;
  } catch {
    throw new ManagedError(
      "Native fs-ext advisory lock unavailable; rebuild project dependencies for this Node version and platform",
    );
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = await open(join(dir, name), "a", 0o600);
  const lockAsync = promisify(flock);
  try {
    await lockAsync(file.fd, nonBlocking ? "exnb" : "ex");
    try {
      return await action();
    } finally {
      await lockAsync(file.fd, "un");
    }
  } finally {
    await file.close();
  }
}
