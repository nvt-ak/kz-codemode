import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as TOML from "@iarna/toml";
import { configSchema, type Config } from "./config.js";

type ObjectMap = Record<string, unknown>;
export type Source = { path: string; real: string; format: "json" | "toml"; root: ObjectMap; text: string; scopes: { path: string[]; entries: ObjectMap; servers: Config["servers"] }[] };
export type Discovery = { sources: Source[]; servers: Config["servers"]; warnings: string[] };
const object = (v: unknown): v is ObjectMap => !!v && typeof v === "object" && !Array.isArray(v);

/** Discover only the supported provider paths and explicitly named projects. */
export async function discoverSources(home = homedir(), projects: string[] = [], allowManaged = false): Promise<Discovery> {
  const candidates: { path: string; format: "json" | "toml"; claude?: boolean }[] = [
    { path: join(home, ".omp/agent/mcp.json"), format: "json" },
    { path: join(home, ".claude.json"), format: "json", claude: true },
    { path: join(home, ".codex/config.toml"), format: "toml" },
    ...[process.cwd(), ...projects].map((p) => ({ path: join(resolve(p), ".mcp.json"), format: "json" as const })),
  ];
  const warnings: string[] = [];
  const sources: Source[] = [];
  const servers: Config["servers"] = {};
  const seen = new Set<string>();
  for (const candidate of candidates) {
    let real: string;
    let text: string;
    try {
      real = await realpath(candidate.path);
      if (seen.has(real)) continue;
      seen.add(real);
      text = await readFile(real, "utf8");
    } catch (error) {
      warnings.push(`${candidate.path}: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable"}`);
      continue;
    }
    const parsed: unknown = candidate.format === "toml" ? TOML.parse(text) : JSON.parse(text);
    if (!object(parsed)) throw new Error(`${candidate.path}: expected object`);
    const key = candidate.format === "toml" ? "mcp_servers" : "mcpServers";
    const scopes: Source["scopes"] = [];
    const add = (parent: ObjectMap, path: string[]) => {
      if (parent[key] === undefined) return;
      if (!object(parent[key])) throw new Error(`${candidate.path}: invalid server map`);
      scopes.push({ path: [...path, key], entries: parent[key] as ObjectMap, servers: {} });
    };
    add(parsed, []);
    if (candidate.claude && parsed.projects !== undefined) {
      if (!object(parsed.projects)) throw new Error(`${candidate.path}: invalid project map`);
      for (const [name, value] of Object.entries(parsed.projects)) {
        if (!object(value)) throw new Error(`${candidate.path}: invalid project scope`);
        add(value, ["projects", name]);
        if (name.startsWith("/")) candidates.push({ path: join(name, ".mcp.json"), format: "json" });
      }
    }
    for (const scope of scopes) for (const [name, item] of Object.entries(scope.entries)) {
      if (!object(item)) throw new Error(`${candidate.path}: invalid server ${name}`);
      if (name === "kz-codemode" && typeof item.url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(item.url)) {
        if (allowManaged) continue;
        throw new Error(`${candidate.path}: existing managed gateway requires its original migration state`);
      }
      if (item.enabled !== undefined && typeof item.enabled !== "boolean") throw new Error(`${candidate.path}: invalid enabled field`);
      if (item.enabled === false) continue;
      const supported = candidate.format === "toml" ? ["command", "args", "env", "url", "http_headers", "enabled"] : ["type", "command", "args", "env", "url", "headers", "enabled"];
      if (Object.keys(item).some((k) => !supported.includes(k))) throw new Error(`${candidate.path}: unsupported fields for server ${name}`);
      if (item.type !== undefined && item.type !== "stdio" && item.type !== "http") throw new Error(`${candidate.path}: unsupported transport`);
      if ((typeof item.command === "string") === (typeof item.url === "string")) throw new Error(`${candidate.path}: invalid transport for ${name}`);
      if (typeof item.command === "string" && (/(?:^|[\\/])kz-codemode(?:\.js)?$/.test(item.command) || (Array.isArray(item.args) && item.args.some((arg) => typeof arg === "string" && /(?:^|[\\/])kz-codemode(?:\.js)?$/.test(arg))))) throw new Error(`${candidate.path}: gateway cycle`);
      if (typeof item.url === "string") {
        const url = new URL(item.url);
        if (["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) && url.pathname === "/mcp" && url.port === "20219") throw new Error(`${candidate.path}: possible gateway cycle`);
      }
      const spec = typeof item.command === "string" ? { transport: "stdio", command: item.command, args: item.args ?? [], ...(item.env === undefined ? {} : { env: item.env }) } : { transport: "http", url: item.url, ...((candidate.format === "toml" ? item.http_headers : item.headers) === undefined ? {} : { headers: candidate.format === "toml" ? item.http_headers : item.headers }) };
      if ((item.command !== undefined && (item.url !== undefined || item.headers !== undefined || item.http_headers !== undefined || item.type === "http")) || (item.url !== undefined && (item.args !== undefined || item.env !== undefined || item.type === "stdio"))) throw new Error(`${candidate.path}: conflicting transport fields`);
      const parsedSpec = configSchema.parse({ servers: { [name]: spec } }).servers[name];
      const canonical = (value: unknown): string => JSON.stringify(value, (_key, child: unknown) => object(child) ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => a.localeCompare(b))) : child);
      if (servers[name] && canonical(servers[name]) !== canonical(parsedSpec)) throw new Error(`Conflicting server name: ${name}`);
      servers[name] = parsedSpec;
      scope.servers[name] = parsedSpec;
    }
    sources.push({ ...candidate, real, root: parsed, text, scopes });
  }
  return { sources, servers, warnings };
}
