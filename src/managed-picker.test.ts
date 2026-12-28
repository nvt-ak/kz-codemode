import { test } from "node:test";
import { effectiveDiscoveryTimeoutMs, paginationSmokeDefault } from "./managed-picker.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("pagination smoke defaults are small and satisfy declared numeric constraints", () => {
  assert.equal(paginationSmokeDefault({ type: "integer" }), 1);
  assert.equal(paginationSmokeDefault({ type: ["integer", "null"], minimum: 3 }), 3);
  assert.equal(paginationSmokeDefault({ type: "integer", minimum: 3, maximum: 3 }), 3);
  assert.equal(paginationSmokeDefault({ type: "number", exclusiveMinimum: 1, maximum: 2 }), 2);
  assert.equal(paginationSmokeDefault({ type: "integer", multipleOf: 2 }), 2);
  assert.equal(paginationSmokeDefault({ type: "number", multipleOf: 0.6, minimum: 2, maximum: 4 }), 3);
  assert.equal(paginationSmokeDefault({ type: "integer", multipleOf: 0.6, minimum: 2, maximum: 4 }), 3);
  assert.equal(paginationSmokeDefault({ type: "integer", exclusiveMinimum: 1, maximum: 2 }), 2);
  assert.equal(paginationSmokeDefault({ type: "number", exclusiveMinimum: 1, maximum: 1.5 }), undefined);
  assert.equal(paginationSmokeDefault({ type: "integer", enum: [1000, 2] }), 2);
  assert.equal(paginationSmokeDefault({ type: "integer", const: 4 }), 4);
  assert.equal(paginationSmokeDefault({ type: "integer", minimum: 5, maximum: 4 }), undefined);
  assert.equal(paginationSmokeDefault({ type: "string", enum: ["large"] }), undefined);
  assert.equal(paginationSmokeDefault({ type: "integer", anyOf: [{ minimum: 1 }] }), undefined);
});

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
    const script = `set timeout 20\nspawn $env(NODE_BINARY) $env(RUNNER)\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "1,2\\r"\nexpect "Grant these"\nsend "yes\\r"\nexpect "Choose a selected tool"\nsend "1\\r"\nexpect "Cancel"\nsend "\\r"\nexpect "value value (hidden):"\nsend "hello\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "2\\r"\nexpect "Grant these"\nsend "yes\\r"\nexpect "Choose a selected tool"\nsend "1\\r"\nexpect "JSON object arguments"\nsend "{}\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Close all providers"\nsend "yes\\r"\nexpect eof\nset result [wait]\nexit [lindex $result 3]\n`;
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

 test("schema menus accept arrows, empty strings and cancellation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "picker-menu-"));
  try {
    const fixture = join(dir, "fixture.cjs"), runner = join(dir, "runner.mjs");
    await writeFile(fixture, `const r=require('readline').createInterface({input:process.stdin});r.on('line',s=>{const q=JSON.parse(s);if(q.id===undefined)return;let result=q.method==='initialize'?{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}}:{tools:[{name:'probe',inputSchema:{type:'object',properties:{flag:{type:'boolean'},mode:{type:'string',enum:['first','second']},optional:{type:'string'},text:{type:'string'},nested:{type:'object'},limit:{type:'integer',minimum:1,maximum:10,default:9},pageSize:{type:'integer',minimum:5,maximum:5},perPage:{type:'integer',minimum:1,maximum:10},project:{type:'string',default:'secret-project'},count:{type:'integer'},toString:{type:'integer'}},required:process.env.REQUIRED_OBJECT?['flag','mode','text','pageSize']:['flag','mode','text']}}]};console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));});`);
    const picker = pathToFileURL(join(process.cwd(), "dist/managed-picker.js")).href;
    await writeFile(runner, `import {pickScopes} from ${JSON.stringify(picker)};const scope={path:['mcpServers'],entries:{},servers:{api:{transport:'stdio',command:process.execPath,args:[${JSON.stringify(fixture)}],env:process.env.REQUIRED_OBJECT?{REQUIRED_OBJECT:'1'}:{}}}};try {const result=await pickScopes([{source:{path:'/fixture',real:'/fixture',scopes:[scope]},scope}],[]);console.log('RESULT '+JSON.stringify([...result.values()]));}catch(e){console.log(e.message);process.exitCode=1;}finally{console.log('RAW '+Boolean(process.stdin.isRaw));}`);
    const prefix = `set timeout 10\nspawn $env(NODE_BINARY) $env(RUNNER)\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "1\\r"\nexpect "Grant these"\nsend "yes\\r"\nexpect "Choose a selected tool"\nsend "1\\r"\nexpect "Cancel"\n`;
    const env = { ...process.env, NODE_BINARY: process.execPath, RUNNER: runner };
    const script = prefix + `send "\\r"\nexpect "Option 2: false"\nsend "\\033\\[B\\r"\nexpect "mode (string)"\nexpect "Cancel"\nsend "\\r"\nexpect {Option 2: "second"}\nsend "\\033\\[B\\r"\nexpect "optional (string)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "text (string)"\nexpect "Cancel"\nsend "\\r"\nexpect "text value (hidden):"\nsend "\\r"\nexpect "nested (object)"\nexpect "Skip field"\nsend "\\r"\nexpect "limit (integer)"\nexpect "Use smoke default (1)"\nsend "\\r"\nexpect "pageSize (integer)"\nexpect "Use smoke default (5)"\nsend "\\r"\nexpect "perPage (integer)"\nexpect "Enter value"\nsend "\\033\\[B\\r"\nexpect "perPage value (hidden):"\nsend "7\\r"\nexpect "project (string)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "count (integer)"\nexpect "Skip field"\nsend "\\r"\nexpect "count value (hidden):"\nsend "7\\r"\nexpect "toString (integer)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Close all providers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`;
    const result = spawnSync("/usr/bin/expect", ["-c", script], { env, encoding: "utf8", timeout: 15000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const fullJsonResult = result.stdout.match(/RESULT (.*)/);
    assert.ok(fullJsonResult);
    assert.deepEqual(JSON.parse(fullJsonResult[1])[0].probe.arguments, { flag: false, mode: "second", text: "", limit: 1, pageSize: 5, perPage: 7, count: 7 });
    assert.match(result.stdout, /Applied pagination smoke defaults: limit=1/);
    assert.doesNotMatch(result.stdout.split("RESULT ")[0], /HIDDEN_SECRET/);
    const selections = prefix + `send "\\r"\nexpect "Option 2: false"\nsend "\\033\\[B\\r"\nexpect "mode (string)"\nexpect "Cancel"\nsend "\\r"\nexpect {Option 2: "second"}\nsend "\\033\\[B\\r"\nexpect "optional (string)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "text (string)"\nexpect "Cancel"\nsend "\\r"\nexpect "text value (hidden):"\nsend "\\r"\nexpect "nested (object)"\nexpect "Skip field"\nsend "\\r"\nexpect "limit (integer)"\nexpect "Use smoke default (1)"\nsend "\\r"\nexpect "pageSize (integer)"\nexpect "Use smoke default (5)"\nsend "\\r"\nexpect "perPage (integer)"\nexpect "Advanced full JSON"\nsend "\\033\\[B\\033\\[B\\033\\[B\\r"\nexpect "JSON object arguments"\nsend {{"flag":false,"mode":"second","text":"","project":"chosen"}}\nsend "\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Targets and selected permissions"\nexpect "Close all providers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`;
    const selected = spawnSync("/usr/bin/expect", ["-c", selections], { env, encoding: "utf8", timeout: 15000 });
    assert.equal(selected.status, 0, selected.stdout + selected.stderr);
    const output = selected.stdout.match(/RESULT (.*)/);
    assert.ok(output);
    assert.deepEqual(JSON.parse(output[1])[0].probe.arguments, { flag: false, mode: "second", text: "", project: "chosen" });
    assert.doesNotMatch(selected.stdout, /Applied pagination smoke defaults/);
    const cancel = spawnSync("/usr/bin/expect", ["-c", prefix + `send "\\033\\[A\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { env, encoding: "utf8", timeout: 15000 });
    assert.equal(cancel.status, 1, cancel.stdout + cancel.stderr);
    assert.match(cancel.stdout, /Setup cancelled/);
    assert.match(cancel.stdout, /RAW false/);
    const requiredScript = prefix + `send "\\033\\[B\\r"\nexpect "JSON object arguments"\nsend {{"flag":false,"mode":"second","text":"","nested":{"key":"secret-object-value"},"pageSize":5}}\nsend "\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Targets and selected permissions"\nexpect "Close all providers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`;
    const paginationScript = prefix + `send "\\r"\nexpect "Option 2: false"\nsend "\\033\\[B\\r"\nexpect "mode (string)"\nexpect "Cancel"\nsend "\\r"\nexpect {Option 2: "second"}\nsend "\\033\\[B\\r"\nexpect "optional (string)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "text (string)"\nexpect "Cancel"\nsend "\\r"\nexpect "text value (hidden):"\nsend "\\r"\nexpect "nested (object)"\nexpect "Skip field"\nsend "\\r"\nexpect "limit (integer)"\nexpect "Omit field (use upstream behavior; may return a large response)"\nsend "\\033\\[B\\033\\[B\\r"\nexpect "pageSize (integer)"\nexpect "Use smoke default (5)"\nsend "\\r"\nexpect "perPage (integer)"\nexpect "Omit field (use upstream behavior; may return a large response)"\nsend "\\033\\[B\\033\\[B\\r"\nexpect "project (string)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "count (integer)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "toString (integer)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "Approve running this probe through the managed gateway during setup? The tool may have side effects. \\[yes/cancel\\]:"\nsend "yes\\r"\nexpect "Targets and selected permissions"\nexpect "Close all providers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`;
    const pagination = spawnSync("/usr/bin/expect", ["-c", paginationScript], { env, encoding: "utf8", timeout: 15000 });
    assert.equal(pagination.status, 0, pagination.stdout + pagination.stderr);
    const paginationOutput = pagination.stdout.match(/RESULT (.*)/);
    assert.ok(paginationOutput);
    assert.deepEqual(JSON.parse(paginationOutput[1])[0].probe.arguments, { flag: false, mode: "second", text: "", pageSize: 5 });
    assert.doesNotMatch(pagination.stdout, /Applied pagination smoke defaults: limit=/);
    assert.doesNotMatch(pagination.stdout.split("RESULT ")[0], /secret-project/);
    assert.match(pagination.stdout, /Applied pagination smoke defaults: pageSize=5/);
    assert.doesNotMatch(pagination.stdout, /secret-project/);
    const requiredDefaultScript = prefix + `send "\\r"\nexpect "Option 2: false"\nsend "\\033\\[B\\r"\nexpect "mode (string)"\nexpect "Cancel"\nsend "\\r"\nexpect {Option 2: "second"}\nsend "\\033\\[B\\r"\nexpect "optional (string)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "text (string)"\nexpect "Cancel"\nsend "\\r"\nexpect "text value (hidden):"\nsend "\\r"\nexpect "nested (object)"\nexpect "Skip field"\nsend "\\r"\nexpect "limit (integer)"\nexpect "Omit field"\nsend "\\033\\[B\\033\\[B\\r"\nexpect "pageSize (integer)"\nexpect "Use smoke default (5)"\nsend "\\r"\nexpect "perPage (integer)"\nexpect "Omit field"\nsend "\\033\\[B\\033\\[B\\r"\nexpect "project (string)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "count (integer)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "toString (integer)"\nexpect "Skip field"\nsend "\\033\\[B\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Targets and selected permissions"\nexpect "Close all providers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`;
    const requiredDefault = spawnSync("/usr/bin/expect", ["-c", requiredDefaultScript], { env: { ...env, REQUIRED_OBJECT: "1" }, encoding: "utf8", timeout: 15000 });
    assert.equal(requiredDefault.status, 0, requiredDefault.stdout + requiredDefault.stderr);
    const requiredDefaultOutput = requiredDefault.stdout.match(/RESULT (.*)/);
    assert.ok(requiredDefaultOutput);
    assert.deepEqual(JSON.parse(requiredDefaultOutput[1])[0].probe.arguments, { flag: false, mode: "second", text: "", pageSize: 5 });
    const required = spawnSync("/usr/bin/expect", ["-c", requiredScript], { env: { ...env, REQUIRED_OBJECT: "1" }, encoding: "utf8", timeout: 15000 });
    assert.equal(required.status, 0, required.stdout + required.stderr);
    const requiredOutput = required.stdout.match(/RESULT (.*)/);
    assert.ok(requiredOutput);
    assert.deepEqual(JSON.parse(requiredOutput[1])[0].probe.arguments, { flag: false, mode: "second", text: "", nested: { key: "secret-object-value" }, pageSize: 5 });
    assert.doesNotMatch(required.stdout.split("RESULT ")[0], /secret-object-value/);
    assert.match(required.stdout, /RAW false/);
    for (const sequence of [
      `send "\\r"\nexpect "Option 2: false"\nsend "\\033\\[A\\r"`,
      `send "\\r"\nexpect "Option 2: false"\nsend "\\r"\nexpect "mode (string)"\nexpect "Cancel"\nsend "\\r"\nexpect {Option 2: "second"}\nsend "\\033\\[A\\r"`,
      `send "\\004"`,
      `send "\\033"`,
    ]) {
      const interrupted = spawnSync("/usr/bin/expect", ["-c", prefix + sequence + `\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { env, encoding: "utf8", timeout: 15000 });
      assert.equal(interrupted.status, 1, interrupted.stdout + interrupted.stderr);
      assert.match(interrupted.stdout, /Setup cancelled/);
      assert.match(interrupted.stdout, /RAW false/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("discovery timeout preserves omitted setup defaults and explicit override precedence", () => {
  assert.equal(effectiveDiscoveryTimeoutMs(), 120_000);
  assert.equal(effectiveDiscoveryTimeoutMs(undefined), 120_000);
  assert.equal(effectiveDiscoveryTimeoutMs(45_000), 45_000);
});
