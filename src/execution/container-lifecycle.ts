import { spawn } from "node:child_process";

export type DockerResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};
export type DockerCommand = (
  args: string[],
  options?: { signal?: AbortSignal },
) => Promise<DockerResult>;

export const dockerCommand: DockerCommand = (args, options) =>
  new Promise((resolve, reject) => {
    if (options?.signal?.aborted) {
      return reject(options.signal.reason ?? new Error("Aborted"));
    }
    const child = spawn("docker", args, {
      shell: false,
      timeout: 3000,
      signal: options?.signal,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

/** Owns only identifiers explicitly registered by this instance. */
export class ContainerLifecycle {
  private readonly owned = new Set<string>();
  constructor(private readonly command: DockerCommand = dockerCommand) {}
  track(id: string): void {
    if (!id || id.startsWith("-"))
      throw new Error("Invalid container identifier");
    this.owned.add(id);
  }
  activeIds(): string[] {
    return [...this.owned];
  }
  async discover(): Promise<string[]> {
    const result = await this.command([
      "ps",
      "-a",
      "--filter",
      "label=kz-codemode.sandbox=true",
      "--format",
      "{{.ID}}",
    ]);
    if (result.code !== 0)
      throw new Error(`Container discovery failed: ${result.stderr}`);
    return result.stdout
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
  }
  async cleanup(id: string): Promise<void> {
    if (!this.owned.has(id))
      throw new Error("Cannot clean up an unowned container");
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.command(["rm", "-f", id]);
      } catch {
        /* Verify before retrying. */
      }
      try {
        const inspection = await this.command(["inspect", id]);
        if (
          inspection.code !== 0 &&
          /no such (object|container)/i.test(inspection.stderr)
        ) {
          this.owned.delete(id);
          return;
        }
      } catch {
        /* Retry within the bounded attempt count. */
      }
    }
    throw new Error(`Container cleanup failed for ${id}`);
  }
  async closeAll(): Promise<void> {
    const results = await Promise.allSettled(
      this.activeIds().map((id) => this.cleanup(id)),
    );
    const failed = results.filter((result) => result.status === "rejected");
    if (failed.length)
      throw new AggregateError(
        failed.map((result) => (result as PromiseRejectedResult).reason),
        "Container cleanup failed",
      );
  }
}
