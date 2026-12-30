import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, platform } from "node:os";
import { readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { pickScopes, type PickerSelections } from "./managed-picker.js";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import * as TOML from "@iarna/toml";
import { stringify as yaml } from "yaml";
import { loadConfig, type Config } from "./config.js";
import { startGateway } from "./gateway.js";
import { createPolicySnapshot } from "./policy.js";
import { verifyIsolationProfileGate } from "./execution/profile-gate.js";
import {
  inventorySources,
  DiscoveryError,
  type Discovery,
  type Source,
} from "./managed-sources.js";
import {
  applyOAuthBindings,
  parseAuthConfig,
  resolveOAuthBindings,
  resolvePersistedOAuthBindings,
  storeForBinding,
  type AuthConfig,
  type OAuthBinding,
} from "./oauth-resolver.js";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";
import { oauthDefaultDirectory } from "./oauth-store-path.js";
import { installRelease, verifyRelease } from "./managed-release.js";
import { planInstructions } from "./managed-instructions.js";
import { withManagedLock } from "./managed-lock.js";
import { ManagedError, cleanupWarning, probeError, stage, stageError } from "./managed-error.js";
import {
  applyMigration,
  acceptClientMetadata,
  readMigrationServers,
  type MigrationServers,
  migrationState,
  recoverPreparingMigration,
  rollbackMigration,
  verifyActiveMigration,
  verifyMigrationSelection,
  withMigrationLock,
  type MigrationEntry,
} from "./managed-transaction.js";

type Approval = { server: string; tool: string };
export type SetupOptions = {
  home: string;
  dir: string;
  projects: string[];
  sources?: string[];
  migrateServers?: ServerSelector[];
  approvals: Approval[];
  port: number;
  discoveryTimeoutMs?: number;
  dryRun: boolean;
  force?: boolean;
  acknowledgeWriters: boolean;
  providerToken?: string;
  controlToken?: string;
  readProbe?: {
    server: string;
    tool: string;
    arguments: Record<string, unknown>;
  };
  readProbes: {
    server: string;
    tool: string;
    arguments: Record<string, unknown>;
  }[];
  authConfig?: string;
};
type Runtime = {
  version: 1;
  image: string;
  imageId: string;
  port: number;
  pid: number;
  token: string;
  providerToken?: string;
  release?: string;
  releaseDigest?: string;
  generation?: string;
  nodeAbi?: string;
};
type ScopePlan = {
  dir: string;
  port: number;
  providerToken: string;
  controlToken: string;
  config: Config;
  readProbe?: SetupOptions["readProbe"];
  label: string;
};
type SetupSeam = {
  prepare: (config: Config, options: SetupOptions) => Promise<Runtime>;
  stop: (runtime: Runtime) => Promise<void>;
  ensure?: (dir: string) => Promise<void>;
  check?: (dir: string) => Promise<void>;
  beforeCompare?: (index: number) => Promise<void>;
  replace?: typeof rename;
};
const image = "kz-codemode-sandbox:managed";
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function writeDurable(path: string, data: string) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
  const parent = await open(dirname(path), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

export function managedDirectory(home = homedir()): string {
  return join(home, ".kz-codemode");
}

export function assertManagedStorage(home = homedir()): void {
  const directory = managedDirectory(home);
  const legacy = new Set([
    join(home, "Library/Application Support/kz-codemode"),
    join(home, ".config", "kz-codemode"),
    ...(process.env.XDG_CONFIG_HOME
      ? [join(process.env.XDG_CONFIG_HOME, "kz-codemode")]
      : []),
  ]);
  legacy.delete(directory);
  for (const path of legacy) {
    try {
      if (readdirSync(path).length)
        throw new ManagedError(
          "Legacy managed storage detected. Use the previous CLI to rollback the old installation, then archive its managed directory outside the legacy location and run setup with this CLI. Do not move managed files directly: they contain absolute paths. New storage is ~/.kz-codemode. No migration was performed.",
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
type ServerIdentity = [source: string, scope: string[], server: string];
type ServerSelector = string | ServerIdentity;
const safeSelectorText = (value: string) => value.replace(
  /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
  (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
);

function parseServerSelector(value: string): ServerSelector {
  if (!value.startsWith("[")) return value;
  let selector: unknown;
  try { selector = JSON.parse(value); } catch { /* reported below */ }
  if (
    !Array.isArray(selector) || selector.length !== 3 ||
    typeof selector[0] !== "string" || !selector[0] ||
    !Array.isArray(selector[1]) || !selector[1].length ||
    selector[1].some((part: unknown) => typeof part !== "string") ||
    typeof selector[2] !== "string" || !selector[2]
  ) throw new ManagedError('Expected --migrate-server NAME or JSON ["SOURCE",["SCOPE"],"NAME"]');
  return selector as ServerIdentity;
}

function parseApproval(value: string): Approval {
  const colon = value.indexOf(":");
  if (colon < 1 || colon === value.length - 1 || value.includes("*"))
    throw new ManagedError(
      "--allow-read requires SERVER:TOOL, without wildcards",
    );
  return { server: value.slice(0, colon), tool: value.slice(colon + 1) };
}
export function parseSetupArguments(
  args: string[],
  home = homedir(),
): SetupOptions {
  const result: SetupOptions = {
    home,
    dir: managedDirectory(home),
    projects: [],
    sources: [],
    approvals: [],
    port: 20219,
    dryRun: false,
    acknowledgeWriters: false,
    readProbes: [],
  };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--dry-run") {
      if (result.dryRun) throw new ManagedError("Duplicate --dry-run");
      result.dryRun = true;
      continue;
    }
    if (key === "--force") {
      if (result.force) throw new ManagedError("Duplicate --force");
      result.force = true;
      continue;
    }
    if (key === "--acknowledge-closed-writers") {
      result.acknowledgeWriters = true;
      continue;
    }
    if (
      ![
        "--project",
        "--source",
        "--migrate-server",
        "--allow-read",
        "--port",
        "--read-probe",
        "--auth-config",
        "--discovery-timeout-ms",
      ].includes(key) ||
      !args[i + 1] ||
      args[i + 1].startsWith("--")
    )
      throw new ManagedError("Invalid setup option");
    const value = args[++i];
    if (key === "--project") result.projects.push(resolve(value));
    if (key === "--source") result.sources!.push(resolve(value));
    if (key === "--migrate-server")
      (result.migrateServers ??= []).push(parseServerSelector(value));
    if (key === "--auth-config") {
      if (result.authConfig) throw new ManagedError("Duplicate --auth-config");
      result.authConfig = resolve(value);
    }
    if (key === "--allow-read") result.approvals.push(parseApproval(value));
    if (key === "--read-probe") {
      const probe: unknown = JSON.parse(value);
      if (!probe || typeof probe !== "object" || Array.isArray(probe))
        throw new ManagedError("Invalid read probe");
      const item = probe as Record<string, unknown>;
      if (
        Object.keys(item).some(
          (name) => !["server", "tool", "arguments"].includes(name),
        ) ||
        typeof item.server !== "string" ||
        typeof item.tool !== "string" ||
        !item.arguments ||
        typeof item.arguments !== "object" ||
        Array.isArray(item.arguments)
      )
        throw new ManagedError("Invalid read probe");
      result.readProbes.push({
        server: item.server,
        tool: item.tool,
        arguments: item.arguments as Record<string, unknown>,
      });
    }
    if (key === "--discovery-timeout-ms") {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 900_000)
        throw new ManagedError(
          "--discovery-timeout-ms must be an integer from 1 to 900000",
        );
      result.discoveryTimeoutMs = Number(value);
    }
    if (key === "--port") {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)
        throw new ManagedError("Invalid port");
      result.port = Number(value);
    }
  }
  return result;
}
function makeReplacement(
  source: Source,
  endpoints: Map<Source["scopes"][number], ScopePlan>,
): string {
  if (source.unsafeJsonNumber)
    throw new DiscoveryError("Cannot safely rewrite JSON numeric values without losing precision; keep this source native or use exactly representable numbers", { path: source.path });
  for (const scope of source.scopes) {
    const endpoint = endpoints.get(scope);
    if (!endpoint) continue;
    for (const name of Object.keys(scope.servers)) delete scope.entries[name];
    const url = `http://127.0.0.1:${endpoint.port}/mcp`;
    const headers = { Authorization: `Bearer ${endpoint.providerToken}` };
    scope.entries["kz-codemode"] =
      source.format === "toml"
        ? { url, http_headers: headers }
        : { type: "http", url, headers };
  }
  if (source.format === "json") return JSON.stringify(source.root, null, 2) + "\n";
  const replacement = TOML.stringify(source.root as TOML.JsonMap);
  if (!isDeepStrictEqual(TOML.parse(replacement), source.root))
    throw new DiscoveryError("Cannot safely round-trip TOML values; keep this source native", { path: source.path });
  return replacement;
}
type InventoryEntry = {
  scope: Source["scopes"][number];
  name: string;
  id: string;
  reason?: string;
};

function inventoryEntries(discovery: Discovery): InventoryEntry[] {
  return discovery.sources.flatMap((source) => source.scopes.flatMap((scope) =>
    Object.keys(scope.entries).map((name) => ({
      scope, name,
      id: JSON.stringify([source.real, scope.path, name] satisfies ServerIdentity),
      reason: scope.retained.get(name) ?? (Object.hasOwn(scope.entries, "kz-codemode")
        ? "scope already contains a gateway or reserved gateway name"
        : undefined),
    })),
  ));
}

async function resolveSelections(selectors: ServerSelector[], entries: { id: string; name: string }[]) {
  const selected = new Set<string>();
  for (const selector of selectors) {
    let id: string | undefined;
    if (typeof selector !== "string") {
      const [path, scope, name] = selector;
      const real = await realpath(path).catch(() => undefined);
      if (real) id = JSON.stringify([real, scope, name]);
    }
    const matches = entries.filter((entry) => typeof selector === "string"
      ? entry.name === selector
      : entry.id === id);
    if (matches.length !== 1)
      throw new ManagedError(matches.length
        ? `Ambiguous --migrate-server ${safeSelectorText(JSON.stringify(selector))}; use an exact JSON selector from --dry-run`
        : `Unknown --migrate-server ${safeSelectorText(JSON.stringify(selector))}; inspect --dry-run`);
    if (selected.has(matches[0].id))
      throw new ManagedError(`Duplicate --migrate-server ${safeSelectorText(matches[0].id)}`);
    selected.add(matches[0].id);
  }
  return selected;
}

function reportEntries(entries: InventoryEntry[], selected: ReadonlySet<string>) {
  for (const entry of entries)
    console.log(selected.has(entry.id)
      ? `Migrate ${safeSelectorText(entry.id)}`
      : `Retain ${safeSelectorText(entry.id)}: ${safeSelectorText(entry.reason ?? "not selected")}`);
  if (entries.some((entry) => !selected.has(entry.id) && entry.name !== "kz-codemode"))
    console.log("Retained native MCP servers are not governed by the gateway allowlist or audit.");
}

function validateListeners(options: SetupOptions, enabledScopes: { scope: Source["scopes"][number] }[]) {
  if (options.port + enabledScopes.length - 1 > 65535)
    throw new Error("Not enough ports for managed provider scopes");
  for (const spec of enabledScopes.flatMap(({ scope }) =>
    Object.values(scope.servers),
  ))
    if (spec.transport === "http") {
      const url = new URL(spec.url);
      const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      if (
        ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) &&
        port >= options.port &&
        port < options.port + enabledScopes.length &&
        url.pathname === "/mcp"
      )
        throw new Error("Upstream points to the managed gateway listener");
    }
}

async function reportActiveSelection(options: SetupOptions, current: Discovery) {
  const previous = await readMigrationServers(options.dir);
  const inventory = inventoryEntries(current);
  const migrated = new Set(previous?.migrated);
  const retained = new Set(previous?.retained);
  if (options.migrateServers?.length) {
    const original = [...migrated].map((id) => ({ id, name: (JSON.parse(id) as ServerIdentity)[2] }));
    const selected = await resolveSelections(options.migrateServers, [...original, ...inventory]);
    if (selected.size !== migrated.size || [...selected].some((id) => !migrated.has(id)))
      throw new ManagedError("Cannot change the server selection of an active migration. Roll back before selecting different upstreams.");
  }
  for (const id of migrated) console.log(`Already migrated ${safeSelectorText(id)}`);
  reportEntries(inventory.map((entry) => !entry.reason && !retained.has(entry.id)
    ? { ...entry, reason: "not part of the active migration" }
    : entry), new Set());
  if (!options.dryRun && inventory.some((entry) => !entry.reason && !retained.has(entry.id)))
    throw new ManagedError("New upstream configurations require explicit migration planning. Roll back before migrating additional upstreams.");
}

async function makePlan(options: SetupOptions, discovered: Discovery, authBindings: OAuthBinding[]) {
  const inventory = inventoryEntries(discovered);
  const candidates = inventory.filter((entry) => !entry.reason);
  const selectors = options.migrateServers ?? [];
  let selected = selectors.length
    ? await resolveSelections(selectors, inventory)
    : new Set(candidates.map((entry) => entry.id));
  for (const entry of inventory)
    if (selected.has(entry.id) && entry.reason)
      throw new ManagedError(`Cannot migrate ${safeSelectorText(entry.id)}: ${safeSelectorText(entry.reason)}; keep it native or change its client configuration`);

  const allow = options.approvals;
  const interactiveMode = !allow.length && !options.dryRun && process.stdin.isTTY && process.stdout.isTTY;
  const scopes = discovered.sources.flatMap((source) => source.scopes.map((scope) => ({ source, scope })));
  const finalizeSelection = async () => {
    reportEntries(inventory, selected);
    if (!selected.size && !options.dryRun)
      throw new ManagedError("No compatible upstream servers selected; provider files unchanged. Inspect --dry-run.");
    for (const entry of inventory)
      if (!selected.has(entry.id)) delete entry.scope.servers[entry.name];
    const enabled = scopes.filter(({ scope }) => Object.keys(scope.servers).length);
    validateListeners(options, enabled);
    for (const binding of authBindings)
      if (!selected.has(JSON.stringify([binding.source, binding.scope, binding.server])))
        throw new ManagedError(`OAuth mapping targets an upstream not selected for migration: ${JSON.stringify([binding.source, binding.scope, binding.server])}`);
    await verifyOAuthLogin(options, authBindings);
    return enabled;
  };
  let enabledScopes: typeof scopes = [];
  let interactive: PickerSelections | undefined;
  if (interactiveMode && !selectors.length && candidates.length) {
    interactive = await pickScopes([], authBindings, options.discoveryTimeoutMs, undefined, async (ask) => {
      for (const entry of inventory)
        if (entry.reason) console.log(`Retain ${safeSelectorText(entry.id)}: ${safeSelectorText(entry.reason)}`);
      for (const [index, entry] of candidates.entries()) console.log(`${index + 1}. ${safeSelectorText(entry.id)}`);
      for (;;) {
        const answer = (await ask("Migrate which servers? Enter all, none, or comma-separated numbers: ")).trim();
        if (answer === "all") break;
        if (answer === "none") { selected.clear(); break; }
        const numbers = answer.split(",").map((item) => item.trim());
        if (numbers.every((item) => /^\d+$/.test(item) && candidates[Number(item) - 1])) {
          selected = new Set(numbers.map((item) => candidates[Number(item) - 1].id));
          break;
        }
        console.log("Enter all, none, or listed numbers.");
      }
      enabledScopes = await finalizeSelection();
      return enabledScopes;
    });
  } else {
    enabledScopes = await finalizeSelection();
    if (interactiveMode)
      interactive = await pickScopes(enabledScopes, authBindings, options.discoveryTimeoutMs);
  }
  if (!allow.length && !options.dryRun && !interactive)
    throw new ManagedError("Supply at least one explicitly approved read capability with --allow-read SERVER:TOOL");
  for (const approval of allow) {
    const specs = enabledScopes.flatMap(({ scope }) => Object.hasOwn(scope.servers, approval.server)
      ? [scope.servers[approval.server]] : []);
    if (!specs.length)
      throw new ManagedError(`Unknown approved server among selected upstreams: ${JSON.stringify(approval.server)}`);
    if (specs.some((spec) => !isDeepStrictEqual(spec, specs[0])))
      throw new ManagedError(`Conflicting server name ${JSON.stringify(approval.server)}; select an exact scope with --migrate-server or use the interactive picker`);
  }
  if (!options.dryRun && !options.acknowledgeWriters && !interactive)
    throw new ManagedError(
      "Close providers and editors, then pass --acknowledge-closed-writers; noncooperating writers can overwrite changes",
    );
  if (
    !options.dryRun &&
    options.readProbes.some(
      (probe) =>
        !allow.some(
          (item) => item.server === probe.server && item.tool === probe.tool,
        ),
    )
  )
    throw new ManagedError(
      "Each --read-probe must name an explicitly approved read tool",
    );
  for (const binding of authBindings) {
    const verified = resolveOAuthBindings(
      {
        version: 1,
        upstreams: [
          {
            source: binding.source,
            scope: binding.scope,
            server: binding.server,
            resource: binding.resource,
            profile: binding.profile,
            trustedOrigins: binding.trustedOrigins,
          },
        ],
      },
      discovered,
    );
    if (JSON.stringify(verified[0]) !== JSON.stringify(binding))
      throw new Error("OAuth source changed during setup");
  }
  const endpoints = new Map<Source["scopes"][number], ScopePlan>();
  for (const [index, { source, scope }] of enabledScopes.entries()) {
    const scopeAllow =
      interactive?.get(scope)?.approvals ??
      allow.filter((item) => Object.hasOwn(scope.servers, item.server));
    const readProbe =
      interactive?.get(scope)?.probe ??
      options.readProbes.find(
        (probe) =>
          Object.hasOwn(scope.servers, probe.server) &&
          scopeAllow.some(
            (item) => item.server === probe.server && item.tool === probe.tool,
          ),
      );
    if (!options.dryRun && !readProbe)
      throw new ManagedError(
        "No approved --read-probe for a provider scope; provider files unchanged",
      );
    const bindings = authBindings.filter(
      (binding) =>
        binding.source === source.real &&
        binding.scope.length === scope.path.length &&
        binding.scope.every((part, i) => part === scope.path[i]),
    );
    endpoints.set(scope, {
      dir: join(options.dir, "scopes", String(index)),
      label: [basename(source.path), ...scope.path].join(" / "),
      port: options.port + index,
      providerToken: randomBytes(32).toString("hex"),
      controlToken: randomBytes(32).toString("hex"),
      config: {
        servers: applyOAuthBindings(scope.servers, bindings),
        policy: { allow: scopeAllow },
      },
      readProbe,
    });
  }
  const entries: MigrationEntry[] = [];
  for (const source of discovered.sources) {
    if (!source.scopes.some((scope) => endpoints.has(scope))) continue;
    const info = await lstat(source.path);
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error(`Cannot migrate non-regular file: ${source.path}`);
    const replacement = makeReplacement(source, endpoints);
    if (replacement !== source.text)
      entries.push({
        path: source.path,
        original: source.text,
        replacement,
        mode: info.mode & 0o777,
      });
  }
  const providerCount = entries.length;
  if (providerCount) entries.push(
    ...await planInstructions(options.projects.length ? options.projects : [process.cwd()]),
  );
  return {
    providerCount,
    servers: {
      migrated: [...selected],
      retained: inventory.filter((entry) => !selected.has(entry.id)).map((entry) => entry.id),
    } satisfies MigrationServers,
    scopes: [...endpoints.values()],
    entries,
    warnings: discovered.warnings,
    selection: options.sources?.length
      ? discovered.sources.map((source) => source.real)
      : undefined,
  };
}
export async function probe(
  port: number,
  approvals: Approval[],
  readProbe?: SetupOptions["readProbe"],
  token?: string,
) {
  const client = new Client({ name: "kz-codemode-setup", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${port}/mcp`),
        token
          ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } }
          : undefined,
      ),
    );
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    if (tools.join(",") !== "execute,search")
      throw new Error("Unexpected managed gateway tool surface");
    for (const identity of approvals) {
      const response = await client.callTool({
        name: "search",
        arguments: identity,
      });
      const content = response.content as { type: string; text?: string }[];
      const found = JSON.parse(content[0]?.text ?? "[]") as {
        permission?: { allowed?: boolean };
        inputSchema?: unknown;
      }[];
      if (
        found.length !== 1 ||
        !found[0].permission?.allowed ||
        !found[0].inputSchema
      )
        throw new ManagedError("Managed setup catalog verification failed: approved tool unavailable");
    }
    if (readProbe) {
      const result = await client.callTool({
        name: "execute",
        arguments: {
          code: "await mcp.call(args.server, args.tool, args.arguments); return true;",
          arguments: readProbe,
        },
      });
      const content = result.content as Array<{ type: string; text?: string }>;
      let execution: {
        status?: string;
        error?: { code?: unknown; details?: unknown };
        trace?: {
          records?: Array<{ server?: string; tool?: string; status?: string; error?: { code?: unknown; details?: unknown } }>;
        };
      };
      try {
        const text = content.find((item) => item.type === "text")?.text ?? "";
        if (text.length > 1024 * 1024) throw new Error("Execution result too large");
        execution = JSON.parse(text);
        if (!execution || typeof execution !== "object" || (execution.trace?.records !== undefined && !Array.isArray(execution.trace.records))) throw new Error("Invalid execution result");
      } catch {
        throw probeError(readProbe.server, readProbe.tool);
      }
      if (
        result.isError || execution.status !== "succeeded" ||
        !execution.trace?.records?.some(
          (record) =>
            record && typeof record === "object" && record.server === readProbe.server &&
            record.tool === readProbe.tool &&
            record.status === "success",
        )
      ) {
        const record = execution.trace?.records?.find((entry) => entry && typeof entry === "object" && entry.server === readProbe.server && entry.tool === readProbe.tool && entry.status === "error");
        throw probeError(readProbe.server, readProbe.tool, record?.error?.code ?? execution.error?.code, record?.error?.details, execution.error?.details);
      }
    }
  } finally {
    await client.close();
  }
}
async function prepareSandbox(dir: string) {
  const release = await stage("release installation", () => installRelease(
    packageRoot,
    join(dir, "..", "..", "releases"),
  ));
  await stage("release verification", () => verifyRelease(release.path, release.digest, process.versions.modules));
  const releaseImage = `${image}-${release.digest}`;
  const iidFile = join(
    dir,
    `image-${randomBytes(16).toString("hex")}.iid`,
  );
  let imageId: string;
  let buildFailure: ManagedError | undefined;
  console.error("Managed setup: Docker build...");
  try {
    const built = spawnSync(
      "docker",
      [
        "build",
        "--no-cache",
        "--iidfile",
        iidFile,
        "-t",
        releaseImage,
        join(release.path, "sandbox"),
      ],
      { stdio: "ignore" },
    );
    if (built.error) throw new ManagedError("Docker executable unavailable");
    if (built.status !== 0)
      throw new ManagedError(
        "Sandbox image build failed; check Docker availability",
      );
    imageId = (await readFile(iidFile, "utf8")).trim();
    if (!/^sha256:[0-9a-f]{64}$/.test(imageId))
      throw new ManagedError("Sandbox image build returned an invalid image ID");
  } catch (error) {
    buildFailure = stageError("Docker build", error);
    throw buildFailure;
  } finally {
    try { await rm(iidFile, { force: true }); }
    catch (error) {
      if (buildFailure) throw cleanupWarning(buildFailure, "Docker build cleanup");
      throw stageError("Docker build cleanup", error);
    }
  }
  const gate = await stage("isolation profile verification", () => verifyIsolationProfileGate({
    image: imageId,
    expectedImageId: imageId,
  }));
  if (!gate.approved)
    throw new ManagedError("Docker sandbox isolation profile not approved");
  return { image: imageId, imageId: gate.imageId, release: release.path,
    releaseDigest: release.digest, nodeAbi: process.versions.modules };
}

async function prepare(
  config: Config,
  options: SetupOptions,
): Promise<Runtime> {
  const sandbox = await prepareSandbox(options.dir);
  await chmod(options.dir, 0o700);
  await writeFile(join(options.dir, "gateway.yaml"), yaml(config), {
    mode: 0o600,
    flag: "wx",
  });
  const token = options.controlToken ?? randomBytes(32).toString("hex");
  const generation = randomBytes(32).toString("hex");
  const desired: Runtime = {
    version: 1,
    ...sandbox,
    port: options.port,
    pid: 0,
    token,
    providerToken: options.providerToken,
    generation,
  };
  await writeDurable(
    join(options.dir, "desired.json"),
    JSON.stringify(desired),
  );
  await stage("release verification", () => verifyRelease(sandbox.release, sandbox.releaseDigest, sandbox.nodeAbi));
  console.error("Managed setup: runtime launch and readiness...");
  const child = spawn(
    process.execPath,
    [
      join(sandbox.release, "dist/cli.js"),
      "managed-serve",
      "--runtime",
      options.dir,
    ],
    { detached: true, stdio: ["pipe", "ignore", "ignore"] },
  );
  if (!child.pid) throw new ManagedError("Managed setup runtime launch failed");
  const runtime = { ...desired, pid: child.pid };
  try {
    child.stdin.end(`${generation}\n`);
    child.unref();
    for (let i = 0; i < 100; i++) {
      let ready = "";
      try {
        ready = await readFile(join(options.dir, `ready-${token}`), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (ready === String(child.pid)) {
        await stage("catalog or read probe", () => probe(
          options.port,
          options.approvals,
          options.readProbe,
          runtime.providerToken,
        ));
        return runtime;
      }
      if (child.exitCode !== null)
        throw new Error("Managed gateway exited before readiness");
      await delay(100);
    }
    throw new Error("Managed gateway readiness timeout");
  } catch (error) {
    let failure = stageError("runtime launch or readiness", error);
    try {
      await withManagedLock(options.dir, "ownership.lock", () =>
        rm(join(options.dir, "desired.json"), { force: true }),
      );
      try { await stop(runtime); }
      catch (cleanup) {
        if (!(cleanup instanceof TypeError && cleanup.cause && typeof cleanup.cause === "object" && "code" in cleanup.cause && cleanup.cause.code === "ECONNREFUSED")) throw cleanup;
      }
    } catch {
      failure = cleanupWarning(failure, "runtime shutdown");
    }
    throw failure;
  }
}
function connectionRefused(error: unknown): boolean {
  return error instanceof TypeError &&
    (error.cause as NodeJS.ErrnoException | undefined)?.code === "ECONNREFUSED";
}

async function verifyRuntimeRelease(runtime: Runtime, verify = verifyRelease) {
  const { release, releaseDigest, nodeAbi } = runtime;
  if (!release || !releaseDigest || !nodeAbi)
    throw new ManagedError("Managed runtime release metadata missing; rebuild and reinstall the managed release");
  await verify(release, releaseDigest, nodeAbi);
  return release;
}

export async function ensureRuntime(
  dir: string,
  launch = spawn,
  verify = verifyRelease,
  startupTimeoutMs = 10_000,
) {
  const path = join(dir, "runtime.json");
  let runtime: Runtime;
  try {
    runtime = JSON.parse(await readFile(path, "utf8")) as Runtime;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    runtime = JSON.parse(
      await readFile(join(dir, "desired.json"), "utf8"),
    ) as Runtime;
  }
  try {
    const response = await fetch(
      `http://127.0.0.1:${runtime.port}/_managed/health`,
      {
        headers: { authorization: `Bearer ${runtime.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      },
    );
    if (response.status !== 204)
      throw new Error(
        "Managed gateway port is occupied by an unrecognized service",
      );
    return;
  } catch (error) {
    if (!connectionRefused(error)) throw error;
  }
  const desired = JSON.parse(
    await readFile(join(dir, "desired.json"), "utf8"),
  ) as Runtime;
  if (!desired.generation || desired.token !== runtime.token)
    throw new Error("Managed runtime ownership mismatch");
  const release = await verifyRuntimeRelease(desired, verify);
  await rm(path, { force: true });
  await rm(join(dir, `ready-${runtime.token}`), { force: true });
  const child = launch(
    process.execPath,
    [join(release, "dist/cli.js"), "managed-serve", "--runtime", dir],
    { detached: true, stdio: ["pipe", "ignore", "ignore"] },
  );
  if (!child.pid) throw new Error("Unable to relaunch managed gateway");
  try {
    child.stdin.end(`${desired.generation}\n`);
    child.unref();
    const deadline = Date.now() + startupTimeoutMs;
    while (Date.now() < deadline) {
      try {
        const health = await fetch(
          `http://127.0.0.1:${runtime.port}/_managed/health`,
          {
            headers: { authorization: `Bearer ${runtime.token}` },
            redirect: "error",
            signal: AbortSignal.timeout(Math.min(500, Math.max(1, deadline - Date.now()))),
          },
        );
        if (health.status === 204 &&
            await readFile(join(dir, `ready-${runtime.token}`), "utf8") === String(child.pid)) return;
      } catch {
        /* wait for managed listener */
      }
      if (child.exitCode !== null) break;
      await delay(Math.min(100, Math.max(0, deadline - Date.now())));
    }
    throw new Error("Managed gateway failed to relaunch");
  } catch (error) {
    // This child may hold ownership.lock before opening its HTTP listener.
    // Reap our own failed launch before rollback tries to acquire that lock.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    throw error;
  }
}

async function stop(runtime: Runtime) {
  const response = await fetch(
    `http://127.0.0.1:${runtime.port}/_managed/shutdown`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${runtime.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    },
  );
  if (response.status !== 204)
    throw new ManagedError("Managed gateway ownership could not be verified; refusing shutdown");
  for (let i = 0; i < 100; i++) {
    try {
      const health = await fetch(
        `http://127.0.0.1:${runtime.port}/_managed/health`,
        {
          headers: { authorization: `Bearer ${runtime.token}` },
          redirect: "error",
          signal: AbortSignal.timeout(500),
        },
      );
      if (health.status !== 204)
        throw new Error("Managed gateway ownership changed during shutdown");
    } catch (error) {
      if (connectionRefused(error)) return;
      // The server can close a pooled socket after acknowledging shutdown.
      // Keep checking until a new connection is refused or ownership changes.
      const code = (error as { cause?: { code?: string } }).cause?.code;
      if (!(error instanceof TypeError) || (code !== "ECONNRESET" && code !== "UND_ERR_SOCKET"))
        throw error;
    }
    await delay(50);
  }
  throw new Error("Managed gateway did not stop");
}
const production: SetupSeam = { prepare, stop };
async function scopeDirectories(dir: string) {
  try {
    const record = JSON.parse(
      await readFile(join(dir, "preparation.json"), "utf8"),
    ) as { scopes?: { dir: string }[] };
    return record.scopes?.map((scope) => scope.dir) ?? [dir];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [dir];
    throw error;
  }
}
async function stopScopes(
  dir: string,
  stopRuntime: SetupSeam["stop"],
  beforeOwnershipLock?: () => void,
) {
  const stopped = new Set<string>();
  for (const scope of await scopeDirectories(dir)) {
    let runtime: Runtime;
    try {
      runtime = JSON.parse(
        await readFile(join(scope, "desired.json"), "utf8"),
      ) as Runtime;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        runtime = JSON.parse(
          await readFile(join(scope, "runtime.json"), "utf8"),
        ) as Runtime;
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw missing;
      }
    }
    beforeOwnershipLock?.();
    await withManagedLock(scope, "ownership.lock", () =>
      rm(join(scope, "desired.json"), { force: true }),
    );
    try {
      await stopRuntime(runtime);
    } catch (error) {
      if (
        !(error instanceof TypeError) ||
        (error.cause as NodeJS.ErrnoException | undefined)?.code !==
          "ECONNREFUSED"
      )
        throw error;
    }
    stopped.add(`${runtime.port}:${runtime.token}`);
  }
  return stopped;
}
async function verifyOAuthLogin(options: SetupOptions, bindings: OAuthBinding[]) {
  for (const binding of bindings) {
    if (options.dryRun) {
      console.log(`OAuth mapping: ${safeSelectorText(JSON.stringify([binding.source, binding.scope, binding.server]))}`);
      continue;
    }
    const identity = storeForBinding(binding, options.home);
    try {
      await lstat(identity.directory);
      const store = await OAuthStore.open(
        identity.directory, identity.resource, identity.scope, identity.profile, identity.trustedOrigins,
      );
      const provider = await StoredOAuthProvider.create(store, {
        redirectUrl: "http://127.0.0.1/callback",
        onAuthorization: () => { throw new Error("Interactive authorization forbidden"); },
      });
      if (await provider.tokens()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const selector = [
      "kz-codemode", "auth", "login", "--auth-config", options.authConfig,
      "--source", binding.source, "--scope", JSON.stringify(binding.scope),
      "--server", binding.server, ...options.projects.flatMap((project) => ["--project", project]),
    ];
    throw new ManagedError(
      `OAuth login required; run with argument array: ${JSON.stringify(selector).replace(/[\u007f-\u009f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}`,
    );
  }
}

export async function setup(
  options: SetupOptions,
  seam: SetupSeam = production,
) {
  if (options.dir === managedDirectory(options.home)) assertManagedStorage(options.home);
  let existing = false;
  try {
    await lstat(join(options.dir, "manifest.json"));
    existing = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (options.force && (!existing || await migrationState(options.dir) !== "active"))
    throw new ManagedError("--force requires an active migration");
  const selected = options.sources?.length
    ? [
        ...new Set(
          await Promise.all(
            options.sources.map(async (path) => {
              try {
                return await realpath(path);
              } catch {
                throw new DiscoveryError(
                  "Selected source is missing or unreadable",
                  { path },
                );
              }
            }),
          ),
        ),
      ]
    : undefined;
  if (existing && selected)
    await verifyMigrationSelection(options.dir, selected);
  let mapping: AuthConfig | undefined;
  let authBindings: OAuthBinding[] = [];
  if (options.authConfig) {
    mapping = parseAuthConfig(await readFile(options.authConfig, "utf8"));
    authBindings = await resolvePersistedOAuthBindings(
      mapping,
      await inventorySources(options.home, options.projects, options.sources),
      options.dir,
    );
  }
  if (existing) await verifyOAuthLogin(options, authBindings);

  if (
    existing &&
    (await migrationState(options.dir)) === "preparing" &&
    !options.dryRun
  ) {
    await recoverPreparingMigration(options.dir, selected);
  }
  if (existing && (await migrationState(options.dir)) === "rolled-back") {
    if (!options.dryRun)
      await withMigrationLock(options.dir, async () => {
        await stopScopes(options.dir, seam.stop);
        const archive = join(
          options.dir,
          `completed-${randomBytes(8).toString("hex")}`,
        );
        await mkdir(archive, { mode: 0o700 });
        await rename(
          join(options.dir, "manifest.json"),
          join(archive, "manifest.json"),
        );
        try {
          await rename(join(options.dir, "backups"), join(archive, "backups"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        for (const name of [
          "runtime.json",
          "gateway.yaml",
          "runtime",
          "preparation.json",
          "scopes",
        ])
          await rm(join(options.dir, name), { recursive: true, force: true });
      });
    existing = false;
  }
  if (existing) {
    if (options.dryRun) {
      const current = await inventorySources(options.home, options.projects, options.sources);
      if (options.force) await acceptClientMetadata(options.dir, selected, true);
      else await verifyActiveMigration(options.dir, selected);
      await reportActiveSelection(options, current);
      console.log(
        "Dry run: existing managed migration verified; no changes made.",
      );
      return;
    }
    await withMigrationLock(options.dir, async () => {
      const current = await inventorySources(options.home, options.projects, options.sources);
      if (options.force) {
        if (!options.acknowledgeWriters)
          throw new ManagedError("--force requires --acknowledge-closed-writers");
        await acceptClientMetadata(options.dir, selected, true);
      } else await verifyActiveMigration(options.dir, selected);
      await reportActiveSelection(options, current);
      if (options.force) {
        await acceptClientMetadata(options.dir, selected);
        await verifyActiveMigration(options.dir, selected);
      }
      if (seam.ensure) await seam.ensure(options.dir);
      else
        for (const scope of await scopeDirectories(options.dir))
          await ensureRuntime(scope);
      await (seam.check ?? checkManaged)(options.dir);
    });
    console.log(options.force
      ? "Managed setup active; client metadata checksums accepted (files preserved)."
      : "Managed setup already active; no changes made.");
    return;
  }
  const plan = await makePlan(
    options,
    await inventorySources(options.home, options.projects, options.sources),
    authBindings,
  );
  for (const warning of plan.warnings) console.error(warning);
  if (options.dryRun) {
    console.log(
      `Dry run: ${plan.providerCount} provider file(s), ${plan.servers.migrated.length} upstream(s); no changes made.`,
    );
    return;
  }
  await withMigrationLock(options.dir, async () => {
    // Never recover a preparation belonging to a different, now-active setup.
    let hasManifest = true;
    try { await lstat(join(options.dir, "manifest.json")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hasManifest = false;
    }
    if (!hasManifest) {
      const marker = join(options.dir, "preparation.json");
      let hasPreparation = true;
      try { await lstat(marker); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        hasPreparation = false;
      }
      if (hasPreparation) {
        await stopScopes(options.dir, seam.stop);
        for (const name of ["runtime.json", "gateway.yaml", "runtime", "backups", "scopes"])
          await rm(join(options.dir, name), { recursive: true, force: true });
        await rm(marker, { force: true });
      }
    }
    for (const path of [
      "manifest.json",
      "runtime.json",
      "gateway.yaml",
      "runtime",
      "backups",
    ]) {
      try {
        await lstat(join(options.dir, path));
        throw new Error(
          `Managed state already exists: ${path}; use doctor or rollback`,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const runtimes: Runtime[] = [];
    const preparation = join(options.dir, "preparation.json");
    if (mapping) {
      const target = join(options.dir, "oauth-bindings.yaml");
      try {
        await writeDurable(target, JSON.stringify(mapping));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (
          JSON.stringify(parseAuthConfig(await readFile(target, "utf8"))) !==
          JSON.stringify(mapping)
        )
          throw new Error(
            "OAuth mapping differs from the validated managed binding",
          );
      }
    }
    await writeDurable(
      preparation,
      JSON.stringify({
        version: 2,
        scopes: plan.scopes.map(
          ({ dir, port, label, providerToken, controlToken }) => ({
            dir,
            port,
            label,
            providerToken,
            controlToken,
          }),
        ),
      }),
    );
    try {
      await mkdir(join(options.dir, "scopes"), { mode: 0o700 });
      for (const scope of plan.scopes) {
        await mkdir(scope.dir, { mode: 0o700 });
        runtimes.push(
          await seam.prepare(scope.config, {
            ...options,
            dir: scope.dir,
            port: scope.port,
            providerToken: scope.providerToken,
            controlToken: scope.controlToken,
            approvals: scope.config.policy.allow,
            readProbe: scope.readProbe,
          }),
        );
      }
      await stage("source comparison and cutover", () => applyMigration(
        options.dir,
        plan.entries,
        undefined,
        seam.beforeCompare,
        seam.replace,
        plan.selection,
        plan.servers,
      ));
      if (seam.check || seam === production) {
        try {
          await (seam.check ?? checkManaged)(options.dir);
        } catch (error) {
          const primary = stageError("post-cutover verification", error);
          try {
            await rollbackMigration(options.dir);
          } catch {
            throw cleanupWarning(primary, "rollback");
          }
          throw primary;
        }
      }
    } catch (error) {
      let failure = stageError("preparation", error);
      try {
        let journalExists = false;
        try {
          await lstat(join(options.dir, "manifest.json"));
          journalExists = true;
        } catch (missing) {
          if ((missing as NodeJS.ErrnoException).code !== "ENOENT") throw missing;
        }
        if (!journalExists || (await migrationState(options.dir)) === "rolled-back") {
          const stopped = await stopScopes(options.dir, seam.stop);
          for (const runtime of runtimes.reverse()) {
            if (seam !== production && !stopped.has(`${runtime.port}:${runtime.token}`)) await seam.stop(runtime);
          }
          if (!journalExists) {
            await rm(join(options.dir, "scopes"), { recursive: true, force: true });
            await rm(preparation, { force: true });
          }
        }
      } catch {
        failure = cleanupWarning(failure, "runtime or preparation cleanup");
      }
      throw failure;
    }
  });
  console.log(
    "Managed setup complete. Reconnect MCP clients to use the gateway.",
  );
}
export async function startOwnedRuntime(
  dir: string,
  command: string,
  start: (runtime: Runtime) => Promise<() => Promise<void>>,
) {
  return withManagedLock(dir, "ownership.lock", async () => {
    const desired = JSON.parse(
      await readFile(join(dir, "desired.json"), "utf8"),
    ) as Runtime;
    if (desired.nodeAbi && desired.nodeAbi !== process.versions.modules)
      throw new ManagedError(
        "Managed runtime Node ABI changed; rebuild the installed release",
      );
    if (!desired.generation || command !== `${desired.generation}\n`)
      throw new Error("Managed launcher did not authorize startup");
    const runtime = { ...desired, pid: process.pid };
    await writeDurable(join(dir, "runtime.json"), JSON.stringify(runtime));
    const close = await start(runtime);
    try {
      await writeDurable(
        join(dir, `ready-${runtime.token}`),
        String(process.pid),
      );
    } catch (error) {
      await close();
      throw error;
    }
    return { runtime, close };
  });
}
export async function serveManaged(dir: string) {
  let command = "";
  for await (const chunk of process.stdin) command += String(chunk);
  let close: (() => Promise<void>) | undefined;
  let marker = "";
  const shutdown = () => {
    void close?.().finally(async () => {
      await rm(marker, { force: true });
      process.exit();
    });
  };
  const owned = await startOwnedRuntime(dir, command, async (runtime) => {
    marker = join(dir, `ready-${runtime.token}`);
    const gateway = await startGateway(
      await loadConfig(join(dir, "gateway.yaml")),
      runtime.port,
      {
        managed: true,
        managedToken: runtime.providerToken,
        managedControl: {
          token: runtime.token,
          shutdown,
          ...(runtime.generation ? { policy: { dir, runtime: {
            version: runtime.version, port: runtime.port, token: runtime.token,
            generation: runtime.generation, pid: runtime.pid,
          } } } : {}),
        },
        sandbox: { image: runtime.image, expectedImageId: runtime.imageId },
        oauthDirectory: oauthDefaultDirectory(),
      },
    );
    return gateway.close;
  });
  close = owned.close;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, shutdown);
}
async function checkScope(dir: string) {
  const runtime = JSON.parse(
    await readFile(join(dir, "runtime.json"), "utf8"),
  ) as Runtime;
  const health = await fetch(
    `http://127.0.0.1:${runtime.port}/_managed/health`,
    {
      headers: { authorization: `Bearer ${runtime.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    },
  );
  if (health.status !== 204)
    throw new ManagedError("Managed gateway ownership could not be verified");
  const marker = await readFile(join(dir, `ready-${runtime.token}`), "utf8");
  if (marker !== String(runtime.pid))
    throw new ManagedError("Managed gateway readiness marker mismatch");
  const config = await loadConfig(join(dir, "gateway.yaml"));
  if (config.policy.revision && health.headers.get("x-kz-policy-version") !== createPolicySnapshot(config.policy).version)
    throw new ManagedError("Managed live policy does not match the stored policy");
  // Dashboard-managed selections may intentionally reference tools temporarily absent from the catalog.
  await probe(
    runtime.port,
    config.policy.revision ? [] : config.policy.allow.filter(({ server }) => !config.policy.paused?.includes(server)),
    undefined,
    runtime.providerToken,
  );
  return config;
}

async function registeredScopes(dir: string): Promise<string[]> {
  const { scopes } = JSON.parse(await readFile(join(dir, "preparation.json"), "utf8")) as {
    scopes: { dir: string }[];
  };
  if (!scopes.length) throw new ManagedError("No managed gateway scopes are registered");
  return scopes.map(scope => scope.dir);
}

async function checkManaged(dir: string) {
  await verifyActiveMigration(dir);
  for (const scope of await registeredScopes(dir)) await checkScope(scope);
}

export async function doctor(dir: string, report = console.log) {
  await withMigrationLock(dir, async () => {
    let failed = false;
    async function check<T>(label: string, action: () => Promise<T>, reportSuccess = true): Promise<T | undefined> {
      try {
        const result = await action();
        if (reportSuccess) report(`${label}: OK`);
        return result;
      } catch (error) {
        failed = true;
        const detail = connectionRefused(error)
          ? "not listening (ECONNREFUSED)"
          : error instanceof ManagedError ? error.message : "check failed; sensitive details suppressed";
        report(`${label}: ${detail}`);
      }
    }
    await check("MCP client configuration", () => verifyActiveMigration(dir));
    const scopes = await check("Managed gateway registration", () => registeredScopes(dir));
    for (const [index, scope] of (scopes ?? []).entries()) {
      const label = `Gateway scope ${index + 1}`;
      const config = await check(label, () => checkScope(scope));
      if (config) await check(`${label} OAuth credential check`, () => reportOAuth(config, report), false);
    }
    if (failed) throw new ManagedError("Managed doctor found issues; see the checks above.");
  });
}

async function reportOAuth(config: Config, report: (message: string) => void) {
  for (const [name, spec] of Object.entries(config.servers)) {
    if (spec.transport !== "http" || !spec.oauth) continue;
    let present = false;
    try {
      const directory = oauthDefaultDirectory();
      await lstat(directory);
      const store = await OAuthStore.open(
        directory,
        spec.url,
        spec.oauth.scope,
        spec.oauth.profile,
        spec.oauth.trustedOrigins,
      );
      const provider = await StoredOAuthProvider.create(store, {
        redirectUrl: "http://127.0.0.1/callback",
        onAuthorization: () => {
          throw new Error("Interactive authorization forbidden");
        },
      });
      present = !!(await provider.tokens());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    report(`OAuth ${name}: ${present ? "present" : "warning: reauth_required"}`);
  }
}

function processExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

export async function restart(
  dir: string,
  launch: typeof spawn = spawn,
  verify = verifyRelease,
) {
  await withMigrationLock(dir, async () => {
    if (await migrationState(dir) !== "active")
      throw new ManagedError("Managed migration is not active; refusing restart");
    const scopes = await registeredScopes(dir);
    const runtimes = await Promise.all(scopes.map(async scope => {
      const desired = JSON.parse(await readFile(join(scope, "desired.json"), "utf8")) as Runtime;
      if (!desired.generation) throw new ManagedError("Managed runtime startup is not authorized");
      await verifyRuntimeRelease(desired, verify);
      // Do not stop an existing listener if its replacement configuration is invalid.
      await loadConfig(join(scope, "gateway.yaml"));
      try {
        const runtime = JSON.parse(await readFile(join(scope, "runtime.json"), "utf8")) as Runtime;
        if (runtime.token !== desired.token || runtime.port !== desired.port ||
            runtime.generation !== desired.generation)
          throw new ManagedError("Managed runtime ownership mismatch; refusing restart");
        return runtime;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return desired;
      }
    }));
    for (const [index, scope] of scopes.entries()) {
      const runtime = runtimes[index];
      let stopped = false;
      try {
        await stop(runtime);
        stopped = true;
      } catch (error) {
        if (!connectionRefused(error)) throw error;
      }
      if (stopped || processExists(runtime.pid)) {
        // A prior shutdown may have closed the listener but not removed its marker.
        const marker = join(scope, `ready-${runtime.token}`);
        const deadline = Date.now() + 3000;
        for (;;) {
          try {
            await lstat(marker);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
            throw error;
          }
          if (!processExists(runtime.pid) && runtime.pid > 0) break;
          if (Date.now() >= deadline)
            throw new ManagedError("Managed gateway stopped but readiness cleanup did not finish; retry restart");
          await delay(50);
        }
      }
      await ensureRuntime(scope, launch, verify);
      await checkScope(scope);
    }
  });
  console.log("Managed gateway restarted and ready. Reconnect MCP clients.");
}

/** Update installed runtime assets without migrating provider files or changing policy. */
export async function update(
  dir: string,
  seam: {
    prepare?: typeof prepareSandbox;
    stop?: typeof stop;
    ensure?: typeof ensureRuntime;
    check?: (dir: string) => Promise<void>;
  } = {},
) {
  await withMigrationLock(dir, async () => {
    await verifyActiveMigration(dir);
    const scopes = await scopeDirectories(dir);
    // Build and verify before revoking any running gateway's startup authority.
    const sandbox = await (seam.prepare ?? prepareSandbox)(scopes[0]);
    const previous = await Promise.all(scopes.map(async (scope) => ({
      scope,
      runtime: JSON.parse(await readFile(join(scope, "desired.json"), "utf8")) as Runtime,
    })));
    const changed: typeof previous = [];
    const halt = async (scope: string, runtime: Runtime) => {
      await withManagedLock(scope, "ownership.lock", () =>
        rm(join(scope, "desired.json"), { force: true }));
      try { await (seam.stop ?? stop)(runtime); }
      catch (error) {
        if (!(error instanceof TypeError) ||
          (error.cause as NodeJS.ErrnoException | undefined)?.code !== "ECONNREFUSED") throw error;
      }
    };
    const publish = async (scope: string, runtime: Runtime) => {
      await withManagedLock(scope, "ownership.lock", async () => {
        await writeDurable(join(scope, "desired.json"), JSON.stringify(runtime));
        // ensureRuntime must authenticate and start using the newly pinned release.
        await rm(join(scope, "runtime.json"), { force: true });
      });
      await (seam.ensure ?? ensureRuntime)(scope);
      await (seam.check ?? checkScope)(scope);
    };
    try {
      for (const entry of previous) {
        changed.push(entry);
        await halt(entry.scope, entry.runtime);
        await publish(entry.scope, { ...entry.runtime, ...sandbox, pid: 0,
          generation: randomBytes(32).toString("hex") });
      }
    } catch (error) {
      let restoreFailed = false;
      for (const entry of changed.reverse()) {
        try {
          await halt(entry.scope, entry.runtime);
          await publish(entry.scope, entry.runtime);
        } catch { restoreFailed = true; }
      }
      if (restoreFailed)
        throw new ManagedError("Managed update failed; previous runtime recovery incomplete. Run doctor before retrying.");
      throw new ManagedError("Managed update failed; previous runtime restored.");
    }
  });
  console.log("Managed runtime updated and ready. Reconnect MCP clients.");
}

export async function rollback(dir: string, beforeOwnershipLock?: () => void) {
  await withMigrationLock(dir, async () => {
    await rollbackMigration(dir);
    await stopScopes(dir, stop, beforeOwnershipLock);
  });
  console.log(
    "Original provider configurations restored. Reconnect MCP clients.",
  );
}
