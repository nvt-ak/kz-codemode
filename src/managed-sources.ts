import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import * as TOML from "@iarna/toml";
import { configSchema, type Config } from "./config.js";
import { parseJsonWithNumberCheck } from "./json-numbers.js";

type ObjectMap = Record<string, unknown>;
export type Source = {
  path: string;
  real: string;
  format: "json" | "toml";
  root: ObjectMap;
  text: string;
  unsafeJsonNumber: boolean;
  scopes: {
    path: string[];
    entries: ObjectMap;
    servers: Config["servers"];
    retained: Map<string, string>;
  }[];
};
export type Discovery = {
  sources: Source[];
  servers: Config["servers"];
  warnings: string[];
};
const supportedFields = {
  toml: ["command", "args", "env", "url", "http_headers", "enabled"],
  json: ["type", "command", "args", "env", "url", "headers", "enabled"],
};
const object = (v: unknown): v is ObjectMap =>
  !!v && typeof v === "object" &&
  [null, Object.prototype].includes(Object.getPrototypeOf(v));

export class DiscoveryError extends Error {
  constructor(
    readonly reason: string,
    labels: { path?: string; server?: string; field?: string } = {},
  ) {
    const safe = Object.fromEntries(
      Object.entries(labels).map(([key, value]) => [
        key,
        value.slice(0, 200).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, "?"),
      ]),
    );
    super(`${reason}: ${JSON.stringify(safe)}`);
  }
}

/** Discover only the supported provider paths and explicitly named projects. */
export async function discoverSources(
  home = homedir(),
  projects: string[] = [],
  allowManaged = false,
  selected: string[] = [],
  scoped = false,
): Promise<Discovery> {
  return readSources(home, projects, allowManaged, selected, scoped, false);
}

/** Inventory client entries without treating an unsupported entry as an invalid document. */
export async function inventorySources(
  home: string,
  projects: string[],
  selected: string[] = [],
): Promise<Discovery> {
  return readSources(home, projects, true, selected, true, true);
}

