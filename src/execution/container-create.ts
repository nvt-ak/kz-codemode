import { randomBytes } from "node:crypto";
import { dockerCommand, type DockerCommand } from "./container-lifecycle.js";

export class ContainerCleanupPending extends Error {
  readonly cleanup_pending = true;
  constructor(
    readonly nameHint: string,
    readonly recover: () => Promise<string>,
  ) {
    super(`Container creation unresolved; cleanup pending for ${nameHint}`);
  }
}

export async function inspectOwnedContainer(
  name: string,
  token: string,
  command: DockerCommand,
): Promise<string> {
  const inspection = await command(["inspect", name]);
  if (inspection.code !== 0) {
    throw new Error("Owned container not found");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(inspection.stdout);
  } catch {
    throw new Error("Invalid container inspection output");
  }
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  const obj =
    entry && typeof entry === "object"
      ? (entry as {
          Id?: unknown;
          Name?: unknown;
          Config?: { Labels?: Record<string, string> };
        })
      : undefined;

  if (
    !obj ||
    typeof obj.Id !== "string" ||
    !/^[a-f0-9]{64}$/.test(obj.Id) ||
    obj.Name !== `/${name}` ||
    obj.Config?.Labels?.["kz-codemode.owner"] !== token ||
    obj.Config?.Labels?.["kz-codemode.sandbox"] !== "true"
  ) {
    throw new Error("Container ownership mismatch");
  }
  return obj.Id;
}

export async function createOwnedContainer(
  image: string,
  args: string[],
  command: DockerCommand = dockerCommand,
  options?: { signal?: AbortSignal },
): Promise<{ id: string }> {
  const token = randomBytes(32).toString("hex");
  const name = `kz-sandbox-${randomBytes(16).toString("hex")}`;
  try {
    const result = await command(
      [
        "create",
        "--label",
        `kz-codemode.owner=${token}`,
        "--label",
        "kz-codemode.sandbox=true",
        "--name",
        name,
        ...args,
        image,
      ],
      options,
    );
    const id = result.stdout.trim();
    if (result.code === 0 && /^[a-f0-9]{64}$/.test(id)) return { id };
  } catch (err) {
    if (
      options?.signal?.aborted ||
      (err instanceof Error && err.name === "AbortError")
    ) {
      let recoveredId: string | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        const inspection = await command(["inspect", name]).catch(
          () => undefined,
        );
        if (inspection?.code === 0) {
          try {
            const parsed: unknown = JSON.parse(inspection.stdout);
            const entry = Array.isArray(parsed) ? parsed[0] : parsed;
            const obj = entry as {
              Id?: unknown;
              Name?: unknown;
              Config?: { Labels?: Record<string, string> };
            };
            if (
              typeof obj.Id === "string" &&
              /^[a-f0-9]{64}$/.test(obj.Id) &&
              obj.Name === `/${name}` &&
              obj.Config?.Labels?.["kz-codemode.owner"] === token &&
              obj.Config?.Labels?.["kz-codemode.sandbox"] === "true"
            ) {
              recoveredId = obj.Id;
              break;
            }
          } catch {}
        }
        if (attempt < 2)
          await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (recoveredId) {
        let cleaned = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await command(["rm", "-f", recoveredId]);
          } catch {}
          try {
            const inspection = await command(["inspect", recoveredId]);
            if (inspection.code !== 0 || /no such (object|container)/i.test(inspection.stderr)) {
              cleaned = true;
              break;
            }
          } catch {
            cleaned = true;
            break;
          }
        }
        if (!cleaned) {
          throw new ContainerCleanupPending(name, () => inspectOwnedContainer(name, token, command));
        }
        throw options?.signal?.reason ?? new Error("Aborted");
      }
      throw new ContainerCleanupPending(name, () => inspectOwnedContainer(name, token, command));
    }
    /* Reconcile a potentially accepted daemon request. */
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (options?.signal?.aborted) {
      let recoveredId: string | undefined;
      for (let i = 0; i < 3; i++) {
        const inspection = await command(["inspect", name]).catch(
          () => undefined,
        );
        if (inspection?.code === 0) {
          try {
            const parsed: unknown = JSON.parse(inspection.stdout);
            const entry = Array.isArray(parsed) ? parsed[0] : parsed;
            const obj = entry as {
              Id?: unknown;
              Name?: unknown;
              Config?: { Labels?: Record<string, string> };
            };
            if (
              typeof obj.Id === "string" &&
              /^[a-f0-9]{64}$/.test(obj.Id) &&
              obj.Name === `/${name}` &&
              obj.Config?.Labels?.["kz-codemode.owner"] === token &&
              obj.Config?.Labels?.["kz-codemode.sandbox"] === "true"
            ) {
              recoveredId = obj.Id;
              break;
            }
          } catch {}
        }
        if (i < 2) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (recoveredId) {
        await command(["rm", "-f", recoveredId]).catch(() => {});
      }
      throw options.signal.reason ?? new Error("Aborted");
    }
    const inspection = await command(["inspect", name], options).catch(
      () => undefined,
    );
    if (inspection?.code === 0) {
      let obj:
        | {
            Id?: unknown;
            Name?: unknown;
            Config?: { Labels?: Record<string, string> };
          }
        | undefined;
      try {
        const parsed: unknown = JSON.parse(inspection.stdout);
        const entry = Array.isArray(parsed) ? parsed[0] : parsed;
        if (entry && typeof entry === "object") {
          obj = entry as {
            Id?: unknown;
            Name?: unknown;
            Config?: { Labels?: Record<string, string> };
          };
        }
      } catch {
        obj = undefined;
      }
      if (obj) {
        if (
          typeof obj.Id !== "string" ||
          !/^[a-f0-9]{64}$/.test(obj.Id) ||
          obj.Name !== `/${name}` ||
          obj.Config?.Labels?.["kz-codemode.owner"] !== token ||
          obj.Config?.Labels?.["kz-codemode.sandbox"] !== "true"
        )
          throw new Error("Container ownership mismatch");
        return { id: obj.Id };
      }
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new ContainerCleanupPending(name, () => inspectOwnedContainer(name, token, command));
}
