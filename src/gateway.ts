import { createServer } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { OAuthStore } from "./oauth.js";
import { oauthDefaultDirectory } from "./oauth-store-path.js";
import { gatewayOAuth } from "./oauth-gateway.js";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { childEnvironment } from "./upstream-catalog.js";
import { Server } from "@modelcontextprotocol/server";
import {
  NodeStreamableHTTPServerTransport,
  localhostHostValidation,
  localhostOriginValidation,
} from "@modelcontextprotocol/node";
import { configSchema, type ConfigInput } from "./config.js";
import { createPolicySnapshot } from "./policy.js";
import { authorized, managedPolicyPath, managePolicy, PolicyFailure, readPolicyRequest, sendJson, type PolicyRuntime } from "./managed-policy.js";
import { dispatchUpstream } from "./upstream.js";
import { ContainerRuntime } from "./execution/container-runtime.js";
import { ContainerLifecycle } from "./execution/container-lifecycle.js";
import { verifyIsolationProfileGate } from "./execution/profile-gate.js";
import type { Quotas } from "./execution/types.js";
import type { ExecutionDependencies } from "./execution/runner.js";
import {
  EXECUTE_TOOL_DEFINITION,
  handleExecuteToolCall,
  type ExecuteGateState,
} from "./execution/execute-api.js";

