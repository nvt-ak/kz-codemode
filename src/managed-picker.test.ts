import { test } from "node:test";
import { effectiveDiscoveryTimeoutMs } from "./managed-picker.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("picker selects separately per scope through a real terminal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "picker-pty-"));
  try {
    const runner = join(dir, "runner.mjs");
    const picker = pathToFileURL(join(process.cwd(), "dist/managed-picker.js")).href;
    const upstream = join(process.cwd(), "dist/mock-upstream.js");
    await writeFile(runner, `import {appendFileSync} from 'node:fs';
import {pickScopes,createDiscoveryProgress} from ${JSON.stringify(picker)};
const spec = {transport:'stdio',command:process.env.FAILURE ? ${JSON.stringify(join(dir, "missing-command"))} : ${JSON.stringify(process.execPath)},args:process.env.FAILURE ? [] : [${JSON.stringify(upstream)}]};
const scopes = [0,1].map(i => { const scope={path:['project'+i,'mcpServers'],entries:{},servers:{api:spec}}; return {source:{path:'/fixture'+i,real:'/fixture'+i,scopes:[scope]},scope}; });
const progressLog=process.env.PROGRESS_LOG;
const progress=createDiscoveryProgress(text=>appendFileSync(progressLog,JSON.stringify(text)+'\\n'),callback=>{callback();return {stop(){appendFileSync(progressLog,JSON.stringify('stop')+'\\n');}};});
const result=await pickScopes(scopes,[],undefined,progress); console.log('RESULT '+JSON.stringify([...result.values()]));`);
    const script = `set timeout 20\nspawn $env(NODE_BINARY) $env(RUNNER)\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "1,2\\r"\nexpect "Grant these"\nsend "yes\\r"\nexpect "Choose a selected tool"\nsend "1\\r"\nexpect "value (string;"\nsend "hello\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "2\\r"\nexpect "Grant these"\nsend "yes\\r"\nexpect "Choose a selected tool"\nsend "1\\r"\nexpect "JSON object arguments"\nsend "{}\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Close all providers"\nsend "yes\\r"\nexpect eof\nset result [wait]\nexit [lindex $result 3]\n`;
    const result = spawnSync("/usr/bin/expect", ["-c", script], { encoding: "utf8", timeout: 30000, env: { ...process.env, NODE_BINARY: process.execPath, RUNNER: runner, PROGRESS_LOG: join(dir, "progress.log") } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const line = result.stdout.split(/\r?\n/).find(line => line.startsWith("RESULT "));
    assert.ok(line, result.stdout);
    const selections = JSON.parse(line.slice(7));
    assert.deepEqual(selections[0].approvals.map((v: { tool: string }) => v.tool), ["first", "second".repeat(100)]);
    assert.deepEqual(selections[1].approvals.map((v: { tool: string }) => v.tool), ["second".repeat(100)]);
    assert.deepEqual(selections[0].probe.arguments, { value: "hello" });
    const progressEvents = await readFile(join(dir, "progress.log"), "utf8");
    assert.ok((progressEvents.match(/api: connecting/g) ?? []).length >= 2);
    assert.equal((progressEvents.match(/listing tools/g) ?? []).length, 2);
    assert.equal((progressEvents.match(/stop/g) ?? []).length, 2);
    const cancelled = spawnSync("/usr/bin/expect", ["-c", `set timeout 20\nspawn $env(NODE_BINARY) $env(RUNNER)\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "\\r"\nexpect eof\nset result [wait]\nexit [lindex $result 3]\n`], { encoding: "utf8", timeout: 30000, env: { ...process.env, NODE_BINARY: process.execPath, RUNNER: runner, PROGRESS_LOG: join(dir, "cancel-progress.log") } });
    assert.notEqual(cancelled.status, 0, cancelled.stdout);
    assert.match(cancelled.stdout, /Setup cancelled/);
    const cancelledEvents = await readFile(join(dir, "cancel-progress.log"), "utf8");
    assert.match(cancelledEvents, /api: connecting/);
    assert.match(cancelledEvents, /stop/);
    const failed = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(RUNNER)\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect eof\nset result [wait]\nexit [lindex $result 3]\n`], { encoding: "utf8", timeout: 15000, env: { ...process.env, NODE_BINARY: process.execPath, RUNNER: runner, FAILURE: "1", PROGRESS_LOG: join(dir, "failure-progress.log") } });
    assert.notEqual(failed.status, 0, failed.stdout);
    assert.match(failed.stdout, /configured command was not found/);
    const failedEvents = await readFile(join(dir, "failure-progress.log"), "utf8");
    assert.match(failedEvents, /api: connecting/);
    assert.match(failedEvents, /stop/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("discovery timeout preserves omitted setup defaults and explicit override precedence", () => {
  assert.equal(effectiveDiscoveryTimeoutMs(), 120_000);
  assert.equal(effectiveDiscoveryTimeoutMs(undefined), 120_000);
  assert.equal(effectiveDiscoveryTimeoutMs(45_000), 45_000);
});
