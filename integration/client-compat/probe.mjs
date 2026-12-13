// Model-free T08 probe (no billed client calls).
//
// Proves the *shipped CLI gateway* end to end through the MCP SDK, and
// additionally exercises each real client's own config/transport layer
// without a model turn:
//   - Claude Code: `claude mcp add-json` + `claude mcp list` (health
//     check = initialize + tools/list) under a temp CLAUDE_CONFIG_DIR.
//   - Codex: `codex mcp get/list` under a temp CODEX_HOME (config-shape
//     proof only; Codex offers no model-free connect probe, so wire
//     confirmation is left to run-clients.mjs).
// This file is NOT real-client evidence; it validates the harness and
// gateway contract before any billed run. Run: node integration/client-compat/probe.mjs
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  POLICIES,
  countCalls,
  freePort,
  gatewayYaml,
  makeWorkspace,
  readCounters,
  startGatewayProcess,
  versions,
} from "./harness.mjs";

const checks = [];
function check(name, pass, detail = "") {
  checks.push({ name, pass: Boolean(pass), detail: String(detail).slice(0, 300) });
  console.log(`${pass ? "ok" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}
const exec = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 30000);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.once("error", (err) => resolve({ code: -1, stdout, stderr: String(err) }));
  });

const textOf = (res) =>
  (res.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
const jsonText = (res) => JSON.parse(textOf(res));

const HAPPY_CODE = `
const task = mcp.json(await mcp.call("tasks", "get_task", { id: "TASK-001" }));
const [docsR, compsR] = await Promise.all([
  mcp.call("docs", "search_docs", { query: task.docQuery }),
  mcp.call("graph", "find_components", { taskId: task.taskId }),
]);
const comp = mcp.json(compsR).components[0];
const [docR, impactR, testsR] = await Promise.all([
  mcp.call("docs", "read_doc", { docId: "DOC-A" }),
  mcp.call("graph", "get_impact", { component: comp }),
  mcp.call("graph", "get_tests", { component: comp }),
]);
return { task, docs: mcp.json(docsR), doc: mcp.json(docR), components: mcp.json(compsR), impact: mcp.json(impactR), tests: mcp.json(testsR) };
`;

async function main() {
  const ws = await makeWorkspace();
  const gateway = await startGatewayProcess(ws).catch(async (err) => {
    await ws.cleanup();
    throw err;
  });
  const discovery = new Client({ name: "kz-t08-probe", version: "1" });
  const native = new Client({ name: "kz-t08-probe-native", version: "1" });
  try {
    await discovery.connect(new StreamableHTTPClientTransport(new URL(gateway.url)));
    const listed = (await discovery.listTools()).tools.map((t) => t.name);
    check("discovery lists search/describe/execute", listed.includes("execute"), listed.join(","));

    const search = jsonText(
      await discovery.callTool({ name: "search", arguments: { query: "get_task" } }),
    );
    check(
      "search is permission-aware (allowed)",
      search.some((r) => r.originalName === "get_task" && r.permission.allowed === true),
    );

    const described = jsonText(
      await discovery.callTool({ name: "describe", arguments: { name: search[0].name } }),
    );
    check(
      "describe returns schema + toolRef",
      described.toolRef?.tool === "get_task" && described.tool?.inputSchema?.type === "object",
      JSON.stringify(described.toolRef),
    );
    let unknownFailed = false;
    try {
      const res = await discovery.callTool({ name: "describe", arguments: { name: "t_nope" } });
      unknownFailed = res.isError === true;
    } catch {
      unknownFailed = true;
    }
    check("describe unknown tool errors (no silent null)", unknownFailed);

    // Happy execute: representative bundle across 3 upstreams.
    let before = await readCounters(ws.countersPath);
    const happy = jsonText(
      await discovery.callTool({ name: "execute", arguments: { code: HAPPY_CODE } }),
    );
    const happyText = JSON.stringify(happy);
    check(
      "execute returns correct bundle",
      happy.status === "succeeded" &&
        happyText.includes("TASK-001") &&
        happyText.includes("SYNTHETIC-BODY-DOC-A") &&
        happyText.includes("COMP-A") &&
        happyText.includes("svc-a") &&
        happyText.includes("test_comp_a"),
      `status=${happy.status}`,
    );
    let after = await readCounters(ws.countersPath);
    check(
      "upstream counters: each workflow tool called once",
      ["get_task", "search_docs", "read_doc", "find_components", "get_impact", "get_tests"].every(
        (t) => countCalls(after, t === "get_task" ? "tasks" : t.startsWith("get_") || t === "find_components" ? "graph" : "docs", t) === 1,
      ),
      JSON.stringify(after.map((r) => `${r.server}.${r.tool}`)),
    );

    // Revoke two tools: literal preflight must report both, dispatch none.
    await gateway.setPolicy(POLICIES.denyTestsAndRead);
    before = after;
    const blocked = jsonText(
      await discovery.callTool({
        name: "execute",
        arguments: {
          code: `await mcp.call("docs", "read_doc", { docId: "DOC-A" }); return await mcp.call("graph", "get_tests", { component: "COMP-A" });`,
        },
      }),
    );
    after = await readCounters(ws.countersPath);
    const deniedTools = (blocked.error?.details?.denied ?? []).map((d) => `${d.server}.${d.tool}`);
    check(
      "preflight reports both denied literals",
      blocked.status === "blocked" && deniedTools.length === 2,
      deniedTools.join(","),
    );
    check(
      "preflight denial dispatches nothing upstream",
      after.length === before.length,
      `counters ${before.length} -> ${after.length}`,
    );
    check(
      "denial carries exact configSuggestions, policy untouched",
      Array.isArray(blocked.error?.details?.configSuggestions?.policy?.allow),
      JSON.stringify(blocked.error?.details?.configSuggestions),
    );

    // Dynamic reference: runtime broker check must still deny pre-dispatch.
    const dyn = jsonText(
      await discovery.callTool({
        name: "execute",
        arguments: {
          code: `const t = "get_" + "tests"; return await mcp.call("graph", t, { component: "COMP-A" });`,
        },
      }),
    );
    after = await readCounters(ws.countersPath);
    check(
      "dynamic denied ref blocked at dispatch, no upstream call",
      dyn.status === "blocked" && after.length === before.length,
      `status=${dyn.status} code=${dyn.error?.code}`,
    );

    // Native parity under the same revoked policy (same gateway snapshot).
    await native.connect(
      new StreamableHTTPClientTransport(new URL(`${gateway.url}?codemode=false`)),
    );
    const nativeTools = (await native.listTools()).tools;
    const testsTool = nativeTools.find((t) => t.description?.includes("synthetic tests"));
    check("native lists hashed tools", Boolean(testsTool), testsTool?.name ?? "missing");
    let nativeDenied = false;
    try {
      await native.callTool({ name: testsTool.name, arguments: { component: "COMP-A" } });
    } catch {
      nativeDenied = true;
    }
    after = await readCounters(ws.countersPath);
    check("native deny under revoked policy, no dispatch", nativeDenied && after.length === before.length);

    // SIGHUP grant in the SAME discovery session: fresh rerun from scratch.
    await gateway.setPolicy(POLICIES.full);
    const rerun = jsonText(
      await discovery.callTool({ name: "execute", arguments: { code: HAPPY_CODE } }),
    );
    after = await readCounters(ws.countersPath);
    check(
      "same-session SIGHUP grant -> fresh rerun succeeds",
      rerun.status === "succeeded" && countCalls(after, "tasks", "get_task") === 2,
      `get_task count=${countCalls(after, "tasks", "get_task")}`,
    );

    // Native allowed again + result fidelity (structuredContent/_meta/isError envelope).
    const nativeOk = await native.callTool({ name: testsTool.name, arguments: { component: "COMP-A" } });
    check(
      "native allowed preserves structuredContent/_meta",
      nativeOk.structuredContent?.ok === true && nativeOk._meta?.fixture === "graph",
      JSON.stringify(nativeOk._meta ?? null),
    );

    // Caught upstream isError -> succeeded WITH warning, never silent success.
    const caught = jsonText(
      await discovery.callTool({
        name: "execute",
        arguments: {
          code: `let partial = false; try { await mcp.call("docs", "read_doc", { docId: "DOC-MISSING" }); } catch { partial = true; } return { partial, note: "missing doc skipped" };`,
        },
      }),
    );
    check(
      "caught tool error -> succeeded with warnings + partial flag",
      caught.status === "succeeded" && caught.warnings?.length >= 1 && caught.result?.partial === true,
      `warnings=${caught.warnings?.length}`,
    );

    // Oversized final output -> explicit failure (OUTPUT_LIMIT), MCP isError.
    const bigRes = await discovery.callTool({
      name: "execute",
      arguments: { code: `return "x".repeat(300000);` },
    });
    const big = jsonText(bigRes);
    // GAP (recorded in T08 evidence): a >256KiB final string currently
    // fails with TOOL_ERROR (QuickJS cleanup assertion in container
    // teardown) instead of a clean OUTPUT_LIMIT. The client-visible
    // contract that matters here — explicit failure, MCP isError, no
    // result payload — holds; the imprecise code/message is a sandbox
    // defect for T10, not silently re-labelled as OUTPUT_LIMIT.
    check(
      "oversized output fails explicitly (not complete success)",
      big.status === "failed" && bigRes.isError === true &&
        big.result === undefined && Boolean(big.error?.code),
      `status=${big.status} code=${big.error?.code} message=${String(big.error?.message ?? "").slice(0, 120)}`,
    );

    // Degraded policy (invalid file) fails closed in the same session, then recovers.
    await gateway.setInvalidPolicy();
    const degradedExec = jsonText(
      await discovery.callTool({ name: "execute", arguments: { code: HAPPY_CODE } }),
    );
    check(
      "degraded policy blocks execute fail-closed",
      degradedExec.status === "blocked",
      `status=${degradedExec.status}`,
    );
    await gateway.setPolicy(POLICIES.full);

    // Model-free real-client transport probes.
    const claudeDir = join(ws.dir, "claude-cfg");
    const add = await exec(
      "claude",
      [
        "mcp", "add-json", "kz",
        JSON.stringify({ type: "http", url: gateway.url }),
        "--scope", "local",
      ],
      { cwd: ws.dir, env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir } },
    );
    const list = await exec("claude", ["mcp", "list"], {
      cwd: ws.dir,
      env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir },
    });
    check(
      "Claude Code transport probe (mcp list health-check)",
      add.code === 0 && /kz/.test(list.stdout) && /health|connect/i.test(list.stdout + list.stderr),
      (list.stdout + list.stderr).trim().split("\n").slice(0, 3).join(" | "),
    );

    const codexHome = join(ws.dir, "codex-home");
    await mkdir(codexHome, { recursive: true });
    await writeFile(
      join(codexHome, "config.toml"),
      `[mcp_servers.kz]\nurl = "${gateway.url}"\ndefault_tools_approval_mode = "approve"\n`,
    );
    const get = await exec("codex", ["mcp", "get", "kz", "--json"], {
      env: { ...process.env, CODEX_HOME: codexHome },
    });
    let parsed = null;
    try { parsed = JSON.parse(get.stdout); } catch { /* recorded below */ }
    check(
      "Codex config probe (streamable_http shape)",
      parsed?.transport?.type === "streamable_http" && parsed?.transport?.url === gateway.url,
      get.stdout.trim().slice(0, 160),
    );
  } finally {
    await discovery.close().catch(() => {});
    await native.close().catch(() => {});
    await gateway.close().catch(() => {});
  }

  // Unavailable runtime: second gateway WITHOUT KZ_SANDBOX_IMAGE.
  const ws2 = await makeWorkspace();
  const gw2 = await startGatewayProcess(ws2, { sandbox: false });
  const c2 = new Client({ name: "kz-t08-probe-nosandbox", version: "1" });
  try {
    await c2.connect(new StreamableHTTPClientTransport(new URL(gw2.url)));
    const names = (await c2.listTools()).tools.map((t) => t.name);
    check("no sandbox image -> execute absent from tools/list", !names.includes("execute"), names.join(","));
    const before = (await readCounters(ws2.countersPath)).length;
    let directFailed = false;
    try {
      const res = await c2.callTool({ name: "execute", arguments: { code: HAPPY_CODE } });
      directFailed = res.isError === true || jsonText(res).status !== "succeeded";
    } catch {
      directFailed = true;
    }
    const afterRows = await readCounters(ws2.countersPath);
    check(
      "no sandbox image -> direct execute fails closed, no dispatch",
      directFailed && afterRows.length === before,
      `counters ${before} -> ${afterRows.length}`,
    );
  } finally {
    await c2.close().catch(() => {});
    await gw2.close().catch(() => {});
    await ws2.cleanup().catch(() => {});
  }
  await ws.cleanup().catch(() => {});

  const failed = checks.filter((c) => !c.pass);
  console.log(JSON.stringify({ probe: "model-free", versions: await versions(), checks, failed: failed.length }, null, 2));
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`probe failed: ${err.message}`);
  process.exitCode = 1;
});