type Tool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
type Limits = { idleTimeoutMs?: number; maxTotalTimeoutMs?: number };
type Entry = {
  name: string;
  original: Tool;
  client: Client;
  server: string;
  limits: Limits;
};
const limitsFor = (spec: Limits) => ({
  timeout: spec.idleTimeoutMs ?? 60_000,
  maxTotalTimeout: spec.maxTotalTimeoutMs ?? 300_000,
});
function requestDeadline(signal: AbortSignal | undefined, ms: number) {
  const deadline = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
const publicName = (server: string, tool: string) =>
  `t_${createHash("sha256")
    .update(JSON.stringify([server, tool]))
    .digest("hex")}`;

export type GatewayOptions = Readonly<{
  /** Managed listeners expose only search and execute. */
  managed?: boolean;
  /** Private OAuth credential directory; required for managed runtimes, derived from the managed directory. */
  oauthDirectory?: string;
  managedToken?: string;
  managedControl?: Readonly<{
    token: string;
    shutdown: () => void;
    policy?: { dir: string; runtime: PolicyRuntime };
  }>;
  /** @internal Uses the runner's existing deterministic test seam. */
  executionDependencies?: ExecutionDependencies;
  sandbox?: Readonly<{
    image: string;
    expectedImageId?: string;
    verifyGate?: typeof verifyIsolationProfileGate;
    // Read-only stale-container discovery at startup (injectable for tests).
    // Discovered containers from prior instances are reported, never deleted.
    discoverOrphans?: () => Promise<readonly string[]>;
    quotas?: Quotas;
    timeoutMs?: number;
    memoryLimitBytes?: number;
  }>;
}>;

export async function startGateway(
  input: ConfigInput,
  port = 20219,
  options?: GatewayOptions,
) {
  const config = configSchema.parse(input);
  let snapshot = createPolicySnapshot(config.policy);
  let degraded = false;
  let revision = 0;
  const policyStatus = () => ({
    state: degraded ? "degraded" : "healthy",
    version: snapshot.version,
  });
  const decision = (entry: Entry) =>
    degraded
      ? { allowed: false, reason: "policy_degraded", version: snapshot.version }
      : snapshot.evaluate(entry.server, entry.original.name);
  async function reloadPolicy(load: () => Promise<unknown>) {
    const current = ++revision;
    try {
      const candidate = createPolicySnapshot(
        configSchema.parse(await load()).policy,
      );
      if (current === revision) {
        snapshot = candidate;
        degraded = false;
      }
    } catch {
      if (current === revision) degraded = true;
    }
    return policyStatus();
  }
  const clients: Client[] = [];
  const containerRuntime = new ContainerRuntime();
  let executeGate: ExecuteGateState = {
    approved: false,
    reason: "Sandbox image is not configured; execute is disabled",
  };
  if (options?.sandbox) {
    const verify = options.sandbox.verifyGate ?? verifyIsolationProfileGate;
    const gateResult = await verify({
      image: options.sandbox.image,
      expectedImageId: options.sandbox.expectedImageId,
    });
    if (gateResult.approved) {
      let orphanedSandboxContainers: readonly string[] | undefined;
      try {
        const discover =
          options.sandbox.discoverOrphans ??
          (async () => new ContainerLifecycle().discover());
        const discovered = await discover();
        if (discovered.length > 0)
          orphanedSandboxContainers = [...discovered];
      } catch {
        // Reporting only: a failed discovery must not change the gate
        // decision already made by the live profile probe.
      }
      executeGate = {
        approved: true,
        image: gateResult.imageId,
        expectedImageId: gateResult.imageId,
        ...(orphanedSandboxContainers
          ? { orphanedSandboxContainers }
          : {}),
      };
    } else {
      executeGate = { approved: false, reason: gateResult.reason };
    }
  }
  if (options?.managed && !executeGate.approved)
    throw new Error("Managed gateway requires an approved sandbox");
  const downstream = new Set<Server>();
  let entries = new Map<string, Entry>();
  let refreshing = false;
  let refreshRequested = false;
  const sources: { name: string; client: Client; limits: Limits }[] = [];
  async function refresh() {
    const next = new Map<string, Entry>();
    for (const source of sources) {
      let cursor: string | undefined;
      const seen = new Set<string>();
      let pages = 0;
      do {
        if (++pages > 1000)
          throw new Error("Upstream pagination limit exceeded");
        const page = await source.client.listTools(
          cursor ? { cursor } : undefined,
          {
            cacheMode: "bypass",
            ...limitsFor(source.limits),
            signal: requestDeadline(
              undefined,
              limitsFor(source.limits).maxTotalTimeout,
            ),
          },
        );
        for (const original of page.tools) {
          const name = publicName(source.name, original.name);
          if (next.has(name))
            throw new Error(`Duplicate upstream tool name from ${source.name}`);
          next.set(name, {
            name,
            original,
            client: source.client,
            server: source.name,
            limits: source.limits,
          });
        }
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor))
          throw new Error("Upstream pagination cursor repeated");
        if (cursor) seen.add(cursor);
      } while (cursor);
    }
    entries = next;
    await Promise.allSettled(
      [...downstream].map((server) => server.sendToolListChanged()),
    );
  }
  try {
    for (const [name, spec] of Object.entries(config.servers)) {
      if (spec.transport === "http") {
        const url = new URL(spec.url);
        if (
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
          Number(url.port || (url.protocol === "https:" ? 443 : 80)) === port
        )
          throw new Error("Gateway self-connection is not allowed");
      } else if (/(^|[\\/])kz-codemode(?:\.js)?$/.test(spec.command))
        throw new Error("Gateway self-connection is not allowed");
      const oauth = spec.transport === "http" && spec.oauth
        ? await gatewayOAuth(await OAuthStore.open(options?.oauthDirectory ?? oauthDefaultDirectory(), spec.url, spec.oauth.scope, spec.oauth.profile, spec.oauth.trustedOrigins), spec.url, { trustedOrigins: spec.oauth.trustedOrigins })
        : undefined;
      const client = new Client({ name: "kz-codemode", version: "0.1.0" });
      clients.push(client);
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
      await client.connect(transport);
      sources.push({
        name,
        client,
        limits: {
          idleTimeoutMs: spec.idleTimeoutMs,
          maxTotalTimeoutMs: spec.maxTotalTimeoutMs,
        },
      });
      client.setNotificationHandler("notifications/tools/list_changed", () => {
        refreshRequested = true;
        if (!refreshing) {
          refreshing = true;
          void (async () => {
            try {
              while (refreshRequested) {
                refreshRequested = false;
                try {
                  await refresh();
                } catch {
                  console.error(
                    "Tool refresh failed; retaining previous snapshot",
                  );
                }
              }
            } finally {
              refreshing = false;
            }
          })();
        }
      });
    }
    await refresh();
  } catch (error) {
    await Promise.allSettled(clients.map((client) => client.close()));
    throw error;
  }
  const sessions = new Map<
    string,
    {
      transport: NodeStreamableHTTPServerTransport;
      mode: string;
      server: Server;
    }
  >();
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const http = createServer(async (req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    const url = new URL(req.url ?? "/", "http://localhost");
    if ((url.pathname === "/_managed/shutdown" || url.pathname === "/_managed/health") && options?.managedControl) {
      if (req.headers.authorization !== `Bearer ${options.managedControl.token}` ||
          (url.pathname === "/_managed/shutdown" ? req.method !== "POST" : req.method !== "GET")) {
        res.writeHead(403).end();
        return;
      }
      if (url.pathname === "/_managed/health" && !degraded) {
        res.setHeader("X-KZ-Policy-Version", snapshot.version);
        res.setHeader("X-KZ-Config-Version", createHash("sha256").update(JSON.stringify(config.servers)).digest("hex"));
      }
      res.writeHead(204).end();
      if (url.pathname === "/_managed/shutdown") options.managedControl.shutdown();
      return;
    }
    const admin = options?.managedControl;
    if (url.pathname === managedPolicyPath && admin?.policy) {
      const address = http.address();
      if (!address || typeof address === "string" || req.headers.host !== `127.0.0.1:${address.port}` ||
          req.headers.origin !== undefined || !authorized(req, admin.token)) {
        sendJson(res, 403, { code: "forbidden" });
        return;
      }
      if (url.search || (req.method !== "GET" && req.method !== "PUT")) {
        sendJson(res, 405, { code: "invalid_request" });
        return;
      }
      try {
        const request = req.method === "PUT" ? await readPolicyRequest(req) : undefined;
        const view = await managePolicy({
          ...admin.policy,
          request,
          bootConfig: config,
          current: () => ({ degraded, version: snapshot.version }),
          catalog: () => {
            const servers = new Map(Object.keys(config.servers).map((name) => [name, { name, tools: [] as { name: string; grantable: boolean }[] }]));
            for (const entry of entries.values()) {
              const name = entry.original.name;
              servers.get(entry.server)?.tools.push({ name, grantable: !!name && !name.includes("*") && !entry.server.includes("*") });
            }
            return [...servers.values()];
          },
          suspend: () => { ++revision; degraded = true; },
          adopt: (policy) => { snapshot = createPolicySnapshot(policy); degraded = false; },
        });
        sendJson(res, 200, view);
        if (request)
          void Promise.allSettled([...downstream].map((server) => server.sendToolListChanged()));
      } catch (error) {
        if (error instanceof PolicyFailure) sendJson(res, error.status, { code: error.code });
        else sendJson(res, 503, { code: "verification_failed" });
      }
      return;
    }
    if (url.pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (options?.managedToken && req.headers.authorization !== `Bearer ${options.managedToken}`) {
      res.writeHead(401).end();
      return;
    }
    if (options?.managed && url.searchParams.getAll("codemode").includes("false")) {
      res.writeHead(403).end();
      return;
    }
    const mode =
      url.searchParams.get("codemode") === "false" ? "native" : "discovery";
    const id = req.headers["mcp-session-id"];
    if (Array.isArray(id)) {
      res.writeHead(400).end();
      return;
    }
    let session = id ? sessions.get(id) : undefined;
    let provisional = false;
    if (id && (!session || session.mode !== mode)) {
      res.writeHead(404).end();
      return;
    }
    if (!session) {
      if (req.method !== "POST") {
        res.writeHead(400).end();
        return;
      }
      const server = new Server(
        { name: "kz-codemode", version: "0.1.0" },
        { capabilities: { tools: { listChanged: true } } },
      );
      server.setRequestHandler("tools/list", async () => ({
        tools:
          mode === "native"
            ? [...entries.values()].map((entry) => ({
                ...entry.original,
                name: entry.name,
              }))
            : ([
                {
                  name: "search",
                  description: "Search available upstream tools",
                  inputSchema: {
                    type: "object" as const,
                    properties: options?.managed
                      ? { query: { type: "string" }, server: { type: "string" }, tool: { type: "string" } }
                      : { query: { type: "string" } },
                    ...(options?.managed ? {} : { required: ["query"] }),
                  },
                },
                ...(!options?.managed ? [{
                  name: "describe",
                  description: "Describe one upstream tool",
                  inputSchema: {
                    type: "object" as const,
                    properties: { name: { type: "string" } },
                    required: ["name"],
                  },
                }] : []),
                ...(executeGate.approved
                  ? [EXECUTE_TOOL_DEFINITION as unknown as Tool]
                  : []),
              ] as Tool[]),
      }));
      server.setRequestHandler("tools/call", async (request, context) => {
        const { name, arguments: args } = request.params;
        if (mode === "native") {
          const entry = entries.get(name);
          if (!entry) throw new Error("Unknown tool");
          if (!decision(entry).allowed) throw new Error("Policy denied");
          const meta = context.mcpReq._meta ?? request.params._meta;
          const token = meta?.progressToken;
          try {
            const res = await dispatchUpstream({
              entry,
              args,
              signal: context.mcpReq.signal,
              meta,
              progressToken: token,
              onProgress: (progress) => {
                if (token !== undefined) {
                  void context.mcpReq
                    .notify({
                      method: "notifications/progress",
                      params: { ...progress, progressToken: token },
                    })
                    .catch(() => {});
                }
              },
              isExecutionMode: false,
            });
            return res.result as unknown as Awaited<
              ReturnType<Client["callTool"]>
            >;
          } catch {
            throw new Error("Upstream tool call failed");
          }
        }
        if (options?.managed && name === "search") {
          const exact = typeof args?.server === "string" && typeof args?.tool === "string";
          if (!exact && typeof args?.query !== "string") throw new Error("Provide query or server and tool");
          const query = typeof args?.query === "string" ? args.query.toLowerCase() : "";
          const result = [...entries.values()].filter((entry) => exact
            ? entry.server === args?.server && entry.original.name === args?.tool
            : `${entry.server} ${entry.original.name} ${entry.original.description ?? ""}`.toLowerCase().includes(query)
          ).slice(0, 100).map((entry) => ({
            server: entry.server, originalName: entry.original.name,
            toolRef: { server: entry.server, tool: entry.original.name },
            description: entry.original.description,
            ...(exact ? { inputSchema: entry.original.inputSchema, outputSchema: entry.original.outputSchema } : {}),
            permission: decision(entry),
          }));
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        }
        if (name === "search" && typeof args?.query === "string") {
          const query = args.query.toLowerCase();
          const result = [...entries.values()]
            .filter((entry) =>
              `${entry.server} ${entry.original.name} ${entry.original.description ?? ""}`
                .toLowerCase()
                .includes(query),
            )
            .map((entry) => ({
              name: entry.name,
              server: entry.server,
              originalName: entry.original.name,
              toolRef: { server: entry.server, tool: entry.original.name },
              description: entry.original.description,
              permission: decision(entry),
            }));
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        }
        if (!options?.managed && name === "describe" && typeof args?.name === "string") {
          const entry = entries.get(args.name);
          if (!entry) throw new Error("Unknown tool");
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  name: entry.name,
                  server: entry.server,
                  toolRef: { server: entry.server, tool: entry.original.name },
                  tool: entry.original,
                  permission: decision(entry),
                }),
              },
            ],
          };
        }
        if (name === "execute") {
          const execRes = await handleExecuteToolCall({
            args,
            policy: () => ({ degraded, snapshot }),
            resolveTool: (server, tool) => {
              const entry = entries.get(publicName(server, tool));
              return entry?.server === server && entry.original.name === tool
                ? entry
                : undefined;
            },
            executionDependencies: options?.executionDependencies,
            runtime: containerRuntime,
            gate: executeGate,
            signal: context.mcpReq.signal,
            quotas: options?.sandbox?.quotas,
            timeoutMs: options?.sandbox?.timeoutMs,
            memoryLimitBytes: options?.sandbox?.memoryLimitBytes,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(execRes) }],
            isError: execRes.status !== "succeeded",
          };
        }
        throw new Error("Unknown tool or invalid arguments");
      });
      const transport: NodeStreamableHTTPServerTransport =
        new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (sessionId): void => {
            sessions.set(sessionId, { transport, mode, server });
            downstream.add(server);
          },
          onsessionclosed: (sessionId) => {
            sessions.delete(sessionId);
            downstream.delete(server);
          },
        });
      await server.connect(transport);
      session = { transport, mode, server };
      provisional = true;
    }
    try {
      await session.transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    } finally {
      if (provisional && !session.transport.sessionId)
        await session.server.close();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(port, "127.0.0.1", resolve);
    });
  } catch (error) {
    await Promise.allSettled(clients.map((client) => client.close()));
    throw error;
  }

  return {
    http,
    reloadPolicy,
    policyStatus,
    isolationStatus: () => executeGate,
    async close() {
      await containerRuntime.closeAll().catch(() => {
        console.error(
          "Container cleanup incomplete; any remaining labeled sandbox containers will be reported at next startup",
        );
      });
      await Promise.allSettled(
        [...sessions.values()].map((s) => s.transport.close()),
      );
      await Promise.allSettled(clients.map((client) => client.close()));
      await new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
