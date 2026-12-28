import { createHash } from "node:crypto";
import { oauthDefaultDirectory } from "./oauth-store-path.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyActiveMigration } from "./managed-transaction.js";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { configSchema, trustedOriginsSchema, type Config } from "./config.js";
import type { Discovery } from "./managed-sources.js";

const profilePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const oauthResource = z.url().refine((value) => {
  const url = new URL(value);
  return (
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  );
}, "OAuth resource must be HTTPS or loopback HTTP without credentials or fragment");
const mappingSchema = z
  .object({
    version: z.literal(1),
    upstreams: z.array(
      z
        .object({
          source: z.string().min(1),
          scope: z.array(z.string().min(1)).min(1),
          server: z.string().min(1),
          resource: oauthResource,
          profile: z.string().regex(profilePattern),
          trustedOrigins: trustedOriginsSchema,
        })
        .strict(),
    ),
  })
  .strict();

export type AuthConfig = z.infer<typeof mappingSchema>;
export type OAuthBinding = {
  source: string;
  scope: string[];
  server: string;
  resource: string;
  profile: string;
  trustedOrigins: string[];
  bindingScope: string;
};

/** Operator mapping only: no token material is representable in this schema. */
export function parseAuthConfig(text: string): AuthConfig {
  return mappingSchema.parse(parseYaml(text));
}

/**
 * Binds each mapping entry to exactly one discovered provider entry. Matching uses the source
 * realpath, the exact scope path, and the named server; the resource must equal the configured URL.
 */
export function resolveOAuthBindings(
  mapping: AuthConfig,
  discovery: Discovery,
): OAuthBinding[] {
  const targets = new Set<string>();
  const profiles = new Set<string>();
  return mapping.upstreams.map((entry) => {
    const target = JSON.stringify([entry.source, entry.scope, entry.server]);
    if (targets.has(target))
      throw new Error(`Duplicate OAuth mapping target: ${entry.server}`);
    targets.add(target);
    if (profiles.has(entry.profile))
      throw new Error(`Duplicate OAuth profile: ${entry.profile}`);
    profiles.add(entry.profile);

    const matches = discovery.sources
      .filter((source) => source.real === entry.source)
      .flatMap((source) =>
        source.scopes
          .filter(
            (scope) =>
              scope.path.length === entry.scope.length &&
              scope.path.every((part, i) => part === entry.scope[i]),
          )
          .map((scope) => ({ source, scope })),
      );
    if (matches.length !== 1)
      throw new Error(
        `OAuth mapping must match exactly one provider scope: ${entry.server}`,
      );
    const [{ source, scope }] = matches;

    if (!Object.hasOwn(scope.servers, entry.server))
      throw new Error(
        `OAuth mapping names no enabled upstream in scope: ${entry.server}`,
      );
    const spec = scope.servers[entry.server];
    if (spec.transport !== "http")
      throw new Error(`OAuth requires an HTTP upstream: ${entry.server}`);
    if (new URL(spec.url).href !== new URL(entry.resource).href)
      throw new Error(
        `OAuth resource does not match provider URL: ${entry.server}`,
      );
    if (
      Object.keys(spec.headers ?? {}).some(
        (name) => name.toLowerCase() === "authorization",
      )
    )
      throw new Error(
        `OAuth cannot be combined with a static Authorization header: ${entry.server}`,
      );

    // Provider and project scope identity; contains no path text or secret material.
    const bindingScope = `src:${createHash("sha256")
      .update(JSON.stringify([source.real, entry.scope]))
      .digest("hex")}`;
    return {
      source: source.real,
      scope: entry.scope,
      server: entry.server,
      resource: new URL(entry.resource).href,
      profile: entry.profile,
      trustedOrigins: entry.trustedOrigins,
      bindingScope,
    };
  });
}

/** Resolve against the original provider entry, or an exact previously validated mapping after cutover. */
export async function resolvePersistedOAuthBindings(
  mapping: AuthConfig,
  discovery: Discovery,
  managedDir: string,
  source?: string,
): Promise<OAuthBinding[]> {
  const selected = source
    ? {
        ...mapping,
        upstreams: mapping.upstreams.filter((entry) => entry.source === source),
      }
    : mapping;
  if (source && !selected.upstreams.length)
    throw new Error("OAuth selector has no matching source");
  try {
    return resolveOAuthBindings(selected, discovery);
  } catch (originalError) {
    let stored: AuthConfig;
    try {
      stored = parseAuthConfig(
        await readFile(join(managedDir, "oauth-bindings.yaml"), "utf8"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw originalError;
      throw error;
    }
    if (JSON.stringify(stored) !== JSON.stringify(mapping))
      throw new Error(
        "OAuth mapping differs from the validated managed binding",
      );
    await verifyActiveMigration(managedDir);
    for (const entry of selected.upstreams) {
      const sources = discovery.sources.filter(
        (source) => source.real === entry.source,
      );
      if (sources.length !== 1) throw originalError;
      const scopes = sources[0].scopes.filter(
        (scope) => JSON.stringify(scope.path) === JSON.stringify(entry.scope),
      );
      if (scopes.length !== 1 || Object.hasOwn(scopes[0].servers, entry.server))
        throw originalError;
      if (!Object.hasOwn(scopes[0].entries, "kz-codemode")) throw originalError;
    }
    return selected.upstreams.map((entry) => ({
      ...entry,
      resource: new URL(entry.resource).href,
      bindingScope: `src:${createHash("sha256")
        .update(JSON.stringify([entry.source, entry.scope]))
        .digest("hex")}`,
    }));
  }
}

/** Store directory for one binding: the managed runtime store, identical for setup, auth and gateway. */
export function storeForBinding(
  binding: OAuthBinding,
  home: string,
): {
  directory: string;
  resource: string;
  scope: string;
  profile: string;
  trustedOrigins: string[];
} {
  return {
    directory: oauthDefaultDirectory(home),
    resource: binding.resource,
    scope: binding.bindingScope,
    profile: binding.profile,
    trustedOrigins: binding.trustedOrigins,
  };
}

/** Returns a copy of one scope's servers with OAuth references set. Input is never mutated. */
export function applyOAuthBindings(
  servers: Config["servers"],
  bindings: OAuthBinding[],
): Config["servers"] {
  const next: Config["servers"] = { ...servers };
  for (const binding of bindings) {
    const spec = servers[binding.server];
    if (!spec || spec.transport !== "http")
      throw new Error(
        `OAuth binding does not match an HTTP upstream: ${binding.server}`,
      );
    next[binding.server] = {
      ...spec,
      oauth: {
        profile: binding.profile,
        scope: binding.bindingScope,
        trustedOrigins: binding.trustedOrigins,
      },
    };
  }
  return configSchema.parse({ servers: next }).servers;
}
