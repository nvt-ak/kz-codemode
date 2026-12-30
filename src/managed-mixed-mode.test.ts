import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as TOML from "@iarna/toml";
import type { Config } from "./config.js";
import { parseSetupArguments, setup } from "./managed-setup.js";
import { rollbackMigration, withMigrationLock } from "./managed-transaction.js";

test("selective setup preserves mixed JSON and Codex TOML through repeat and rollback", async () => {
  const home = await mkdtemp(join(tmpdir(), "mixed-migration-"));
  try {
    const json = join(home, "mcp.json"), toml = join(home, "config.toml");
    const originalJson = {
      theme: "dark",
      mcpServers: {
        api: { command: "json-api" }, other: { command: "direct" },
        off: { command: "nonexistent", enabled: false }, custom: { command: "native", appOption: { value: "private" } },
        broken: null,
      },
    };
    const jsonText = JSON.stringify(originalJson);
    const tomlText = `model = "example"
sequence = 9007199254740993
[mcp_servers.codex_api]
command = "toml-api"
[mcp_servers.node_repl]
command = "node"
env_vars = ["PRIVATE_INHERITED_NAME"]
startup_timeout_sec = 120
[mcp_servers.disabled]
command = "disabled"
enabled = false
`;
    await writeFile(json, jsonText);
    await writeFile(toml, tomlText);
    const options = parseSetupArguments([
      "--source", json, "--source", toml, "--project", home,
      "--migrate-server", JSON.stringify([await realpath(json), ["mcpServers"], "api"]),
      "--migrate-server", "codex_api",
      "--allow-read", "api:read", "--read-probe", '{"server":"api","tool":"read","arguments":{}}',
      "--allow-read", "codex_api:read", "--read-probe", '{"server":"codex_api","tool":"read","arguments":{}}',
      "--acknowledge-closed-writers",
    ], home);
    const seen: Config[] = [];
    const seam = {
      prepare: async (gateway: Config, scopeOptions: typeof options) => {
        seen.push(gateway);
        return { version: 1 as const, image: "fixture", imageId: "fixture", port: scopeOptions.port, pid: 1, token: "fixture" };
      },
      stop: async () => {}, ensure: async () => {}, check: async () => {},
    };
    await setup(options, seam);
    const migratedJson = await readFile(json, "utf8"), migratedToml = await readFile(toml, "utf8");
    const { api, ...native } = originalJson.mcpServers;
    const gateway = JSON.parse(migratedJson).mcpServers["kz-codemode"];
    assert.match(gateway.url, /\/mcp$/);
    assert.deepEqual(JSON.parse(migratedJson), { ...originalJson, mcpServers: { ...native, "kz-codemode": gateway } });
    const before = TOML.parse(tomlText), after = TOML.parse(migratedToml);
    const originalServers = before.mcp_servers as TOML.JsonMap;
    const servers = after.mcp_servers as TOML.JsonMap;
    assert.match(String((servers["kz-codemode"] as TOML.JsonMap).url), /\/mcp$/);
    delete originalServers.codex_api;
    delete servers["kz-codemode"];
    assert.deepEqual(after, before);
    assert.deepEqual(seen.map((item) => Object.keys(item.servers)), [["api"], ["codex_api"]]);
    assert.deepEqual(seen.map((item) => item.policy.allow), [[{ server: "api", tool: "read" }], [{ server: "codex_api", tool: "read" }]]);
    await setup(options, seam);
    await setup({ ...options, dryRun: true }, seam);
    await assert.rejects(setup({ ...options, migrateServers: ["other"] }, seam), /Roll back before selecting different upstreams/);
    assert.equal(seen.length, 2);
    assert.equal(await readFile(json, "utf8"), migratedJson);
    const manifest = join(options.dir, "manifest.json"), backups = join(options.dir, "backups");
    const originalManifest = await readFile(manifest, "utf8");
    const backupFiles = await readdir(backups);
    const originalBackups = await Promise.all(backupFiles.map((file) => readFile(join(backups, file), "utf8")));
    const metadataEdit = JSON.stringify({ ...JSON.parse(migratedJson), disabledServers: ["off", "other"] });
    await writeFile(json, metadataEdit);
    await assert.rejects(setup({ ...options, force: true, migrateServers: ["other"] }, seam), /Roll back before selecting different upstreams/);
    assert.equal(await readFile(json, "utf8"), metadataEdit);
    assert.equal(await readFile(manifest, "utf8"), originalManifest);
    assert.deepEqual(await readdir(backups), backupFiles);
    assert.deepEqual(await Promise.all(backupFiles.map((file) => readFile(join(backups, file), "utf8"))), originalBackups);
    await writeFile(json, migratedJson.replace('"direct"', '"client-edited"'));
    await assert.rejects(withMigrationLock(options.dir, () => rollbackMigration(options.dir)), /Rollback conflict/);
    assert.match(await readFile(json, "utf8"), /client-edited/);
    await writeFile(json, migratedJson);
    await withMigrationLock(options.dir, () => rollbackMigration(options.dir));
    assert.equal(await readFile(json, "utf8"), jsonText);
    assert.equal(await readFile(toml, "utf8"), tomlText);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("preview retains unsupported and gateway-owned entries without leaking values or doing work", async () => {
  const home = await mkdtemp(join(tmpdir(), "mixed-preview-"));
  try {
    const toml = join(home, "config.toml"), json = join(home, "mcp.json");
    const native = '[mcp_servers.node_repl]\ncommand="node"\nenv_vars=["PRIVATE_INHERITED_NAME"]\nstartup_timeout_sec=120\n';
    const foreign = JSON.stringify({ mcpServers: { "kz-codemode": { url: "https://foreign.invalid/mcp" }, other: { command: "native" } } });
    await writeFile(toml, native);
    await writeFile(json, foreign);
    const cli = (...args: string[]) => spawnSync(process.execPath, [
      join(process.cwd(), "dist/cli.js"), "setup", "--source", toml, "--source", json, "--project", home, ...args,
    ], { env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "xdg") }, encoding: "utf8", timeout: 5000 });
    const unsafeProject = join(home, "logged\nforged\u001b[31m");
    const warning = spawnSync(process.execPath, [join(process.cwd(), "dist/cli.js"), "setup", "--dry-run", "--project", unsafeProject], {
      cwd: home, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "xdg") }, encoding: "utf8", timeout: 5000,
    });
    assert.equal(warning.status, 0, warning.stderr);
    assert.match(warning.stderr, /logged\\nforged\\u001b\[31m/);
    assert.doesNotMatch(warning.stderr, /logged\nforged|\u001b/);
    const preview = cli("--dry-run");
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /node_repl.*unsupported fields.*env_vars.*startup_timeout_sec/);
    assert.doesNotMatch(preview.stdout + preview.stderr, /PRIVATE_INHERITED_NAME|foreign\.invalid/);
    assert.match(preview.stdout, /other.*scope already contains a gateway/);
    assert.match(preview.stdout, /not governed by the gateway allowlist or audit/);
    assert.match(preview.stdout, /0 provider file\(s\), 0 upstream\(s\)/);
    for (const [args, error] of [
      [[], /No compatible upstream servers selected/],
      [["--migrate-server", "node_repl"], /Cannot migrate.*unsupported fields/],
      [["--migrate-server", "absent"], /Unknown --migrate-server/],
      [["--migrate-server", "other"], /Cannot migrate.*scope already contains a gateway/],
      [["--migrate-server", "kz-codemode"], /Cannot migrate.*existing gateway/],
    ] as const) {
      const result = cli(...args);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, error);
    }
    assert.equal(await readFile(toml, "utf8"), native);
    assert.equal(await readFile(json, "utf8"), foreign);
    await assert.rejects(stat(join(home, ".kz-codemode")), { code: "ENOENT" });
    for (const document of [
      '{"mcpServers":{"api":{"command":"node"},"native":{"command":"node","custom":9007199254740993}}}',
      '{"unrelated":9007199254740993,"mcpServers":{"api":{"command":"node"}}}',
    ]) {
      await writeFile(json, document);
      for (const mode of [["--dry-run"], ["--allow-read", "api:read", "--read-probe", '{"server":"api","tool":"read","arguments":{}}', "--acknowledge-closed-writers"]]) {
        const result = cli("--migrate-server", "api", ...mode);
        assert.equal(result.status, 1, result.stdout);
        assert.match(result.stderr, /Cannot safely rewrite JSON numeric values/);
        assert.equal(await readFile(json, "utf8"), document);
      }
    }
    await assert.rejects(stat(join(home, ".kz-codemode")), { code: "ENOENT" });
    await writeFile(json, foreign);
    await writeFile(toml, 'mcp_servers = 2026-12-30T12:30:00Z\n');
    const malformedToml = cli("--dry-run");
    assert.equal(malformedToml.status, 1, malformedToml.stdout);
    assert.match(malformedToml.stderr, /Invalid server map/);
    await writeFile(toml, native);
    for (const [document, error] of [["[]", /Expected source object/], ['{"mcpServers":[]}', /Invalid server map/], ['{', /Invalid source syntax/]] as const) {
      await writeFile(json, document);
      const invalid = cli("--dry-run");
      assert.equal(invalid.status, 1, invalid.stdout);
      assert.match(invalid.stderr, error);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("OAuth dry run does not disclose resource URL query parameters", async () => {
  const home = await mkdtemp(join(tmpdir(), "mixed-oauth-preview-"));
  try {
    const source = join(home, "mcp.json"), mapping = join(home, "oauth.yaml");
    const resource = "https://example.test/mcp?key=PRIVATE_QUERY_VALUE";
    await writeFile(source, JSON.stringify({ mcpServers: { api: { url: resource } } }));
    await writeFile(mapping, JSON.stringify({ version: 1, upstreams: [{
      source: await realpath(source), scope: ["mcpServers"], server: "api", resource, profile: "fixture",
    }] }));
    const result = spawnSync(process.execPath, [join(process.cwd(), "dist/cli.js"), "setup", "--dry-run", "--source", source, "--project", home, "--auth-config", mapping], {
      cwd: home, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "xdg") }, encoding: "utf8", timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /OAuth mapping: .*api/);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_QUERY_VALUE/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
