// T10 clean install / disable / rollback rehearsal (model-free).
//
// Exercises the supported profile end to end on the shipped CLI gateway:
//   1. Gateway WITH sandbox image: execute registered, happy execute works.
//   2. Gateway restarted WITHOUT KZ_SANDBOX_IMAGE: execute absent from
//      tools/list, direct execute fails closed with zero upstream dispatch,
//      discovery (search) still works, native policy deny/allow still works.
//   3. Gateway restarted WITH sandbox image again: execute back (rollback
//      of the disable step is a plain restart with the env set).
// This is the operator disable path referenced by docs/release-checklist.md:
// disabling execute never touches discovery/native policy enforcement.
//
// Run: npm run build && node integration/release-rehearsal.mjs
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  POLICIES,
  countersSince,
  makeWorkspace,
  readCounters,
  startGatewayProcessBench,
} from "../bench/harness.mjs";

const checks = [];
function check(name, pass, detail = "") {
  checks.push({ name, pass: Boolean(pass), detail: String(detail).slice(0, 300) });
  console.log(`${pass ? "ok" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}
const textOf = (res) =>
  (res.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const jsonText = (res) => JSON.parse(textOf(res));

const SMOKE_CODE = `
const task = mcp.json(await mcp.call("tasks", "get_task", { id: "TASK-101" }));
return { taskId: task.taskId, complete: true };
`;

async function discoveryClient(url, name) {
  const client = new Client({ name, version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

async function main() {
  const ws = await makeWorkspace("kz-t10-");
  try {
    // Phase 1: execute enabled (sandbox image configured, gate passes).
    const gw1 = await startGatewayProcessBench(ws, { sandbox: true });
    let client = await discoveryClient(gw1.url, "kz-t10-enabled");
    let names = (await client.listTools()).tools.map((t) => t.name);
    check("enabled gateway registers execute", names.includes("execute"), names.join(","));
    const before1 = (await readCounters(ws.countersPath)).length;
    const execRes = await client.callTool({ name: "execute", arguments: { code: SMOKE_CODE } });
    const execParsed = jsonText(execRes);
    const delta1 = countersSince(await readCounters(ws.countersPath), before1);
    check(
      "enabled gateway: happy execute succeeds with 1 upstream dispatch",
      execParsed.status === "succeeded" && execParsed.result?.taskId === "TASK-101" && delta1.length === 1,
      `status=${execParsed.status} dispatched=${delta1.length}`,
    );
    await client.close().catch(() => {});
    await gw1.close();
    check("enabled gateway SIGTERM clean shutdown", gw1.child.exitCode !== null, `exit=${gw1.child.exitCode}`);

    // Phase 2: execute disabled (restart without KZ_SANDBOX_IMAGE).
    const gw2 = await startGatewayProcessBench(ws, { sandbox: false });
    client = await discoveryClient(gw2.url, "kz-t10-disabled");
    names = (await client.listTools()).tools.map((t) => t.name);
    check("disabled gateway omits execute from tools/list", !names.includes("execute"), names.join(","));
    check("disabled gateway keeps search/describe", names.includes("search") && names.includes("describe"), names.join(","));
    const searchRes = jsonText(await client.callTool({ name: "search", arguments: { query: "get_task" } }));
    check(
      "disabled gateway: discovery still permission-aware",
      Array.isArray(searchRes) && searchRes.some((r) => r.originalName === "get_task"),
    );
    const before2 = (await readCounters(ws.countersPath)).length;
    let directFailed = false;
    try {
      const res = await client.callTool({ name: "execute", arguments: { code: SMOKE_CODE } });
      directFailed = res.isError === true;
    } catch {
      directFailed = true;
    }
    const after2 = await readCounters(ws.countersPath);
    check(
      "disabled gateway: direct execute fails closed, zero dispatch",
      directFailed && after2.length === before2,
      `counters ${before2} -> ${after2.length}`,
    );
    await client.close().catch(() => {});

    // Native parity survives execute-disable: same policy snapshot governs.
    const native = await discoveryClient(`${gw2.url}?codemode=false`, "kz-t10-native");
    const nativeTools = (await native.listTools()).tools;
    const testsTool = nativeTools.find((t) => t.description?.includes("tests for a component"));
    check("disabled gateway: native tools still listed", Boolean(testsTool), testsTool?.name ?? "missing");
    await gw2.setPolicy(POLICIES.denyReadAndTests);
    const before3 = (await readCounters(ws.countersPath)).length;
    let nativeDenied = false;
    try {
      await native.callTool({ name: testsTool.name, arguments: { component: "COMP-NORTH" } });
    } catch {
      nativeDenied = true;
    }
    check(
      "disabled gateway: native deny under revoked policy, no dispatch",
      nativeDenied && (await readCounters(ws.countersPath)).length === before3,
    );
    await gw2.setPolicy(POLICIES.full);
    const nativeOk = await native.callTool({ name: testsTool.name, arguments: { component: "COMP-NORTH" } });
    check(
      "disabled gateway: native allow after grant in same gateway process",
      nativeOk.structuredContent?.ok === true,
      JSON.stringify(nativeOk.structuredContent ?? null),
    );
    await native.close().catch(() => {});
    await gw2.close();

    // Phase 3: rollback of the disable step (restart with image) restores execute.
    const gw3 = await startGatewayProcessBench(ws, { sandbox: true });
    client = await discoveryClient(gw3.url, "kz-t10-reenabled");
    names = (await client.listTools()).tools.map((t) => t.name);
    check("re-enabled gateway registers execute again", names.includes("execute"), names.join(","));
    const execAgain = jsonText(await client.callTool({ name: "execute", arguments: { code: SMOKE_CODE } }));
    check("re-enabled gateway: happy execute succeeds again", execAgain.status === "succeeded", `status=${execAgain.status}`);
    await client.close().catch(() => {});
    await gw3.close();
  } finally {
    await ws.cleanup().catch(() => {});
  }

  const failed = checks.filter((c) => !c.pass);
  console.log(JSON.stringify({ rehearsal: "t10-disable-rollback", checks, failed: failed.length }, null, 2));
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`release rehearsal failed: ${err.stack ?? err.message}`);
  process.exitCode = 1;
});
