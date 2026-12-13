// Shared helpers for the T08 client-compatibility harness.
// Everything runs on loopback with synthetic fixtures in a temp dir;
// nothing here reads or writes Claude Code / Codex user configuration.
import { spawn, execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rename, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..", "..");
export const FIXTURE = join(HERE, "fixture-upstream.mjs");
const run = promisify(execFile);

export const POLICIES = {
  full: [
    ["tasks", "get_task"],
    ["docs", "search_docs"],
    ["docs", "read_doc"],
    ["graph", "find_components"],
    ["graph", "get_impact"],
    ["graph", "get_tests"],
    ["graph", "probe_slow"],
  ],
  denyTestsAndRead: [
    ["tasks", "get_task"],
    ["docs", "search_docs"],
    ["graph", "find_components"],
    ["graph", "get_impact"],
  ],
  denyTests: [
    ["tasks", "get_task"],
    ["docs", "search_docs"],
    ["docs", "read_doc"],
    ["graph", "find_components"],
    ["graph", "get_impact"],
    ["graph", "probe_slow"],
  ],
  none: [],
};

export function gatewayYaml(countersPath, allow) {
  const server = (name) =>
    [
      `  ${name}:`,
      `    transport: stdio`,
      `    command: ${JSON.stringify(process.execPath)}`,
      `    args: [${JSON.stringify(FIXTURE)}]`,
      `    env:`,
      `      FIXTURE_SERVER: ${name}`,
      `      FIXTURE_COUNTERS: ${JSON.stringify(countersPath)}`,
    ].join("\n");
  const policy = allow
    .map(([s, t]) => `    - server: ${s}\n      tool: ${t}`)
    .join("\n");
  return [
    `servers:`,
    server("tasks"),
    server("docs"),
    server("graph"),
    `policy:`,
    `  allow:`,
    policy || `    []`,
    ``,
  ].join("\n");
}

export async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  const port = address.port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export async function makeWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), "kz-t08-"));
  return {
    dir,
    configPath: join(dir, "gateway.yaml"),
    countersPath: join(dir, "counters.jsonl"),
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function readCounters(countersPath) {
  try {
    const text = await readFile(countersPath, "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

export const countCalls = (rows, server, tool) =>
  rows.filter((r) => r.server === server && r.tool === tool).length;

// Spawn the real CLI gateway as a child process so SIGHUP reload,
// startup gate behaviour and endpoint handling are the shipped ones.
export async function startGatewayProcess(
  ws,
  { sandbox = true, allow = POLICIES.full } = {},
) {
  await writeFile(ws.configPath, gatewayYaml(ws.countersPath, allow));
  const port = await freePort();
  const env = { ...process.env };
  if (sandbox) env.KZ_SANDBOX_IMAGE = env.KZ_SANDBOX_IMAGE ?? "kz-codemode-sandbox:latest";
  else delete env.KZ_SANDBOX_IMAGE;
  const child = spawn(
    process.execPath,
    [join(REPO, "dist", "cli.js"), "serve", "--config", ws.configPath, "--port", String(port)],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const waitFor = async (pattern, from = 0) => {
    const until = Date.now() + 30000;
    while (!pattern.test(output.slice(from))) {
      if (child.exitCode !== null || Date.now() > until)
        throw new Error(`gateway did not report ${pattern}: ${output.slice(-2000)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  await waitFor(/Listening on/);
  return {
    child,
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    output: () => output,
    async setPolicy(allow, healthy = true) {
      const from = output.length;
      const text = gatewayYaml(ws.countersPath, allow);
      const next = join(ws.dir, "next.yaml");
      await writeFile(next, text);
      await rename(next, ws.configPath);
      child.kill("SIGHUP");
      await waitFor(healthy ? /healthy/ : /degraded/, from);
    },
    async setInvalidPolicy() {
      const from = output.length;
      const next = join(ws.dir, "next.yaml");
      await writeFile(next, "{invalid");
      await rename(next, ws.configPath);
      child.kill("SIGHUP");
      await waitFor(/degraded/, from);
    },
    async close() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 5000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

export async function versions() {
  const pkg = JSON.parse(
    await readFile(join(REPO, "package.json"), "utf8"),
  );
  const probe = async (cmd, args) => {
    try {
      const { stdout } = await run(cmd, args, { timeout: 15000 });
      return stdout.trim().split("\n")[0];
    } catch (err) {
      return `unavailable: ${String(err.message).split("\n")[0]}`;
    }
  };
  const [claude, codex, dockerInfo, sandboxId] = await Promise.all([
    probe("claude", ["--version"]),
    probe("codex", ["--version"]),
    probe("docker", ["info", "--format", "{{.ServerVersion}} {{.OSType}}/{{.Architecture}}"]),
    probe("docker", ["image", "inspect", "--format", "{{.Id}}", "kz-codemode-sandbox:latest"]),
  ]);
  return {
    claudeCode: claude,
    codex: codex,
    node: process.version,
    docker: dockerInfo,
    sandboxImageId: sandboxId,
    sdk: {
      client: pkg.dependencies["@modelcontextprotocol/client"],
      server: pkg.dependencies["@modelcontextprotocol/server"],
      node: pkg.dependencies["@modelcontextprotocol/node"],
    },
    hostArch: process.arch,
    platform: `${process.platform}`,
  };
}
