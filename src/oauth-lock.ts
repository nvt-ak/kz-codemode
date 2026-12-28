import { open, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);

type Flock = (fd: number, operation: "exnb" | "un", callback: (error: NodeJS.ErrnoException | null) => void) => void;
type Options = { retryMs?: number; timeoutMs?: number };

// Non-blocking flock keeps libuv worker threads free while same-key waiters poll.
export async function withOAuthFileLock<T>(dir: string, name: string, action: () => Promise<T>, options: Options = {}): Promise<T> {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("OAuth credential locking requires macOS or Linux");
  let flock: Flock;
  try {
    const module: unknown = require("fs-ext");
    if (!module || typeof module !== "object" || !("flock" in module) || typeof module.flock !== "function") throw new Error("Missing flock");
    flock = module.flock as Flock;
  } catch { throw new Error("Native fs-ext advisory lock unavailable; rebuild project dependencies for this Node version and platform"); }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = await open(join(dir, name), "a", 0o600);
  const tryLock = promisify(flock);
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  try {
    for (;;) {
      try { await tryLock(file.fd, "exnb"); break; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EAGAIN" && code !== "EWOULDBLOCK") throw error;
        if (Date.now() >= deadline) throw new Error("OAuth credential lock timed out");
        await delay(options.retryMs ?? 10);
      }
    }
    try { return await action(); }
    finally { await promisify(flock)(file.fd, "un"); }
  } finally { await file.close(); }
}
