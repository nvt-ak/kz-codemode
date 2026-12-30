import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("CLI picker isolates conflicting upstreams, hides inputs and cancels before cutover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "picker-cli-"));
  try {
    const a = join(dir, "a"), b = join(dir, "b"), home = join(dir, "home");
    await Promise.all([mkdir(a), mkdir(b), mkdir(home)]);
    const first = join(a, "mcp.json"), second = join(b, "mcp.json"), log = join(dir, "events");
    const fixture = join(dir, "upstream.cjs");
    await writeFile(fixture, `const fs=require('fs'),rl=require('readline').createInterface({input:process.stdin}); const log=(x)=>fs.appendFileSync(process.env.LOG,process.env.SCOPE+':'+x+'\\n'); log('start'); process.on('exit',()=>log('exit')); rl.on('line',line=>{let q=JSON.parse(line);if(q.id===undefined)return; if(q.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}}));else if(q.method==='tools/list'){log('list');console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{tools:[{name:process.env.SCOPE,description:'CATALOG_BEGIN\\u001b[31m\\u202e'+ 'x'.repeat(400)+'OVERSIZE_TAIL_MARKER',inputSchema:{type:'object',properties:{value:{type:'string',default:'DONT_SHOW_DEFAULT'}},required:['value','extra']}}]}}));}else if(q.method==='tools/call'){log('CALL');console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{content:[]}}));}});`);
    const source = (scope: string) => JSON.stringify({ mcpServers: { same: { command: process.execPath, args: [fixture], env: { SCOPE: scope, LOG: log } } } });
    const one = source("ONE"), two = source("TWO");
    await writeFile(first, one); await writeFile(second, two);
    const script = `set timeout 20\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(FIRST) --source $env(SECOND)\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "1\\r"\nexpect "Grant these"\nsend "yes\\r"\nexpect "Choose a selected tool"\nsend "1\\r"\nexpect "Cancel"\nsend "\\r"\nexpect "value value (hidden):"\nsend "invalid\\r"\nexpect "Arguments do not match"\nexpect "Cancel"\nsend "\\033\\[B\\r"\nexpect "JSON object arguments"\nsend {{\"value\":\"SECRET_VALUE\",\"extra\":\"x\"}}\nsend "\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "1\\r"\nexpect "Grant these"\nsend "yes\\r"\nexpect "Choose a selected tool"\nsend "1\\r"\nexpect "Cancel"\nsend "\\033\\[B\\r"\nexpect "JSON object arguments"\nsend {{\"value\":\"\",\"extra\":\"x\"}}\nsend "\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Close all providers"\nsend "\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`;
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config"), NODE_BINARY: process.execPath, CLI: join(process.cwd(), "dist/cli.js"), FIRST: first, SECOND: second };
    const subset = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(FIRST) --source $env(SECOND)\nexpect "Migrate which servers"\nsend "1\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend -- "\\003"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 15000, env });
    assert.equal(subset.status, 1, subset.stdout + subset.stderr);
    assert.match(subset.stdout, /Retain .*not selected/);
    const subsetEvents = await readFile(log, "utf8");
    assert.match(subsetEvents, /ONE:list/);
    assert.doesNotMatch(subsetEvents, /TWO:start|CALL/);
    const result = spawnSync("/usr/bin/expect", ["-c", script], { encoding: "utf8", timeout: 30000, env });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /Setup cancelled; provider files unchanged/);
    assert.doesNotMatch(result.stdout, /SECRET_VALUE|DONT_SHOW_DEFAULT/);
    assert.match(result.stdout, /CATALOG_BEGIN/);
    assert.doesNotMatch(result.stdout, /\u202e|OVERSIZE_TAIL_MARKER/);
    const events = await readFile(log, "utf8");
    assert.match(events, /ONE:list/); assert.match(events, /TWO:list/); assert.doesNotMatch(events, /CALL/);
    assert.match(events, /ONE:exit/); assert.match(events, /TWO:exit/);
    for (const action of ['send -- "\\003"', 'send -- "\\004"']) {
      const interrupted = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(FIRST)\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\n${action}\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 15000, env });
      assert.notEqual(interrupted.status, 0, interrupted.stdout);
      assert.match(interrupted.stdout, /Setup cancelled; provider files unchanged/);
    }
    assert.equal(await readFile(first, "utf8"), one); assert.equal(await readFile(second, "utf8"), two);
    const automation = spawnSync(process.execPath, [env.CLI, "setup", "--source", first, "--source", second, "--dry-run", "--migrate-server", "same"], { encoding: "utf8", env });
    assert.notEqual(automation.status, 0); assert.match(automation.stderr, /Ambiguous --migrate-server/);
    const slow = join(dir, "slow.cjs"), slowSource = join(a, ".mcp.json"), pidFile = join(dir, "pid");
    await writeFile(slow, `require('fs').writeFileSync(process.env.PIDFILE,String(process.pid)); process.stdin.resume();`);
    const slowText = JSON.stringify({ mcpServers: { slow: { command: process.execPath, args: [slow], env: { PIDFILE: pidFile } } } });
    await writeFile(slowSource, slowText);
    const interrupted = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(SLOW)\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect "Scope "\nwhile {![file exists $env(PIDFILE)]} {after 10}\nsend -- "\\003"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 15000, env: { ...env, SLOW: slowSource, PIDFILE: pidFile } });
    assert.notEqual(interrupted.status, 0, interrupted.stdout);
    assert.match(interrupted.stdout, /Setup cancelled; provider files unchanged/);
    const pid = Number(await readFile(pidFile, "utf8"));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
    assert.equal(await readFile(slowSource, "utf8"), slowText);
    const cycle = join(dir, "cycle.cjs"), cycleSource = join(b, ".mcp.json");
    await writeFile(cycle, `const rl=require('readline').createInterface({input:process.stdin}); rl.on('line',l=>{const q=JSON.parse(l);if(q.id===undefined)return;const result=q.method==='initialize'?{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'cycle',version:'1'}}:{tools:[],nextCursor:'same'};console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));});`);
    const cycleText = JSON.stringify({ mcpServers: { cycle: { command: process.execPath, args: [cycle] } } });
    await writeFile(cycleSource, cycleText);
    const cyclic = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(CYCLE)\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 15000, env: { ...env, CYCLE: cycleSource } });
    assert.notEqual(cyclic.status, 0, cyclic.stdout);
    assert.match(cyclic.stdout, /tool catalog request failed/);
    assert.equal(await readFile(cycleSource, "utf8"), cycleText);
    await rm(pidFile);
    const timeoutTest = `import {connectCatalog} from ${JSON.stringify(new URL("./upstream-catalog.js", import.meta.url).href)}; const spec={transport:'stdio',command:process.execPath,args:[process.env.SLOW_SCRIPT],env:{PIDFILE:process.env.PIDFILE}}; try { await connectCatalog(spec,AbortSignal.timeout(500)); process.exitCode=2; } catch { console.log('timed out'); }`;
    const timed = spawnSync(process.execPath, ["--input-type=module", "-e", timeoutTest], { encoding: "utf8", timeout: 5000, env: { ...env, SLOW_SCRIPT: slow, PIDFILE: pidFile } });
    assert.equal(timed.status, 0, timed.stderr); assert.match(timed.stdout, /timed out/);
    const timedPid = Number(await readFile(pidFile, "utf8"));
    assert.throws(() => process.kill(timedPid, 0), /ESRCH/);

    const missingSource = join(a, ".mcp.json");
    await writeFile(missingSource, JSON.stringify({ mcpServers: { missing: { command: join(dir, "not-installed") } } }));
    const missingResult = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(MISSING)\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 15000, env: { ...env, MISSING: missingSource } });
    assert.notEqual(missingResult.status, 0, missingResult.stdout);
    assert.match(missingResult.stdout, /configured command was not found/);
    assert.doesNotMatch(missingResult.stdout, /not-installed|ENOENT/);
    const hostileSource = join(a, ".mcp.json");
    await writeFile(hostileSource, JSON.stringify({ mcpServers: { ["oops\u001b[31mSECRET\u202e"]: { command: join(dir, "not-installed") } } }));
    const hostile = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(HOSTILE)\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 15000, env: { ...env, HOSTILE: hostileSource } });
    assert.notEqual(hostile.status, 0, hostile.stdout);
    assert.match(hostile.stdout, /configured command was not found/);
    assert.doesNotMatch(hostile.stdout, /\u202e|not-installed/);
    assert.equal(await readFile(hostileSource, "utf8"), JSON.stringify({ mcpServers: { ["oops\u001b[31mSECRET\u202e"]: { command: join(dir, "not-installed") } } }));

    const invalidHandshake = join(dir, "invalid-handshake.cjs"), invalidSource = join(a, ".mcp.json");
    await writeFile(invalidHandshake, `const rl=require('readline').createInterface({input:process.stdin});rl.on('line',l=>{const q=JSON.parse(l);if(q.id!==undefined)console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{protocolVersion:'not-a-supported-version',capabilities:{},serverInfo:{name:'invalid',version:'1'}}}));});`);
    await writeFile(invalidSource, JSON.stringify({ mcpServers: { invalid: { command: process.execPath, args: [invalidHandshake] } } }));
    const invalid = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(INVALID) --discovery-timeout-ms 2000\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 15000, env: { ...env, INVALID: invalidSource } });
    assert.notEqual(invalid.status, 0, invalid.stdout);
    assert.match(invalid.stdout, /MCP handshake failed/);
    assert.doesNotMatch(invalid.stdout, /not-a-supported-version/);
    assert.equal(await readFile(invalidSource, "utf8"), JSON.stringify({ mcpServers: { invalid: { command: process.execPath, args: [invalidHandshake] } } }));

    const badCatalog = join(dir, "bad-catalog.cjs"), badCatalogSource = join(a, ".mcp.json");
    await writeFile(badCatalog, `const rl=require('readline').createInterface({input:process.stdin});rl.on('line',l=>{const q=JSON.parse(l);if(q.id===undefined)return;if(q.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'bad',version:'1'}}}));else if(q.method==='tools/list')console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,error:{code:-32000,message:'CATALOG_SECRET'}}));});`);
    await writeFile(badCatalogSource, JSON.stringify({ mcpServers: { bad: { command: process.execPath, args: [badCatalog] } } }));
    const bad = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(BAD)\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 15000, env: { ...env, BAD: badCatalogSource } });
    assert.notEqual(bad.status, 0, bad.stdout);
    assert.match(bad.stdout, /tool catalog request failed/);
    assert.doesNotMatch(bad.stdout, /CATALOG_SECRET|-32000/);
    assert.equal(await readFile(badCatalogSource, "utf8"), JSON.stringify({ mcpServers: { bad: { command: process.execPath, args: [badCatalog] } } }));

    const delayed = join(dir, "delayed.cjs"), delayedSource = join(a, ".mcp.json");
    await writeFile(delayed, `const rl=require('readline').createInterface({input:process.stdin});rl.on('line',l=>{const q=JSON.parse(l);if(q.id===undefined)return;if(q.method==='initialize')setTimeout(()=>console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'delayed',version:'1'}}})),500);else if(q.method==='tools/list')console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{tools:[{name:'read',inputSchema:{type:'object',properties:{}}}]}}));});`);
    const delayedSpec = { command: process.execPath, args: [delayed] };
    await writeFile(delayedSource, JSON.stringify({ mcpServers: { delayed: delayedSpec } }));
    const delayedResult = spawnSync("/usr/bin/expect", ["-c", `set timeout 10\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(DELAYED) --discovery-timeout-ms 100\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 15000, env: { ...env, DELAYED: delayedSource } });
    assert.notEqual(delayedResult.status, 0, delayedResult.stdout);
    assert.match(delayedResult.stdout, /Discovery timed out for delayed after 100ms/);
    assert.equal(await readFile(delayedSource, "utf8"), JSON.stringify({ mcpServers: { delayed: delayedSpec } }));
    if (process.env.KZ_TEST_DOCKER_CUTOVER === "1") {
      const dockerSource = join(dir, "mcp.json");
      await writeFile(dockerSource, one);
      const cutover = spawnSync("/usr/bin/expect", ["-c", `set timeout 180\nspawn $env(NODE_BINARY) $env(CLI) setup --source $env(SOURCE)\nexpect "Migrate which servers"\nsend "all\\r"\nexpect "Connect to configured MCP servers"\nsend "yes\\r"\nexpect "Select read capabilities"\nsend "1\\r"\nexpect "Grant these"\nsend "yes\\r"\nexpect "Choose a selected tool"\nsend "1\\r"\nexpect "Cancel"\nsend "\\033\\[B\\r"\nexpect "JSON object arguments"\nsend {{"value":"fixture","extra":"x"}}\nsend "\\r"\nexpect "Approve running this probe"\nsend "yes\\r"\nexpect "Close all providers"\nsend "yes\\r"\nexpect eof\nset r [wait]\nexit [lindex $r 3]\n`], { encoding: "utf8", timeout: 200000, env: { ...env, SOURCE: dockerSource, DOCKER_CONFIG: process.env.DOCKER_CONFIG } });
      try {
        assert.equal(cutover.status, 0, cutover.stdout + cutover.stderr);
        assert.match(await readFile(dockerSource, "utf8"), /kz-codemode/);
        assert.match(await readFile(log, "utf8"), /CALL/);
      } finally {
        const rollback = spawnSync(process.execPath, [env.CLI, "rollback"], { encoding: "utf8", env, timeout: 20000 });
        assert.equal(rollback.status, 0, rollback.stdout + rollback.stderr);
      }
      assert.equal(await readFile(dockerSource, "utf8"), one);
    }
  } finally {
    async function unprotect(path: string): Promise<void> {
      const info = await lstat(path);
      if (!info.isDirectory()) return;
      await chmod(path, 0o700);
      for (const name of await readdir(path)) await unprotect(join(path, name));
    }
    await unprotect(dir);
    await rm(dir, { recursive: true, force: true });
  }
});
