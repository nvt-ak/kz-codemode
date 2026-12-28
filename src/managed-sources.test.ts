import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { discoverSources } from "./managed-sources.js";
import { parseSetupArguments, setup } from "./managed-setup.js";

test("explicit selection replaces discovery, resolves aliases, and dry-run does not mutate files", async () => {
  const home = await mkdtemp(join(tmpdir(), "selected sources-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    await mkdir(join(home, ".codex"));
    const source = join(home, ".omp/agent/mcp.json");
    const original = JSON.stringify({ mcpServers: { alpha: { command: "node" } } });
    await writeFile(source, original);
    await writeFile(join(home, ".claude.json"), "invalid SECRET_CONTENT");
    await writeFile(join(home, ".codex/config.toml"), '[mcp_servers.x]\ncommand = "node"\nunsupported_policy = true\n');
    await writeFile(join(home, ".mcp.json"), "invalid PROJECT_SECRET");
    const alias = join(home, "alias");
    await symlink(source, alias);
    const result = await discoverSources(home, [home], false, [relative(process.cwd(), source), alias]);
    assert.deepEqual(Object.keys(result.servers), ["alpha"]);
    assert.equal(result.sources.length, 1);
    const options = parseSetupArguments(["--dry-run", "--project", home, "--source", source, "--source", alias], home);
    options.dir = join(home, "managed");
    await setup(options);
    assert.equal(await readFile(source, "utf8"), original);
    await assert.rejects(readFile(join(home, "managed/manifest.json")));
    await assert.rejects(discoverSources(home), /Invalid source syntax/);
    await assert.rejects(discoverSources(home, [], false, [join(home, "missing")]), /missing or unreadable/);
    const unsupported = join(home, "other.json");
    await writeFile(unsupported, "{}");
    await assert.rejects(discoverSources(home, [], false, [unsupported]), /Unsupported selected source/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI source errors suppress malicious input and help documents selection", async () => {
  const home = await mkdtemp(join(tmpdir(), "selector-cli-"));
  try {
    const source = join(home, "mcp.json");
    await writeFile(source, '{"mcpServers":{"SECRET_PARSE_TOKEN');
    const cli = new URL("./cli.js", import.meta.url);
    const run = spawnSync(process.execPath, [cli.pathname, "setup", "--dry-run", "--source", source], { encoding: "utf8", env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config") } });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Invalid source syntax/);
    assert.doesNotMatch(run.stderr + run.stdout, /SECRET_PARSE_TOKEN/);
    await writeFile(source, JSON.stringify({ mcpServers: { "evil\nname": { command: "node", forbidden: "SECRET_VALUE" } } }));
    const invalid = spawnSync(process.execPath, [cli.pathname, "setup", "--dry-run", "--source", source], { encoding: "utf8", env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config") } });
    assert.match(invalid.stderr, /unsupported fields/);
    assert.match(invalid.stderr, /"field":"forbidden"/);
    assert.match(invalid.stderr, /"server":"evil\\nname"/);
    assert.doesNotMatch(invalid.stderr, /SECRET_VALUE/);
    await writeFile(source, JSON.stringify({ mcpServers: { api: { command: "node" } } }));
    const noApproval = spawnSync(process.execPath, [cli.pathname, "setup", "--source", source], { encoding: "utf8", env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config") } });
    assert.match(noApproval.stderr, /--allow-read SERVER:TOOL/);
    const mapping = join(home, "auth.yaml");
    await writeFile(source, JSON.stringify({ mcpServers: { api: { type: "http", url: "https://example.test/mcp" } } }));
    await writeFile(mapping, `version: 1\nupstreams:\n  - source: ${await realpath(source)}\n    scope: [mcpServers]\n    server: api\n    resource: https://example.test/mcp\n    profile: alice\n`);
    const noLogin = spawnSync(process.execPath, [cli.pathname, "setup", "--source", source, "--auth-config", mapping], { encoding: "utf8", env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config") } });
    assert.match(noLogin.stderr, /OAuth login required; run with argument array:/);
    const argv = JSON.parse(noLogin.stderr.split("argument array: ")[1]);
    assert.deepEqual(argv.slice(0, 3), ["kz-codemode", "auth", "login"]);
    assert.ok(argv.includes(await realpath(source)));
    const help = spawnSync(process.execPath, [cli.pathname, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--source PATH/);
    assert.match(help.stdout, /--auth-config PATH/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("discovery preserves credentials and project scopes without writing source files", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-sources-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    await mkdir(join(home, ".codex"));
    const omp = JSON.stringify({ unrelated: true, mcpServers: { alpha: { command: "node", args: ["server"], env: { TOKEN: "secret" } } } });
    const claude = JSON.stringify({ projects: { "/project": { mcpServers: { beta: { type: "http", url: "https://example.invalid/mcp", headers: { Authorization: "secret" } } } } } });
    await writeFile(join(home, ".omp/agent/mcp.json"), omp);
    await writeFile(join(home, ".claude.json"), claude);
    await writeFile(join(home, ".codex/config.toml"), '[mcp_servers.disabled]\nenabled = false\ncommand = "unused"\n');
    const result = await discoverSources(home);
    assert.deepEqual(result.servers.alpha, { transport: "stdio", command: "node", args: ["server"], env: { TOKEN: "secret" } });
    assert.deepEqual(result.servers.beta, { transport: "http", url: "https://example.invalid/mcp", headers: { Authorization: "secret" } });
    assert.equal(result.servers.disabled, undefined);
    assert.deepEqual(result.sources[1].scopes[0].path, ["projects", "/project", "mcpServers"]);
    assert.equal(await readFile(join(home, ".omp/agent/mcp.json"), "utf8"), omp);
    assert.equal(await readFile(join(home, ".claude.json"), "utf8"), claude);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("Codex HTTP headers and explicit project fields remain scoped and disabled entries survive discovery", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-formats-"));
  try {
    const project = join(home, "project");
    await mkdir(join(home, ".codex")); await mkdir(project);
    const codex = '[mcp_servers.remote]\nurl = "https://example.invalid/mcp"\n[mcp_servers.remote.http_headers]\nAuthorization = "Bearer secret"\n[mcp_servers.disabled]\nenabled = false\ncommand = "unused"\n';
    const projectText = JSON.stringify({ extra: { keep: true }, mcpServers: { local: { type: "stdio", command: "node", args: ["runner"], env: { TOKEN: "secret" } } } });
    await writeFile(join(home, ".codex/config.toml"), codex);
    await writeFile(join(project, ".mcp.json"), projectText);
    const result = await discoverSources(home, [project]);
    assert.deepEqual(result.servers.remote, { transport: "http", url: "https://example.invalid/mcp", headers: { Authorization: "Bearer secret" } });
    assert.deepEqual(result.servers.local, { transport: "stdio", command: "node", args: ["runner"], env: { TOKEN: "secret" } });
    assert.equal(Object.hasOwn(result.servers, "disabled"), false);
    assert.equal(await readFile(join(home, ".codex/config.toml"), "utf8"), codex);
    assert.equal(await readFile(join(project, ".mcp.json"), "utf8"), projectText);
    assert.notEqual(result.sources.find(source => source.path.endsWith("config.toml"))?.scopes[0], result.sources.find(source => source.path.endsWith(".mcp.json"))?.scopes[0]);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("current project and symlinked explicit project are discovered once", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-cwd-"));
  try {
    const project = join(home, "project"), alias = join(home, "alias");
    await mkdir(project); await symlink(project, alias);
    await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: "node" } } }));
    const module = pathToFileURL(join(process.cwd(), "dist/managed-sources.js")).href;
    const script = `import { discoverSources } from ${JSON.stringify(module)}; const d = await discoverSources(${JSON.stringify(home)}, [${JSON.stringify(alias)}]); console.log(JSON.stringify({ count: d.sources.length, servers: Object.keys(d.servers) }));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: project, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { count: 1, servers: ["local"] });
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("JSON adapters accept boolean enabled and reject nonboolean values", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-enabled-"));
  try {
    const project = join(home, "project");
    await mkdir(join(home, ".omp/agent"), { recursive: true }); await mkdir(project);
    const paths = [join(home, ".omp/agent/mcp.json"), join(home, ".claude.json"), join(project, ".mcp.json")];
    for (const [index, path] of paths.entries()) await writeFile(path, JSON.stringify({ mcpServers: { [`server${index}`]: { enabled: true, command: "node" }, disabled: { enabled: false, arbitrary: true } } }));
    const result = await discoverSources(home, [project]);
    assert.deepEqual(Object.keys(result.servers).sort(), ["server0", "server1", "server2"]);
    for (const path of paths) {
      const original = await readFile(path, "utf8");
      await writeFile(path, JSON.stringify({ mcpServers: { invalid: { enabled: "false", command: "node" } } }));
      await assert.rejects(discoverSources(home, [project]), /invalid enabled field/);
      await writeFile(path, original);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("exact duplicate configurations deduplicate despite map key order", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-duplicate-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    await writeFile(join(home, ".omp/agent/mcp.json"), JSON.stringify({ mcpServers: { x: { command: "node", env: { A: "1", B: "2" } } } }));
    await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { x: { command: "node", env: { B: "2", A: "1" } } } }));
    assert.deepEqual(Object.keys((await discoverSources(home)).servers), ["x"]);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("discovery rejects same-name conflicts and unsupported semantics", async () => {
  const home = await mkdtemp(join(tmpdir(), "managed-conflict-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    await writeFile(join(home, ".omp/agent/mcp.json"), JSON.stringify({ mcpServers: { x: { command: "one" } } }));
    await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { x: { command: "two" } } }));
    await assert.rejects(discoverSources(home), /Conflicting server name/);
    await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { x: { command: "one", custom: true } } }));
    await assert.rejects(discoverSources(home), /unsupported fields/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
