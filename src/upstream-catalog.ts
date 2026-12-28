import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  DEFAULT_INHERITED_ENV_VARS,
} from "@modelcontextprotocol/client/stdio";
import { OAuthStore } from "./oauth.js";
import { gatewayOAuth } from "./oauth-gateway.js";
import { oauthDefaultDirectory } from "./oauth-store-path.js";
import type { Config } from "./config.js";

type Spec = Config["servers"][string];
export type CatalogTool = Awaited<
  ReturnType<Client["listTools"]>
>["tools"][number];
export function childEnvironment(spec: {
  inheritEnv?: string[];
  env?: Record<string, string>;
}) {
  const env: Record<string, string | undefined> = Object.fromEntries(
    DEFAULT_INHERITED_ENV_VARS.map((key) => [key, undefined]),
  );
  for (const key of ["PATH", ...(spec.inheritEnv ?? [])])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, ...spec.env } as Record<string, string>;
}
export async function connectCatalog(
  spec: Spec,
  signal: AbortSignal,
  timeoutMs?: number,
): Promise<Client> {
  const client = new Client({ name: "kz-codemode", version: "0.1.0" });
  try {
    if (signal.aborted) throw new Error("Discovery cancelled");
    const oauth =
      spec.transport === "http" && spec.oauth
        ? await gatewayOAuth(
            await OAuthStore.open(
              oauthDefaultDirectory(),
              spec.url,
              spec.oauth.scope,
              spec.oauth.profile,
              spec.oauth.trustedOrigins,
            ),
            spec.url,
            { trustedOrigins: spec.oauth.trustedOrigins },
          )
        : undefined;
    const transport =
      spec.transport === "stdio"
        ? new StdioClientTransport({
            command: spec.command,
            args: spec.args,
            env: childEnvironment(spec),
            stderr: "ignore",
          })
        : new StreamableHTTPClientTransport(new URL(spec.url), {
            requestInit: { headers: spec.headers },
            ...(oauth ?? {}),
          });
    if (signal.aborted) throw new Error("Discovery cancelled");
    await client.connect(transport, {
      signal,
      ...(timeoutMs === undefined
        ? {}
        : { timeout: timeoutMs, maxTotalTimeout: timeoutMs }),
    });
    return client;
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}
export async function listCatalog(
  client: Client,
  spec: Spec,
  signal: AbortSignal,
  deadline?: number,
): Promise<CatalogTool[]> {
  const tools: CatalogTool[] = [];
  const seen = new Set<string>();
  const names = new Set<string>();
  let cursor: string | undefined;
  do {
    if (seen.size >= 1000)
      throw new Error("Upstream pagination limit exceeded");
    const remaining =
      deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
    const page = await client.request(
      { method: "tools/list", ...(cursor ? { params: { cursor } } : {}) },
      {
        timeout: remaining ?? spec.idleTimeoutMs ?? 60_000,
        maxTotalTimeout: remaining ?? spec.maxTotalTimeoutMs ?? 300_000,
        signal,
      },
    );
    for (const tool of page.tools) {
      if (tools.length >= 10000)
        throw new Error("Upstream catalog limit exceeded");
      if (names.has(tool.name)) throw new Error("Duplicate upstream tool name");
      names.add(tool.name);
      tools.push(tool);
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor))
      throw new Error("Upstream pagination cursor repeated");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return tools;
}
