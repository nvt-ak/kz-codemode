import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import type { ManagedScope } from "./managed-policy.js";
import { setTimeout as delay } from "node:timers/promises";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { configSchema, parseConfig, trustedOriginsSchema } from "./config.js";
import { loginOAuth, openAuthorization } from "./oauth-login.js";
import { OAuthStore } from "./oauth.js";
import { oauthDefaultDirectory } from "./oauth-store-path.js";
import { withManagedLock } from "./managed-lock.js";
import { PolicyFailure } from "./managed-policy.js";
import { ensureRuntime } from "./managed-setup.js";
import { verifyRelease } from "./managed-release.js";
import { verifyActiveMigration } from "./managed-transaction.js";
import { createPolicySnapshot } from "./policy.js";

export type ConnectionLifecycle = {
  state: (dir: string) => Promise<"online" | "offline">;
  preflight: (dir: string) => Promise<void>;
  stop: (dir: string) => Promise<void>;
  start: (dir: string) => Promise<void>;
  verify: (dir: string) => Promise<void>;
};
async function control(dir: string, shutdown = false) {
  const runtime = JSON.parse(await readFile(join(dir, "desired.json"), "utf8"));
  return fetch(`http://127.0.0.1:${runtime.port}/_managed/${shutdown ? "shutdown" : "health"}`, {
    method: shutdown ? "POST" : "GET", redirect: "error",
    headers: { authorization: `Bearer ${runtime.token}` }, signal: AbortSignal.timeout(2000),
  });
}
const refused = (error: unknown) => error instanceof TypeError && (error.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED";
export const connectionLifecycle: ConnectionLifecycle = {
  async state(dir) {
    try {
      if ((await control(dir)).status !== 204) throw new Error("ownership");
      await connectionLifecycle.verify(dir);
      return "online";
    } catch (error) {
      if (refused(error)) return "offline";
      throw error;
    }
  },
  async preflight(dir) {
    const desired = JSON.parse(await readFile(join(dir, "desired.json"), "utf8"));
    await verifyRelease(desired.release, desired.releaseDigest, desired.nodeAbi);
    const gateway = await readFile(join(desired.release, "dist/gateway.js"), "utf8");
    if (!gateway.includes("X-KZ-Config-Version")) throw new PolicyFailure(409, "update_needed");
  },
  async stop(dir) {
    try { if ((await control(dir, true)).status !== 204) throw new Error("ownership"); }
    catch (error) { if (refused(error)) return; throw error; }
    for (let attempt = 0; attempt < 60; attempt++) {
      try { if ((await control(dir)).status !== 204) throw new Error("ownership"); }
      catch (error) { if (refused(error)) return; throw error; }
      await delay(50);
    }
    throw new Error("shutdown timeout");
  },
  start: ensureRuntime,
  async verify(dir) {
    const health = await control(dir);
    const config = parseConfig(await readFile(join(dir, "gateway.yaml"), "utf8"));
    if (health.status !== 204 ||
        health.headers.get("x-kz-config-version") !== createHash("sha256").update(JSON.stringify(config.servers)).digest("hex") ||
        health.headers.get("x-kz-policy-version") !== createPolicySnapshot(config.policy).version)
      throw new Error("configuration not applied");
  },
};
const changeSchema = z.object({
  version: z.string().regex(/^[a-f0-9]{64}$/),
  operation: z.enum(["add", "edit", "delete"]),
  name: z.string().min(1).max(160).refine(value => !/[\u0000-\u001f\u007f]/.test(value) && !["__proto__", "prototype", "constructor"].includes(value)),
  transport: z.enum(["http", "stdio"]).optional(),
  url: z.string().optional(), command: z.string().optional(),
  args: z.array(z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(), env: z.record(z.string(), z.string()).optional(),
  authentication: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("none") }).strict(),
    z.object({ mode: z.literal("headers") }).strict(),
    z.object({ mode: z.literal("oauth"), trustedOrigins: trustedOriginsSchema }).strict(),
  ]).optional(),
}).strict();
type Change = z.infer<typeof changeSchema>;
export async function readConnectionRequest(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json") throw new PolicyFailure(415, "invalid_request");
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 65536) { req.resume(); throw new PolicyFailure(413, "request_too_large"); }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks, size).toString("utf8")); }
  catch { throw new PolicyFailure(400, "invalid_request"); }
}
async function snapshot(scope: ManagedScope) {
  const path = join(scope.dir, "gateway.yaml");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new PolicyFailure(409, "disk_changed");
  const [text, desired] = await Promise.all([readFile(path, "utf8"), readFile(join(scope.dir, "desired.json"), "utf8")]);
  return { text, config: parseConfig(text), version: createHash("sha256").update(text).update(desired).digest("hex") };
}
export async function connectionInventory(scope: ManagedScope) {
  const saved = await snapshot(scope);
  return { version: saved.version, servers: Object.entries(saved.config.servers).map(([name, spec]) => ({
    name, transport: spec.transport,
    endpoint: spec.transport === "http" ? new URL(spec.url).origin : "Local process",
    paused: saved.config.policy.paused?.includes(name) ?? false,
    grants: saved.config.policy.allow.filter(entry => entry.server === name).length,
  })) };
}
function candidate(text: string, change: Change, id: string) {
  const doc = parse(text);
  const servers = new Map<string, unknown>(Object.entries(doc.servers ?? {}));
  const exists = servers.has(change.name);
  if ((change.operation === "add") === exists) throw new PolicyFailure(409, "connection_changed");
  if (change.operation === "delete") {
    servers.delete(change.name);
    doc.policy ??= { allow: [] };
    doc.policy.allow = (doc.policy.allow ?? []).filter((entry: { server: string }) => entry.server !== change.name);
    doc.policy.paused = (doc.policy.paused ?? []).filter((name: string) => name !== change.name);
  } else {
    const previous = exists ? servers.get(change.name) as Record<string, unknown> : {};
    if (exists && change.transport && change.transport !== previous.transport) throw new PolicyFailure(400, "invalid_request");
    const { version: _, operation: __, name: ___, authentication, ...patch } = change;
    const spec: Record<string, unknown> = { ...previous, ...patch };
    if (authentication) {
      if (spec.transport !== "http" || (authentication.mode !== "headers" && patch.headers !== undefined))
        throw new PolicyFailure(400, "invalid_request");
      delete spec.oauth;
      if (authentication.mode !== "headers") delete spec.headers;
      if (authentication.mode === "oauth") {
        spec.oauth = { profile: "manager", scope: `manager:${id}`, trustedOrigins: authentication.trustedOrigins };
      }
    } else if (previous.oauth && patch.url !== undefined && patch.url !== previous.url) {
      throw new PolicyFailure(400, "oauth_login_required");
    }
    servers.set(change.name, spec);
  }
  doc.servers = Object.fromEntries(servers);
  const config = configSchema.parse(doc);
  const spec = config.servers[change.name];
  if (change.authentication?.mode === "oauth" && spec?.transport === "http" && spec.oauth) {
    const url = new URL(spec.url);
    if (url.username || url.password || url.hash || (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
      throw new PolicyFailure(400, "invalid_request");
    return { text: stringify(doc), oauth: { resource: spec.url, ...spec.oauth } };
  }
  return { text: stringify(doc) };
}
async function replace(dir: string, text: string) {
  const path = join(dir, `.manager-${randomUUID()}.tmp`);
  const handle = await open(path, "wx", 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  try {
    await rename(path, join(dir, "gateway.yaml"));
    const parent = await open(dir, "r"); try { await parent.sync(); } finally { await parent.close(); }
  } finally { await rm(path, { force: true }); }
}
export function connectionChanges(root: string, lifecycle = connectionLifecycle, oauth = {
  directory: oauthDefaultDirectory(), authorize: openAuthorization,
}) {
  type Preview = { scope: string; change: Change; timer: NodeJS.Timeout; login?: AbortController; store?: OAuthStore };
  const previews = new Map<string, Preview>();
  const take = (id: string, preview: Preview) => {
    previews.delete(id);
    clearTimeout(preview.timer);
  };
  const discard = async (id: string, preview: Preview) => {
    take(id, preview);
    preview.login?.abort();
    await preview.store?.logout();
  };
  return async (scope: ManagedScope, input: unknown, action: boolean | "authorize" | "cancel", signal?: AbortSignal) => {
    if (action === false) {
      const parsed = changeSchema.safeParse(input);
      if (!parsed.success) throw new PolicyFailure(400, "invalid_request");
      const saved = await snapshot(scope);
      if (saved.version !== parsed.data.version) throw new PolicyFailure(409, "disk_changed");
      const id = randomUUID();
      let requiresOAuth: boolean;
      try { requiresOAuth = !!candidate(saved.text, parsed.data, id).oauth; } catch (error) {
        if (error instanceof PolicyFailure) throw error;
        throw new PolicyFailure(400, "invalid_request");
      }
      if (previews.size >= 32) throw new PolicyFailure(409, "too_many_previews");
      const preview: Preview = { scope: scope.id, change: parsed.data, timer: setTimeout(() => {
        void discard(id, preview).catch(() => {});
      }, 300000).unref() };
      previews.set(id, preview);
      return { preview: id, operation: parsed.data.operation, name: parsed.data.name, scope: scope.label, requiresOAuth,
        fields: Object.keys(parsed.data).filter(key => !["version", "name", "operation"].includes(key)),
        restart: "Only this scope will restart. Failed activation restores the previous configuration and runtime." };
    }
    const result = z.object({ preview: z.uuid() }).strict().safeParse(input);
    if (!result.success) throw new PolicyFailure(400, "invalid_request");
    const id = result.data.preview;
    const preview = previews.get(id);
    if (!preview || preview.scope !== scope.id) throw new PolicyFailure(409, "preview_expired");
    if (action === "cancel") {
      await discard(id, preview);
      return { cancelled: true };
    }
    if (preview.login) throw new PolicyFailure(409, "oauth_in_progress");
    if (action === "authorize") {
      if (preview.change.authentication?.mode !== "oauth" || preview.store) throw new PolicyFailure(400, "invalid_request");
      const login = new AbortController();
      preview.login = login;
      const abort = signal ? AbortSignal.any([signal, login.signal]) : login.signal;
      let store: OAuthStore | undefined;
      try {
        const saved = await snapshot(scope);
        if (saved.version !== preview.change.version) throw new PolicyFailure(409, "disk_changed");
        const binding = candidate(saved.text, preview.change, id).oauth!;
        abort.throwIfAborted();
        store = await OAuthStore.open(oauth.directory, binding.resource, binding.scope, binding.profile, binding.trustedOrigins);
        await loginOAuth(store, binding.resource, { trustedOrigins: binding.trustedOrigins, authorize: oauth.authorize, signal: abort });
        abort.throwIfAborted();
        preview.store = store;
        return { authorized: true };
      } catch (error) {
        await store?.logout();
        if (error instanceof PolicyFailure) throw error;
        throw new PolicyFailure(422, "oauth_login_failed");
      } finally {
        delete preview.login;
      }
    }
    if (preview.change.authentication?.mode === "oauth" && !preview.store) throw new PolicyFailure(409, "oauth_login_required");
    take(id, preview);
    try {
      return await withManagedLock(root, "migration.lock", async () => {
        try { await verifyActiveMigration(root); } catch { throw new PolicyFailure(409, "migration_changed"); }
        const saved = await snapshot(scope);
        if (saved.version !== preview.change.version) throw new PolicyFailure(409, "disk_changed");
        const next = candidate(saved.text, preview.change, id).text;
        await lifecycle.preflight(scope.dir);
        const prior = await lifecycle.state(scope.dir);
        let written = false;
        try {
          // Shutdown may be accepted even if its response or subsequent polling fails.
          await lifecycle.stop(scope.dir);
          written = true;
          await replace(scope.dir, next);
          await lifecycle.start(scope.dir);
          await lifecycle.verify(scope.dir);
          return { applied: true };
        } catch {
          try {
            // A healthy listener may still have an acknowledged shutdown pending.
            // Require confirmed stop before restoring; uncertainty is restore_failed.
            await lifecycle.stop(scope.dir);
            if (written) await replace(scope.dir, saved.text);
            if (prior === "online") {
              await lifecycle.start(scope.dir);
              await lifecycle.verify(scope.dir);
            } else if (await lifecycle.state(scope.dir) !== "offline") {
              throw new Error("previous offline state not restored");
            }
          } catch { throw new PolicyFailure(503, "restore_failed"); }
          throw new PolicyFailure(503, "activation_failed_restored");
        }
      }, true);
    } catch (error) {
      // An unverified restoration may still be running the candidate.
      if (!(error instanceof PolicyFailure && error.code === "restore_failed")) await preview.store?.logout();
      if (error instanceof PolicyFailure) throw error;
      if (["EAGAIN", "EWOULDBLOCK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new PolicyFailure(409, "managed_busy");
      throw new PolicyFailure(503, "verification_failed");
    }
  };
}