async function readSources(
  home: string,
  projects: string[],
  allowManaged: boolean,
  selected: string[],
  scoped: boolean,
  inventory: boolean,
): Promise<Discovery> {
  const candidates: {
    path: string;
    format: "json" | "toml";
    claude?: boolean;
  }[] = selected.length
    ? await Promise.all(
        selected.map(async (path) => {
          let real: string;
          try {
            real = await realpath(resolve(path));
          } catch {
            throw new DiscoveryError(
              "Selected source is missing or unreadable",
              { path },
            );
          }
          const name = basename(real);
          if (name === "mcp.json" || name === ".mcp.json")
            return { path: real, format: "json" as const };
          if (name === ".claude.json")
            return { path: real, format: "json" as const, claude: true };
          if (name === "config.toml")
            return { path: real, format: "toml" as const };
          throw new DiscoveryError("Unsupported selected source filename", {
            path,
          });
        }),
      )
    : [
        { path: join(home, ".omp/agent/mcp.json"), format: "json" },
        { path: join(home, ".claude.json"), format: "json", claude: true },
        { path: join(home, ".codex/config.toml"), format: "toml" },
        ...[process.cwd(), ...projects].map((p) => ({
          path: join(resolve(p), ".mcp.json"),
          format: "json" as const,
        })),
      ];
  const warnings: string[] = [];
  const sources: Source[] = [];
  const servers: Config["servers"] = Object.create(null);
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
      if (selected.length)
        throw new DiscoveryError("Selected source is missing or unreadable", {
          path: candidate.path,
        });
      warnings.push(
        new DiscoveryError((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable", {
          path: candidate.path,
        }).message,
      );
      continue;
    }
    let parsed: unknown;
    let unsafeJsonNumber = false;
    try {
      if (candidate.format === "toml") parsed = TOML.parse(text);
      else if (inventory) ({ value: parsed, unsafeJsonNumber } = parseJsonWithNumberCheck(text));
      else parsed = JSON.parse(text);
    } catch {
      throw new DiscoveryError("Invalid source syntax", {
        path: candidate.path,
      });
    }
    if (!object(parsed))
      throw new DiscoveryError("Expected source object", {
        path: candidate.path,
      });
    const key = candidate.format === "toml" ? "mcp_servers" : "mcpServers";
    const scopes: Source["scopes"] = [];
    const disabled = inventory && candidate.format === "json" && Array.isArray(parsed.disabledServers)
      ? new Set(parsed.disabledServers) : undefined;
    const add = (parent: ObjectMap, path: string[]) => {
      if (parent[key] === undefined) return;
      if (!object(parent[key]))
        throw new DiscoveryError("Invalid server map", {
          path: candidate.path,
          field: key,
        });
      scopes.push({
        path: [...path, key],
        entries: parent[key] as ObjectMap,
        servers: Object.create(null),
        retained: new Map(),
      });
    };
    add(parsed, []);
    if (candidate.claude && parsed.projects !== undefined) {
      if (!object(parsed.projects))
        throw new DiscoveryError("Invalid project map", {
          path: candidate.path,
          field: "projects",
        });
      for (const [name, value] of Object.entries(parsed.projects)) {
        if (!object(value))
          throw new DiscoveryError("Invalid project scope", {
            path: candidate.path,
          });
        add(value, ["projects", name]);
        if (!selected.length && name.startsWith("/"))
          candidates.push({ path: join(name, ".mcp.json"), format: "json" });
      }
    }
    for (const scope of scopes)
      for (const [name, item] of Object.entries(scope.entries)) {
        try {
          if (inventory && name === "kz-codemode") {
            scope.retained.set(name, "existing gateway or reserved gateway name");
            continue;
          }
          if (disabled?.has(name)) {
            scope.retained.set(name, "disabled in the client");
            continue;
          }
          if (!object(item))
            throw new DiscoveryError("Invalid server", {
              path: candidate.path,
              server: name,
            });
          if (
            name === "kz-codemode" &&
            typeof item.url === "string" &&
            /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(item.url)
          ) {
            if (allowManaged) continue;
            throw new DiscoveryError(
              "Existing managed gateway requires its original migration state",
              { path: candidate.path },
            );
          }
          if (item.enabled !== undefined && typeof item.enabled !== "boolean")
            throw new DiscoveryError("invalid enabled field", {
              path: candidate.path,
              server: name,
              field: "enabled",
            });
          if (item.enabled === false) {
            if (inventory) scope.retained.set(name, "disabled in the client");
            continue;
          }
          const unsupported = Object.keys(item).filter(
            (k) => !supportedFields[candidate.format].includes(k),
          );
          if (unsupported.length) {
            if (inventory) {
              scope.retained.set(name, `unsupported fields ${JSON.stringify(unsupported)}`);
              continue;
            }
            throw new DiscoveryError("Source contains unsupported fields", {
              path: candidate.path,
              server: name,
              field: unsupported[0],
            });
          }
          if (
            item.type !== undefined &&
            item.type !== "stdio" &&
            item.type !== "http"
          )
            throw new DiscoveryError("Unsupported transport", {
              path: candidate.path,
              server: name,
              field: "type",
            });
          if (
            (typeof item.command === "string") ===
            (typeof item.url === "string")
          )
            throw new DiscoveryError("Invalid transport", {
              path: candidate.path,
              server: name,
            });
          if (
            typeof item.command === "string" &&
            (/(?:^|[\\/])kz-codemode(?:\.js)?$/.test(item.command) ||
              (Array.isArray(item.args) &&
                item.args.some(
                  (arg) =>
                    typeof arg === "string" &&
                    /(?:^|[\\/])kz-codemode(?:\.js)?$/.test(arg),
                )))
          )
            throw new DiscoveryError("Gateway cycle", {
              path: candidate.path,
              server: name,
            });
          if (typeof item.url === "string") {
            let url: URL;
            try {
              url = new URL(item.url);
            } catch {
              throw new DiscoveryError("Invalid URL", {
                path: candidate.path,
                server: name,
                field: "url",
              });
            }
            if (
              ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) &&
              url.pathname === "/mcp" &&
              url.port === "20219"
            )
              throw new DiscoveryError("Possible gateway cycle", {
                path: candidate.path,
                server: name,
              });
          }
          const spec =
            typeof item.command === "string"
              ? {
                  transport: "stdio",
                  command: item.command,
                  args: item.args ?? [],
                  ...(item.env === undefined ? {} : { env: item.env }),
                }
              : {
                  transport: "http",
                  url: item.url,
                  ...((candidate.format === "toml"
                    ? item.http_headers
                    : item.headers) === undefined
                    ? {}
                    : {
                        headers:
                          candidate.format === "toml"
                            ? item.http_headers
                            : item.headers,
                      }),
                };
          if (
            (item.command !== undefined &&
              (item.url !== undefined ||
                item.headers !== undefined ||
                item.http_headers !== undefined ||
                item.type === "http")) ||
            (item.url !== undefined &&
              (item.args !== undefined ||
                item.env !== undefined ||
                item.type === "stdio"))
          )
            throw new DiscoveryError("Conflicting transport fields", {
              path: candidate.path,
              server: name,
            });
          const result = configSchema.safeParse({ servers: { [name]: spec } });
          if (!result.success)
            throw new DiscoveryError("Invalid server configuration", {
              path: candidate.path,
              server: name,
            });
          const parsedSpec = result.data.servers[name];
          const canonical = (value: unknown): string =>
            JSON.stringify(value, (_key, child: unknown) =>
              object(child)
                ? Object.fromEntries(
                    Object.entries(child).sort(([a], [b]) => a.localeCompare(b)),
                  )
                : child,
            );
          if (!scoped && servers[name] && canonical(servers[name]) !== canonical(parsedSpec))
            throw new DiscoveryError("Conflicting server name", {
              path: candidate.path,
              server: name,
            });
          servers[name] = parsedSpec;
          scope.servers[name] = parsedSpec;
        } catch (error) {
          if (!inventory || !(error instanceof DiscoveryError)) throw error;
          scope.retained.set(name, error.reason);
        }
      }
    sources.push({ ...candidate, real, root: parsed, text, scopes, unsafeJsonNumber });
  }
  return { sources, servers, warnings };
}
