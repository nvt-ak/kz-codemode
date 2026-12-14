// Bench harness helpers: temp workspace, generated gateway YAML pointing
// at the bench fixture, real CLI gateway child process (SIGHUP reload),
// counter reads and extended environment recording. Mirrors the proven
// integration/client-compat/harness.mjs patterns but is self-contained so
// T08 evidence artefacts are never mutated by T09 work.
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rename, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BENCH_POLICY_ALLOW, DATASET_VERSION } from "./data.mjs";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..");
export const BENCH_FIXTURE = join(HERE, "fixture-upstream.mjs");
const run = promisify(execFile);

export const POLICIES = {
  full: BENCH_POLICY_ALLOW,
  denyReadAndTests: BENCH_POLICY_ALLOW.filter(
    ([s, t]) => !(s === "docs" && t === "read_doc") && !(s === "graph" && t === "get_tests"),
  ),
  none: [],
};

export function gatewayYamlBench(countersPath, allow) {
  const server = (name) =>
    [
      `  ${name}:`,
      `    transport: stdio`,
      `    command: ${JSON.stringify(process.execPath)}`,
      `    args: [${JSON.stringify(BENCH_FIXTURE)}]`,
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
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export async function makeWorkspace(prefix = "kz-t09-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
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

export const countersSince = (rows, beforeCount) => rows.slice(beforeCount);

export async function startGatewayProcessBench(ws, { sandbox = true, allow = POLICIES.full } = {}) {
  await writeFile(ws.configPath, gatewayYamlBench(ws.countersPath, allow));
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
  const startedAt = Date.now();
  await waitFor(/Listening on/);
  const startupMs = Date.now() - startedAt;
  return {
    child,
    pid: child.pid,
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    startupMs,
    output: () => output,
    async setPolicy(allow, healthy = true) {
      const from = output.length;
      const text = gatewayYamlBench(ws.countersPath, allow);
      const next = join(ws.dir, "next.yaml");
      await writeFile(next, text);
      await rename(next, ws.configPath);
      child.kill("SIGHUP");
      await waitFor(healthy ? /healthy/ : /degraded/, from);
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

export async function gatewayRssBytes(pid) {
  if (!pid) return null;
  try {
    // macOS and Linux ps both support -o rss= (KiB).
    const { stdout } = await run("ps", ["-o", "rss=", "-p", String(pid)], { timeout: 5000 });
    const kb = Number(stdout.trim());
    return Number.isFinite(kb) ? kb * 1024 : null;
  } catch {
    return null;
  }
}

async function probe(cmd, args, timeout = 15000) {
  try {
    const { stdout } = await run(cmd, args, { timeout });
    return stdout.trim().split("\n")[0];
  } catch (err) {
    return `unavailable: ${String(err.message).split("\n")[0]}`;
  }
}

export async function datasetHash() {
  const [dataSrc, fixtureSrc] = await Promise.all([
    readFile(join(HERE, "data.mjs"), "utf8"),
    readFile(BENCH_FIXTURE, "utf8"),
  ]);
  return createHash("sha256").update(dataSrc + "\n---fixture---\n" + fixtureSrc).digest("hex");
}

export async function extendedVersions({ includeClients = true } = {}) {
  const pkg = JSON.parse(await readFile(join(REPO, "package.json"), "utf8"));
  const [commit, dirty, claudeV, codexV, dockerInfo, sandboxId, osInfo, cpuInfo] =
    await Promise.all([
      probe("git", ["rev-parse", "HEAD"], 5000),
      probe("git", ["status", "--porcelain"], 5000).then((s) =>
        s.startsWith("unavailable") ? "unknown" : s ? "dirty" : "clean",
      ),
      includeClients ? probe("claude", ["--version"]) : Promise.resolve("not-probed"),
      includeClients ? probe("codex", ["--version"]) : Promise.resolve("not-probed"),
      probe("docker", ["info", "--format", "{{.ServerVersion}} {{.OSType}}/{{.Architecture}}"]),
      probe("docker", ["image", "inspect", "--format", "{{.Id}}", "kz-codemode-sandbox:latest"]),
      probe("sw_vers", [], 5000).then(async (first) => {
        if (process.platform === "darwin") {
          const kernel = await probe("uname", ["-r"]);
          return `${first} kernel=${kernel}`;
        }
        return `${process.platform} ${osInfoFallback()}`;
      }),
      probe("sysctl", ["-n", "machdep.cpu.brand_string"], 5000).then(async (brand) => {
        const cpus = await probe("sysctl", ["-n", "hw.ncpu"], 5000);
        const mem = await probe("sysctl", ["-n", "hw.memsize"], 5000);
        return {
          brand: brand.startsWith("unavailable") ? null : brand,
          cores: Number(cpus) || null,
          memoryBytes: Number(mem) || null,
        };
      }),
    ]);
  function osInfoFallback() {
    return process.platform;
  }
  return {
    datasetVersion: DATASET_VERSION,
    datasetHash: await datasetHash(),
    gitCommit: commit,
    gitWorktree: dirty,
    gatewayVersion: pkg.version,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    os: osInfo,
    cpu: cpuInfo,
    hostArch: process.arch,
    docker: dockerInfo,
    sandboxImageId: sandboxId.startsWith("unavailable") ? null : sandboxId,
    sandboxImageRef: "kz-codemode-sandbox:latest",
    clients: { claudeCode: claudeV, codex: codexV },
    sdk: {
      client: pkg.dependencies?.["@modelcontextprotocol/client"] ?? null,
      server: pkg.dependencies?.["@modelcontextprotocol/server"] ?? null,
      node: pkg.dependencies?.["@modelcontextprotocol/node"] ?? null,
    },
    tokenizer: { package: "gpt-tokenizer", version: "4.1.2", encoding: "cl100k_base", kind: "proxy" },
  };
}
