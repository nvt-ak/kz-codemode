import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";
import { z } from "zod";
import { parseConfig, policyChangesSchema, type Config } from "./config.js";
import { withManagedLock } from "./managed-lock.js";
import { verifyActiveMigration } from "./managed-transaction.js";
import { createPolicySnapshot } from "./policy.js";

export const managedPolicyPath = "/_managed/policy";
export const policyRequestSchema = z.object({
  version: z.string().regex(/^[a-f0-9]{64}$/),
  ...policyChangesSchema.shape,
}).strict();
export type PolicyRequest = z.infer<typeof policyRequestSchema>;
const catalogTool = z.object({ name: z.string(), grantable: z.boolean() }).strict();
export const policyViewSchema = z.object({
  version: policyRequestSchema.shape.version,
  ...policyChangesSchema.shape,
  servers: z.array(z.object({ name: z.string(), tools: z.array(catalogTool) }).strict()),
}).strict();
export type PolicyView = z.infer<typeof policyViewSchema>;

export class PolicyFailure extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function authorized(req: IncomingMessage, token: string): boolean {
  const value = req.headers.authorization;
  const expected = `Bearer ${token}`;
  if (typeof value !== "string") return false;
  const actual = Buffer.from(value);
  const secret = Buffer.from(expected);
  return actual.length === secret.length && timingSafeEqual(actual, secret);
}

export function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(data));
}

export async function readPolicyRequest(req: IncomingMessage): Promise<PolicyRequest> {
  if (req.headers["content-type"] !== "application/json")
    throw new PolicyFailure(415, "invalid_request");
  const limit = 1024 * 1024;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new PolicyFailure(413, "request_too_large");
    }
    chunks.push(chunk);
  }
  try {
    return policyRequestSchema.parse(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
  } catch {
    throw new PolicyFailure(400, "invalid_request");
  }
}

const scopeRecord = z.object({
  version: z.literal(2),
  scopes: z.array(z.object({ dir: z.string(), port: z.number().int().min(1).max(65535), label: z.string().optional() })),
});
export type ManagedScope = { id: string; dir: string; port: number; label: string };
export async function registeredScopes(root: string) {
  const { scopes } = scopeRecord.parse(JSON.parse(await readFile(join(root, "preparation.json"), "utf8")));
  return scopes.map(({ dir, port, label }, index) => {
    const id = String(index);
    if (dir !== join(root, "scopes", id)) throw new Error("Invalid managed scope directory");
    return { id, dir, port, label: label ? `Scope ${index + 1} · ${label}` : `Scope ${index + 1} · port ${port}` };
  });
}

const runtimeIdentity = z.object({
  version: z.literal(1), port: scopeRecord.shape.scopes.element.shape.port,
  generation: z.string().min(1), token: z.string().min(1), pid: z.number().int(),
});
export type PolicyRuntime = z.infer<typeof runtimeIdentity>;
export async function policyRuntime(dir: string, port: number) {
  const [desired, running] = await Promise.all(["desired.json", "runtime.json"].map(async (name) =>
    runtimeIdentity.parse(JSON.parse(await readFile(join(dir, name), "utf8"))),
  ));
  if (running.port !== port || desired.port !== port || running.pid <= 0 ||
      desired.token !== running.token || desired.generation !== running.generation)
    throw new PolicyFailure(409, "runtime_changed");
  return running;
}

export async function managePolicy(params: {
  dir: string;
  runtime: PolicyRuntime;
  bootConfig: Config;
  current: () => { degraded: boolean; version: string };
  catalog: () => PolicyView["servers"];
  suspend: () => void;
  adopt: (policy: Config["policy"]) => void;
  request?: PolicyRequest;
}): Promise<PolicyView> {
  const { dir, runtime, bootConfig, current, catalog, suspend, adopt, request } = params;
  const root = dirname(dirname(dir));
  try {
    return await withManagedLock(root, "migration.lock", async () => {
      try { await verifyActiveMigration(root); }
      catch { throw new PolicyFailure(409, "migration_changed"); }
      const scope = (await registeredScopes(root))[Number(basename(dir))];
      if (scope?.dir !== dir || scope.port !== runtime.port ||
          !isDeepStrictEqual(await policyRuntime(dir, scope.port), runtime))
        throw new PolicyFailure(409, "runtime_changed");
      const path = join(dir, "gateway.yaml");
      const info = await lstat(path);
      if (!info.isFile()) throw new PolicyFailure(409, "disk_changed");
      const text = await readFile(path, "utf8");
      let config: Config;
      try { config = parseConfig(text); }
      catch { throw new PolicyFailure(409, "disk_changed"); }
      const status = current();
      if (status.degraded) throw new PolicyFailure(503, "verification_failed");
      if (!isDeepStrictEqual(bootConfig.servers, config.servers) ||
          status.version !== createPolicySnapshot(config.policy).version)
        throw new PolicyFailure(409, "disk_changed");
      // Invalidate drafts taken before a managed update without exposing runtime identity.
      const viewVersion = (version: string) => createHash("sha256").update(JSON.stringify([runtime.generation, version])).digest("hex");
      let version = viewVersion(status.version);
      if (request && request.version !== version)
        throw new PolicyFailure(409, "stale_policy");
      const servers = catalog();
      if (request) {
        const allow = new Map(request.allow.map((ref) => [JSON.stringify([ref.server, ref.tool]), ref]));
        const known = new Set(config.policy.allow.map(({ server, tool }) => JSON.stringify([server, tool])));
        for (const server of servers)
          for (const tool of server.tools)
            if (tool.grantable) known.add(JSON.stringify([server.name, tool.name]));
        if ([...allow.keys()].some((key) => !known.has(key)) ||
            request.paused.some((name) => !Object.hasOwn(config.servers, name) && !config.policy.paused?.includes(name)))
          throw new PolicyFailure(422, "catalog_changed");
        const policy = { allow: [...allow.values()], paused: [...new Set(request.paused)], revision: randomUUID() };
        const candidate = createPolicySnapshot(policy);
        const temp = join(dir, `.policy-${policy.revision}.tmp`);
        const parent = await open(dir, "r");
        let renamed = false;
        try {
          const file = await open(temp, "wx", 0o600);
          try {
            await file.writeFile(stringify({ ...config, policy }));
            await file.sync();
          } finally { await file.close(); }
          if ((await readFile(path, "utf8")) !== text)
            throw new PolicyFailure(409, "disk_changed");
          // Do not admit new dispatches while the on-disk commit is unresolved.
          suspend();
          try {
            await rename(temp, path);
            renamed = true;
            await parent.sync();
            const persisted = parseConfig(await readFile(path, "utf8"));
            if (!isDeepStrictEqual(persisted.policy, policy) || !isDeepStrictEqual(persisted.servers, config.servers))
              throw new PolicyFailure(503, "verification_failed");
            adopt(persisted.policy);
          } catch (error) {
            if (!renamed) adopt(config.policy);
            throw error;
          }
          if (current().version !== candidate.version || current().degraded)
            throw new PolicyFailure(503, "verification_failed");
          config = { ...config, policy };
          version = viewVersion(candidate.version);
        } finally {
          await parent.close();
          if (!renamed) await rm(temp, { force: true });
        }
      }
      return { version, allow: config.policy.allow, paused: config.policy.paused ?? [], servers };
    }, true);
  } catch (error) {
    if (error instanceof PolicyFailure) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EAGAIN" || code === "EWOULDBLOCK") throw new PolicyFailure(409, "managed_busy");
    throw new PolicyFailure(503, "verification_failed");
  }
}
