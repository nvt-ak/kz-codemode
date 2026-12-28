import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { z } from "zod";
import { CapabilityBroker } from "./broker.js";
import { createPolicySnapshot } from "../policy.js";
import type { Client } from "@modelcontextprotocol/client";

const diagnosticSchema = z.object({
  message: z.string(), code: z.string(), callId: z.string(),
  details: z.object({ isError: z.literal(true), content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
    structuredContent: z.unknown().optional() }),
  rendered: z.string(), isError: z.boolean(),
});
const responseSchema = z.object({ success: z.boolean(), result: z.union([diagnosticSchema, z.number()]).optional(),
  error: z.object({ code: z.string(), message: z.string(), callId: z.string().optional(),
    details: z.unknown().optional() }).optional() });
const callSchema = z.object({ type: z.literal("call"), callId: z.string(), server: z.string(), tool: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional() });

async function run(envelope: unknown, script: string) {
  const broker = new CapabilityBroker({
    executionId: "diagnostics",
    policy: createPolicySnapshot({ allow: [{ server: "s", tool: "t" }] }),
    resolveTool: () => ({ name: "s", original: { name: "t" }, limits: {},
      // Fixture implements only the SDK method exercised by dispatchUpstream.
      client: { callTool: async () => envelope } as unknown as Client }),
  });
  const child = spawn(process.execPath, ["sandbox/runner.js"], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  let final: z.infer<typeof responseSchema> | undefined;
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const completion = once(child, "close");
  lines.on("line", (line) => {
    if (final) return;
    const parsed: unknown = JSON.parse(line);
    const call = callSchema.safeParse(parsed);
    if (call.success) {
      const message = call.data;
      void broker.invokeTrusted({ executionId: "diagnostics", server: message.server,
        tool: message.tool, arguments: message.arguments }).then(
        (result) => child.stdin.write(JSON.stringify({ ...result, callId: message.callId }) + "\n"),
        (error) => child.stdin.write(JSON.stringify({ callId: message.callId, success: false,
          error: error.toJSON() }) + "\n"),
      );
    } else {
      final = responseSchema.parse(parsed);
      // Production host terminates the guest as soon as its final frame arrives.
      child.kill("SIGTERM");
    }
  });
  child.stdin.write(JSON.stringify({ script }) + "\n");
  try {
    const [code] = await completion;
    assert.ok(code === 0 || final, stderr);
    assert.ok(final, "sandbox must return a result");
    return { final, trace: broker.finalizeTrace() };
  } finally { lines.close(); child.kill(); }
}

const capture = `try { await mcp.call('s','t',{}); } catch(e) {
  return { message:e.message, code:e.code, callId:e.callId, details:e.details,
    rendered:String(e), isError:e instanceof Error };
}`;

test("sandbox catch exposes upstream diagnostics without metadata and trace payloads", async () => {
  const text = 'HTTP 403: work package denied "quoted"\\path\nnext line';
  const { final, trace } = await run({ isError: true,
    content: [{ type: "text", text }, { type: "image", data: "private-image" }],
    structuredContent: { status: 403 }, _meta: { token: "private-token" } }, capture);
  assert.equal(final.success, true);
  const result = diagnosticSchema.parse(final.result);
  assert.equal(result.message, text);
  assert.equal(result.code, "TOOL_ERROR");
  assert.equal(typeof result.callId, "string");
  assert.equal(result.isError, true);
  assert.equal(result.rendered, `Error: ${text}`);
  assert.deepEqual(result.details, { isError: true,
    content: [{ type: "text", text }], structuredContent: { status: 403 } });
  assert.ok(!JSON.stringify(final).includes("private-token"));
  assert.ok(!JSON.stringify(trace).includes(text));
  assert.ok(!JSON.stringify(trace).includes("private-token"));
});

test("sandbox exposes structured-only errors and keeps a fallback for empty envelopes", async () => {
  for (const envelope of [{ isError: true, structuredContent: { status: 404 } }, { isError: true }]) {
    const { final } = await run(envelope, capture);
    assert.equal(final.success, true);
    const result = diagnosticSchema.parse(final.result);
    assert.equal(result.message, "Upstream tool reported isError: true");
    assert.equal(result.code, "TOOL_ERROR");
    assert.deepEqual(result.details.content, []);
    if ("structuredContent" in envelope)
      assert.deepEqual(result.details.structuredContent, { status: 404 });
  }
});

test("uncaught tool errors preserve text and structured diagnostics without metadata", async () => {
  const { final, trace } = await run({ isError: true,
    content: [{ type: "text", text: "HTTP 404: work package not found" }],
    structuredContent: { status: 404 }, _meta: { token: "private-token" } },
    `return await mcp.call('s','t',{});`);
  assert.equal(final.success, false);
  assert.equal(final.error?.message, "HTTP 404: work package not found");
  assert.equal(final.error?.code, "TOOL_ERROR");
  assert.equal(typeof final.error?.callId, "string");
  assert.deepEqual(final.error?.details, { isError: true,
    content: [{ type: "text", text: "HTTP 404: work package not found" }],
    structuredContent: { status: 404 } });
  assert.ok(!JSON.stringify(final).includes("private-token"));
  assert.ok(!JSON.stringify(trace).includes("work package not found"));
});

test("sandbox can recover and make a subsequent call", async () => {
  const { final } = await run({ isError: true, content: [{ type: "text", text: "denied" }] },
    `let errors=0; for(let i=0;i<2;i++) { try { await mcp.call('s','t',{}); } catch(e) { if(e.code==='TOOL_ERROR') errors++; } } return errors;`);
  assert.equal(final.success, true);
  assert.equal(final.result, 2);
});
