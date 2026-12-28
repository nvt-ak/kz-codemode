import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { MigrationEntry } from "./managed-transaction.js";

const start = "<!-- kz-codemode:start -->";
const end = "<!-- kz-codemode:end -->";
const block = `${start}
## MCP through kz-codemode

- Use the kz-codemode MCP server's \`search\` tool to discover upstream tools and read their input schemas before calling them.
- Use the same server's \`execute\` tool to call \`await mcp.call(server, tool, arguments)\`. Pass input through \`args\`; never interpolate untrusted input into code.
- Use server/tool names and arguments from search results; do not guess names or schemas.
- Call only authorized tools. Gateway access does not authorize writes, deletes, or other side effects; upstream \`readOnlyHint\` is advisory.
- Use bounded filters and pagination for lists. Return only necessary data; for success confirmation, use \`await mcp.call(...); return true;\`.
- Do not read credentials or bypass the gateway by calling upstream services directly.
- On quota, policy, or authentication errors, report the error code and safe metadata. Do not raise limits, change credentials, or bypass checks.
${end}`;

export async function planInstructions(directories: string[]): Promise<MigrationEntry[]> {
  const roots = new Set(await Promise.all(directories.map((path) => realpath(path))));
  const entries: MigrationEntry[] = [];
  for (const root of roots) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const path = join(root, name);
      let original: string | null = null;
      let mode = 0o644;
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink())
          throw new Error(`Cannot update non-regular instruction file: ${path}`);
        mode = info.mode & 0o777;
        original = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const text = original ?? "";
      const first = text.indexOf(start);
      const last = text.indexOf(end);
      if ((first < 0) !== (last < 0) || (first >= 0 &&
          (last < first || text.indexOf(start, first + start.length) >= 0 ||
           text.indexOf(end, last + end.length) >= 0)))
        throw new Error(`Invalid kz-codemode instruction markers: ${path}`);
      const replacement = first < 0
        ? `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}${block}\n`
        : text.slice(0, first) + block + text.slice(last + end.length);
      if (replacement !== original) entries.push({ path, original, replacement, mode, replacementMode: mode });
    }
  }
  return entries;
}
