import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { startGateway } from "./gateway.js";
import { previewImport } from "./import.js";
import { configSchema } from "./config.js";
import { createPolicySnapshot } from "./policy.js";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";

test("strict config rejects unsupported fields", () => {
  assert.throws(() =>
    configSchema.parse({
      servers: { x: { transport: "stdio", command: "x", extra: true } },
    }),
  );
});
test("import redacts secrets without mutating input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-test-"));
  try {
    const path = join(dir, "fixture.json");
    const source = JSON.stringify({
      mcpServers: {
        api: {
          type: "http",
          url: "https://user:pass@example.com/mcp?secret=value",
          headers: { Authorization: "secret", Ref: "${TOKEN}" },
        },
        local: { command: "node", args: ["secret"] },
      },
    });
    await writeFile(path, source);
    const result = await previewImport("claude", path);
    const text = JSON.stringify(result);
    assert(!text.includes("secret"));
    assert(!text.includes("user:pass"));
    assert(text.includes("${TOKEN}"));
    const local = result.config.servers.local;
    assert.equal(local.transport, "stdio");
    if (local.transport === "stdio")
      assert.deepEqual(local.args, ["<REDACTED>"]);
    await assert.rejects(previewImport("claude", join(dir, "missing")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("native and discovery sessions and origin protection", async () => {
  const gateway = await startGateway({ servers: {} }, 0);
  const addr = gateway.http.address();
  assert(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}/mcp`;
  const discovery = new Client({ name: "test", version: "1" });
  const native = new Client({ name: "test", version: "1" });
  try {
    const discoveryTransport = new StreamableHTTPClientTransport(new URL(base));
    await discovery.connect(discoveryTransport);
    assert.deepEqual(
      (await discovery.listTools()).tools.map((t) => t.name),
      ["search", "describe"],
    );
    const result = await discovery.callTool({
      name: "search",
      arguments: { query: "anything" },
    });
    assert.equal(result.content[0].type, "text");
    await native.connect(
      new StreamableHTTPClientTransport(new URL(base + "?codemode=false")),
    );
    assert.equal((await native.listTools()).tools.length, 0);
    const rejected = await fetch(base, {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    assert.equal(rejected.status, 403);
    const unknown = await fetch(base, {
      method: "POST",
      headers: {
        "mcp-session-id": "unknown",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "x", version: "1" },
        },
      }),
    });
    assert.equal(unknown.status, 404);
    assert(discoveryTransport.sessionId);
    const switched = await fetch(base + "?codemode=false", {
      method: "POST",
      headers: { "mcp-session-id": discoveryTransport.sessionId },
    });
    assert.equal(switched.status, 404);
    for (let i = 0; i < 5; i++) {
      const malformed = await fetch(base, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: "{",
      });
      assert(malformed.status >= 400);
    }
    const badHost = await fetch(base, { headers: { host: "evil.example" } });
    assert(badHost.status >= 400 && badHost.status < 500);
  } finally {
    await discovery.close();
    await native.close();
    await gateway.close();
  }
});

test("native policy reload grants, revokes, degrades and recovers within a session", async () => {
  const fixture = new URL("./mock-upstream.js", import.meta.url).pathname;
  const gateway = await startGateway(
    {
      servers: {
        fixture: {
          transport: "stdio",
          command: process.execPath,
          args: [fixture],
        },
      },
    },
    0,
  );
  const address = gateway.http.address();
  assert(address && typeof address !== "string");
  const native = new Client({ name: "test", version: "1" });
  const discovery = new Client({ name: "test", version: "1" });
  try {
    await native.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${address.port}/mcp?codemode=false`),
      ),
    );
    await discovery.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${address.port}/mcp`),
      ),
    );
    const tool = (await native.listTools()).tools.find(
      (t) => t.description === "example fixture",
    );
    assert(tool);
    await assert.rejects(
      native.callTool({ name: tool.name, arguments: {} }),
      /Policy denied/,
    );
    const denied = await discovery.callTool({
      name: "search",
      arguments: { query: "example" },
    });
    assert.match(JSON.stringify(denied), /not_allowlisted/);
    await gateway.reloadPolicy(async () => ({
      servers: {},
      policy: { allow: [{ server: "fixture", tool: "first" }] },
    }));
    await native.callTool({ name: tool.name, arguments: {} });
    assert.equal(gateway.policyStatus().state, "healthy");
    await gateway.reloadPolicy(async () => {
      throw new Error("secret");
    });
    assert.equal(gateway.policyStatus().state, "degraded");
    await assert.rejects(
      native.callTool({ name: tool.name, arguments: {} }),
      /Policy denied/,
    );
    await gateway.reloadPolicy(async () => ({
      servers: {},
      policy: { allow: [] },
    }));
    await assert.rejects(
      native.callTool({ name: tool.name, arguments: {} }),
      /Policy denied/,
    );
  } finally {
    await native.close();
    await discovery.close();
    await gateway.close();
  }
});

test("overlapping reloads never publish an older completion", async () => {
  const gateway = await startGateway({}, 0);
  try {
    let finish: ((value: unknown) => void) | undefined;
    const older = gateway.reloadPolicy(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await gateway.reloadPolicy(async () => ({
      policy: { allow: [{ server: "s", tool: "t" }] },
    }));
    assert(finish);
    finish({ policy: { allow: [] } });
    await older;
    assert.equal(
      gateway.policyStatus().version,
      createPolicySnapshot(
        configSchema.parse({ policy: { allow: [{ server: "s", tool: "t" }] } })
          .policy,
      ).version,
    );
  } finally {
    await gateway.close();
  }
});

test("stale reload failure cannot degrade a newer valid policy", async () => {
  const gateway = await startGateway({ servers: {} }, 0);
  let rejectOlder!: (reason: Error) => void;
  const older = gateway.reloadPolicy(
    () =>
      new Promise((_resolve, reject) => {
        rejectOlder = reject;
      }),
  );
  try {
    const newer = await gateway.reloadPolicy(async () => ({
      policy: { allow: [{ server: "fixture", tool: "new-tool" }] },
    }));
    rejectOlder(new Error("stale failure"));
    await older;
    assert.deepEqual(gateway.policyStatus(), newer);
    assert.equal(newer.state, "healthy");
    const invalid = await gateway.reloadPolicy(async () => ({
      policy: { allow: [{ server: "*", tool: "first" }] },
    }));
    assert.equal(invalid.state, "degraded");
    const recovered = await gateway.reloadPolicy(async () => ({
      policy: { allow: [] },
    }));
    assert.equal(recovered.state, "healthy");
  } finally {
    await gateway.close();
  }
});

test("CLI reloads atomic replacement on SIGHUP and recovers after invalid and missing files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kz-reload-"));
  const path = join(dir, "config.json");
  const fixture = new URL("./mock-upstream.js", import.meta.url).pathname;
  const config = (allow: boolean) =>
    JSON.stringify({
      servers: {
        fixture: {
          transport: "stdio",
          command: process.execPath,
          args: [fixture],
        },
      },
      policy: { allow: allow ? [{ server: "fixture", tool: "first" }] : [] },
    });
  const replacement = async (value: string) => {
    const next = join(dir, "next");
    await writeFile(next, value);
    await rename(next, path);
  };
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  assert(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  await replacement(config(false));
  const child = spawn(
    process.execPath,
    [
      new URL("./cli.js", import.meta.url).pathname,
      "serve",
      "--config",
      path,
      "--port",
      String(port),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
  });
  const waitFor = async (pattern: RegExp, start = 0) => {
    const until = Date.now() + 8000;
    while (!pattern.test(output.slice(start))) {
      if (child.exitCode !== null || Date.now() > until)
        throw new Error(`CLI did not report status: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const reload = async (state: "healthy" | "degraded") => {
    const start = output.length;
    child.kill("SIGHUP");
    await waitFor(new RegExp(state), start);
  };
  const client = new Client({ name: "test", version: "1" });
  try {
    await waitFor(/healthy/);
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${port}/mcp?codemode=false`),
      ),
    );
    const tool = (await client.listTools()).tools.find(
      (t) => t.description === "example fixture",
    );
    assert(tool);
    await assert.rejects(client.callTool({ name: tool.name }), /Policy denied/);
    await replacement(config(true));
    await reload("healthy");
    await client.callTool({ name: tool.name });
    await replacement("{invalid");
    await reload("degraded");
    await assert.rejects(client.callTool({ name: tool.name }), /Policy denied/);
    await replacement(config(true));
    await reload("healthy");
    await client.callTool({ name: tool.name });
    await rm(path);
    await reload("degraded");
    await assert.rejects(client.callTool({ name: tool.name }), /Policy denied/);
    await replacement(config(false));
    await reload("healthy");
    await assert.rejects(client.callTool({ name: tool.name }), /Policy denied/);
    assert(!output.includes("{invalid"));
  } finally {
    await client.close();
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const [code, signal] = await once(child, "exit");
      assert.equal(code, 0);
      assert.equal(signal, null);
      const rebound = createServer();
      await new Promise<void>((resolve, reject) =>
        rebound.once("error", reject).listen(port, "127.0.0.1", resolve),
      );
      await new Promise<void>((resolve, reject) =>
        rebound.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await rm(dir, { recursive: true, force: true });
  }
});
