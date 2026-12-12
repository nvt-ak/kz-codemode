import { readFile } from "node:fs/promises";
import * as TOML from "@iarna/toml";
import { configSchema } from "./config.js";

// Import is a preview only: never start a command or write to a client configuration.
export async function previewImport(
  format: "codex" | "claude",
  input: string,
  scope?: string,
) {
  const text = await readFile(input, "utf8");
  const source: unknown =
    format === "codex" ? TOML.parse(text) : JSON.parse(text);
  if (!source || typeof source !== "object" || Array.isArray(source))
    throw new Error("Expected an object");
  const root = source as Record<string, unknown>;
  if (scope && format !== "claude")
    throw new Error("Scope is supported only for Claude project configuration");
  let selected = root;
  if (scope) {
    const projects = root.projects;
    if (!projects || typeof projects !== "object" || Array.isArray(projects))
      throw new Error("No project map found");
    const project = (projects as Record<string, unknown>)[scope];
    if (!project || typeof project !== "object" || Array.isArray(project))
      throw new Error("Project scope not found");
    selected = project as Record<string, unknown>;
  }
  const entries = selected[format === "codex" ? "mcp_servers" : "mcpServers"];
  if (!entries || typeof entries !== "object" || Array.isArray(entries))
    throw new Error("No MCP server map found");
  const servers: Record<string, unknown> = Object.create(null);
  const warnings: string[] = [];
  for (const [name, raw] of Object.entries(entries)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error(`Invalid server ${name}`);
    const item = raw as Record<string, unknown>;
    const allowed =
      format === "codex"
        ? ["command", "args", "env", "url", "http_headers", "enabled"]
        : ["type", "command", "args", "env", "url", "headers"];
    if (
      format === "claude" &&
      (item.http_headers !== undefined || item.enabled !== undefined)
    )
      throw new Error(`Server ${name}: unsupported fields`);
    const unsupported = Object.keys(item).filter(
      (key) => !allowed.includes(key),
    );
    if (unsupported.length)
      throw new Error(
        `Server ${name}: unsupported fields: ${unsupported.join(", ")}`,
      );
    if (item.enabled === false) {
      warnings.push(`${name}: disabled server skipped`);
      continue;
    }
    if (item.enabled !== undefined && typeof item.enabled !== "boolean")
      throw new Error(`Server ${name}: invalid enabled`);
    if (
      item.type !== undefined &&
      !["stdio", "http"].includes(String(item.type))
    )
      throw new Error(`Server ${name}: unsupported transport`);
    if (
      typeof item.command === "string" &&
      /(^|[\\/])kz-codemode(?:\.js)?$/.test(item.command)
    )
      throw new Error(`Server ${name}: gateway self-import is not allowed`);
    if ((item.command === undefined) === (item.url === undefined))
      throw new Error(`Server ${name}: specify exactly one command or URL`);
    if (
      item.type !== undefined &&
      item.type !== (item.command === undefined ? "http" : "stdio")
    )
      throw new Error(`Server ${name}: transport does not match fields`);
    if (
      item.command !== undefined &&
      (item.headers !== undefined || item.http_headers !== undefined)
    )
      throw new Error(`Server ${name}: HTTP headers on stdio`);
    if (
      item.url !== undefined &&
      (item.env !== undefined || item.args !== undefined)
    )
      throw new Error(`Server ${name}: stdio fields on HTTP`);
    const sensitive =
      item.command === undefined
        ? (item.headers ?? item.http_headers)
        : item.env;
    const values =
      sensitive === undefined ? undefined : zStringMap(sensitive, name);
    if (values)
      warnings.push(
        `${name}: credentials/environment values redacted; replace placeholders before use`,
      );
    let url: string | undefined;
    if (item.url !== undefined) {
      if (typeof item.url !== "string")
        throw new Error(`Server ${name}: invalid URL`);
      const parsed = new URL(item.url);
      if (parsed.username || parsed.password || parsed.search || parsed.hash)
        warnings.push(`${name}: URL credentials, query, and fragment redacted`);
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      url = parsed.toString();
    }
    if (
      item.args !== undefined &&
      (!Array.isArray(item.args) ||
        item.args.some((arg) => typeof arg !== "string"))
    )
      throw new Error(`Server ${name}: invalid args`);
    const args = (item.args as string[] | undefined) ?? [];
    if (args.length)
      warnings.push(`${name}: command arguments redacted; restore manually`);
    servers[name] =
      item.command === undefined
        ? { transport: "http", url, ...(values ? { headers: values } : {}) }
        : {
            transport: "stdio",
            command: item.command,
            args: args.map(redact),
            ...(values ? { env: values } : {}),
          };
  }
  return { config: configSchema.parse({ servers }), warnings };
}
function zStringMap(value: unknown, name: string): Record<string, string> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.values(value).some((v) => typeof v !== "string")
  )
    throw new Error(`Server ${name}: expected string map`);
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, redact(entry as string)]),
  );
}
function redact(value: string): string {
  return /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value) ? value : "<REDACTED>";
}
