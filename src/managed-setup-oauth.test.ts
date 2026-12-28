import { test } from "node:test";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { once } from "node:events";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSources } from "./managed-sources.js";
import {
  parseAuthConfig,
  resolveOAuthBindings,
  resolvePersistedOAuthBindings,
  storeForBinding,
} from "./oauth-resolver.js";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";
import { gatewayOAuth } from "./oauth-gateway.js";
import { rollbackMigration, withMigrationLock } from "./managed-transaction.js";
import { installRelease } from "./managed-release.js";
import { Server } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { parseSetupArguments as parseArguments, probe, setup } from "./managed-setup.js";

function parseSetupArguments(args: string[], home?: string) {
  const options = parseArguments(args, home);
  if (home && !options.projects.length) options.projects = [home];
  return options;
}

test(
  "installed OAuth runtime logs in using SDK and reads a mapped upstream",
  { timeout: 120000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "oauth-release-"));
    let base = "";
    const servers: Server[] = [];
    const fixture = createServer(async (req, res) => {
      const path = new URL(req.url!, base).pathname;
      if (path.startsWith("/.well-known/oauth-protected-resource")) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            resource: `${base}/mcp`,
            authorization_servers: [base],
          }),
        );
        return;
      }
      if (path === "/.well-known/oauth-authorization-server") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          }),
        );
        return;
      }
      if (path === "/register") {
        let body = "";
        for await (const chunk of req) body += chunk;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ...JSON.parse(body),
            client_id: "fixture-client",
            token_endpoint_auth_method: "none",
          }),
        );
        return;
      }
      if (path === "/token") {
        for await (const _ of req) {
          /* drain */
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "fixture-token",
            token_type: "Bearer",
          }),
        );
        return;
      }
      if (req.headers.authorization !== "Bearer fixture-token") {
        res.writeHead(401, { "www-authenticate": "Bearer" }).end();
        return;
      }
      const mcp = new Server(
        { name: "fixture", version: "1" },
        { capabilities: { tools: {} } },
      );
      mcp.setRequestHandler("tools/list", async () => ({
        tools: [
          {
            name: "read",
            description: "Read fixture",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      }));
      mcp.setRequestHandler("tools/call", async () => ({
        content: [{ type: "text", text: "fixture-value" }],
      }));
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      await mcp.connect(transport);
      servers.push(mcp);
      await transport.handleRequest(req, res);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const address = fixture.address();
    assert(address && typeof address !== "string");
    base = `http://127.0.0.1:${address.port}`;
    async function makeWritable(path: string): Promise<void> {
      const info = await stat(path);
      if (!info.isDirectory()) return;
      await chmod(path, 0o700);
      for (const name of await readdir(path))
        await makeWritable(join(path, name));
    }
    try {
      await mkdir(join(home, ".omp/agent"), { recursive: true });
      const source = join(home, ".omp/agent/mcp.json"),
        resource = `${base}/mcp`;
      await writeFile(
        source,
        JSON.stringify({
          mcpServers: { api: { type: "http", url: resource } },
        }),
      );
      const mappingPath = join(home, "auth.yaml");
      await writeFile(
        mappingPath,
        `version: 1\nupstreams:\n  - source: ${await realpath(source)}\n    scope: [mcpServers]\n    server: api\n    resource: ${resource}\n    profile: alice\n`,
      );
      const [binding] = resolveOAuthBindings(
        parseAuthConfig(await readFile(mappingPath, "utf8")),
        await discoverSources(home),
      );
      const identity = storeForBinding(binding, home);
      const release = await installRelease(
        process.cwd(),
        join(home, "releases"),
      );
      const code = `import { OAuthStore } from ${JSON.stringify(new URL(`file://${release.path}/dist/oauth.js`).href)}; import { loginOAuth } from ${JSON.stringify(new URL(`file://${release.path}/dist/oauth-login.js`).href)}; import { gatewayOAuth } from ${JSON.stringify(new URL(`file://${release.path}/dist/oauth-gateway.js`).href)}; import { Client, StreamableHTTPClientTransport } from ${JSON.stringify(new URL(`file://${release.path}/node_modules/@modelcontextprotocol/client/dist/index.mjs`).href)}; const [dir,resource,scope] = process.argv.slice(1); const store = await OAuthStore.open(dir,resource,scope,"alice"); await loginOAuth(store,resource,{timeoutMs:5000,authorize:async url => {const callback=new URL(url.searchParams.get("redirect_uri")); callback.searchParams.set("code","fixture-code"); callback.searchParams.set("state",url.searchParams.get("state")); const response=await fetch(callback); if(!response.ok) throw new Error("callback failed");}}); const client=new Client({name:"installed",version:"1"}); await client.connect(new StreamableHTTPClientTransport(new URL(resource),await gatewayOAuth(store,resource))); const result=await client.callTool({name:"read",arguments:{}}); console.log(JSON.stringify(result)); await client.close();`;
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          code,
          identity.directory,
          resource,
          identity.scope,
        ],
        { cwd: home, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const [exit] = await once(child, "exit");
      assert.equal(exit, 0, stderr);
      assert.match(stdout, /fixture-value/);
      assert.ok(!identity.directory.startsWith(release.path));
      const listener = createNetServer();
      listener.listen(0, "127.0.0.1");
      await once(listener, "listening");
      const local = listener.address();
      assert(local && typeof local !== "string");
      const port = local.port;
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      const options = parseSetupArguments(
        [
          "--auth-config",
          mappingPath,
          "--port",
          String(port),
          "--acknowledge-closed-writers",
          "--allow-read",
          "api:read",
          "--read-probe",
          '{"server":"api","tool":"read","arguments":{}}',
        ],
        home,
      );
      const installedGateway = (await import(
        pathToFileURL(join(release.path, "dist/gateway.js")).href
      )) as typeof import("./gateway.js");
      let readValue: unknown;
      await setup(options, {
        prepare: async (config, scope) => {
          const gateway = await installedGateway.startGateway(
            config,
            scope.port,
            {
              managed: true,
              managedToken: scope.providerToken,
              oauthDirectory: identity.directory,
              sandbox: {
                image: "fixture",
                verifyGate: async () => ({
                  approved: true,
                  profileId: "fixture",
                  imageId: "fixture",
                  platform: "test",
                  serverVersion: "test",
                }),
                discoverOrphans: async () => [],
              },
              executionDependencies: {
                runInContainer: async (opts) => {
                  const ref = opts.arguments as {
                    server: string;
                    tool: string;
                    arguments: Record<string, unknown>;
                  };
                  readValue = await opts.onCall({
                    executionId: opts.executionId,
                    server: ref.server,
                    tool: ref.tool,
                    arguments: ref.arguments,
                  });
                  return {
                    status: "succeeded",
                    result: readValue,
                    truncations: [],
                    totalBytes: 0,
                  };
                },
              },
            },
          );
          try {
            await probe(
              scope.port,
              scope.approvals,
              scope.readProbe,
              scope.providerToken,
            );
          } finally {
            await gateway.close();
          }
          return {
            version: 1,
            image: "fixture",
            imageId: "fixture",
            port: scope.port,
            pid: 1,
            token: "fixture",
          };
        },
        stop: async () => {},
      });
      assert.match(JSON.stringify(readValue), /fixture-value/);
      await withMigrationLock(options.dir, () =>
        rollbackMigration(options.dir),
      );
    } finally {
      await Promise.allSettled(servers.map((server) => server.close()));
      fixture.closeAllConnections();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
      await makeWritable(home);
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("source mismatch precedes OAuth store access for preparing and active migrations", async () => {
  const home = await mkdtemp(join(tmpdir(), "oauth-mismatch-"));
  try {
    const source = join(home, "mcp.json"),
      other = join(home, ".mcp.json"),
      dir = join(home, "state");
    const provider = JSON.stringify({
      mcpServers: { api: { type: "http", url: "https://example.test/mcp" } },
    });
    await writeFile(source, provider);
    await writeFile(other, provider);
    const mappingPath = join(home, "auth.yaml");
    await writeFile(
      mappingPath,
      `version: 1\nupstreams:\n  - source: ${await realpath(source)}\n    scope: [mcpServers]\n    server: api\n    resource: https://example.test/mcp\n    profile: alice\n`,
    );
    const credentialDir = join(home, ".kz-codemode", "oauth");
    await mkdir(credentialDir, { recursive: true });
    const credential = join(credentialDir, "credential-sentinel");
    await writeFile(credential, "credential-bytes", { mode: 0o600 });
    const before = await stat(credential);
    const names = await readdir(credentialDir);
    await mkdir(dir);
    const options = parseSetupArguments(
      ["--source", source, "--auth-config", mappingPath],
      home,
    );
    options.dir = dir;
    for (const state of ["preparing", "active"]) {
      await writeFile(
        join(dir, "manifest.json"),
        JSON.stringify({
          version: 1,
          state,
          entries: [],
          selection: [await realpath(other)],
        }),
      );
      await assert.rejects(
        setup(options),
        /Selected sources do not match original migration/,
      );
      const after = await stat(credential);
      assert.equal(await readFile(credential, "utf8"), "credential-bytes");
      assert.equal(after.mode, before.mode);
      assert.equal(after.mtimeMs, before.mtimeMs);
      assert.deepEqual(await readdir(credentialDir), names);
    }
    await rm(join(home, ".kz-codemode"), { recursive: true });
    await assert.rejects(
      setup(options),
      /Selected sources do not match original migration/,
    );
    await assert.rejects(stat(join(home, ".kz-codemode")), { code: "ENOENT" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("missing OAuth login fails before preparation and leaves the provider unchanged", async () => {
  const home = await mkdtemp(join(tmpdir(), "setup-oauth-"));
  try {
    const dir = join(home, ".omp", "agent");
    await mkdir(dir, { recursive: true });
    const source = join(dir, "mcp.json");
    const original = JSON.stringify({
      mcpServers: { api: { type: "http", url: "https://example.test/mcp" } },
    });
    await writeFile(source, original, { mode: 0o640 });
    const mode = (await stat(source)).mode & 0o777;
    const mapping = join(home, "auth.yaml");
    await writeFile(
      mapping,
      `version: 1\nupstreams:\n  - source: ${await realpath(source)}\n    scope: [mcpServers]\n    server: api\n    resource: https://example.test/mcp\n    profile: alice\n`,
    );
    await writeFile(join(home, ".claude.json"), "invalid unrelated source");
    const options = parseSetupArguments(
      [
        "--source",
        source,
        "--project",
        home,
        "--auth-config",
        mapping,
        "--acknowledge-closed-writers",
        "--allow-read",
        "api:read",
        "--read-probe",
        '{"server":"api","tool":"read","arguments":{}}',
      ],
      home,
    );
    let called = false;
    await assert.rejects(
      setup(options, {
        prepare: async () => {
          called = true;
          throw new Error("unexpected preparation");
        },
        stop: async () => {},
      }),
      /OAuth login required.*auth.*login/,
    );
    assert.equal(called, false);
    assert.equal(await readFile(source, "utf8"), original);
    assert.equal((await stat(source)).mode & 0o777, mode);
    await assert.rejects(stat(options.dir), { code: "ENOENT" });
    await setup(
      { ...options, dryRun: true },
      {
        prepare: async () => {
          called = true;
          throw new Error("unexpected preparation");
        },
        stop: async () => {},
      },
    );
    assert.equal(called, false);
    await assert.rejects(stat(join(home, ".kz-codemode")), { code: "ENOENT" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("validated selector survives cutover and rollback, and logout revokes runtime", async () => {
  const home = await mkdtemp(join(tmpdir(), "setup-oauth-cutover-"));
  try {
    await mkdir(join(home, ".omp/agent"), { recursive: true });
    const source = join(home, ".omp/agent/mcp.json");
    await writeFile(
      source,
      JSON.stringify({
        mcpServers: { api: { type: "http", url: "https://example.test/mcp" } },
      }),
    );
    const mappingPath = join(home, "auth.yaml");
    const mappingText = `version: 1\nupstreams:\n  - source: ${await realpath(source)}\n    scope: [mcpServers]\n    server: api\n    resource: https://example.test/mcp\n    profile: alice\n`;
    await writeFile(mappingPath, mappingText);
    const mapping = parseAuthConfig(mappingText);
    const original = resolveOAuthBindings(mapping, await discoverSources(home));
    const identity = storeForBinding(original[0], home);
    const store = await OAuthStore.open(
      identity.directory,
      identity.resource,
      identity.scope,
      identity.profile,
    );
    const provider = await StoredOAuthProvider.create(store, {
      redirectUrl: "http://127.0.0.1/callback",
      onAuthorization: () => {},
    });
    await provider.saveTokens(
      {
        access_token: "test-access",
        token_type: "Bearer",
        issuer: "https://example.test",
      },
      { issuer: "https://example.test" },
    );
    const runtime = await gatewayOAuth(store, identity.resource);
    const options = parseSetupArguments(
      [
        "--auth-config",
        mappingPath,
        "--acknowledge-closed-writers",
        "--allow-read",
        "api:read",
        "--read-probe",
        '{"server":"api","tool":"read","arguments":{}}',
      ],
      home,
    );
    await setup(options, {
      prepare: async () => ({
        version: 1,
        image: "fixture",
        imageId: "fixture",
        port: 20219,
        pid: 1,
        token: "fixture",
      }),
      stop: async () => {},
    });
    const after = await resolvePersistedOAuthBindings(
      mapping,
      await discoverSources(home, [], true),
      options.dir,
    );
    assert.deepEqual(after, original);
    await writeFile(join(home, ".claude.json"), "invalid unrelated source");
    const selected = await resolvePersistedOAuthBindings(
      mapping,
      await discoverSources(home, [], true, [source]),
      options.dir,
      await realpath(source),
    );
    assert.deepEqual(selected, original);
    const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
    const selector = [
      "--auth-config",
      mappingPath,
      "--source",
      await realpath(source),
      "--scope",
      '["mcpServers"]',
      "--server",
      "api",
    ];
    const run = (action: string) =>
      promisify(execFile)(
        process.execPath,
        [cli, "auth", action, ...selector],
        {
          env: {
            ...process.env,
            HOME: home,
            XDG_CONFIG_HOME: join(home, ".config"),
          },
        },
      );
    assert.match((await run("status")).stdout, /present/);
    await run("logout");
    await assert.rejects(runtime.authProvider.token(), /reauth_required/);
    await withMigrationLock(options.dir, () => rollbackMigration(options.dir));
    const rolledBack = await resolvePersistedOAuthBindings(
      mapping,
      await discoverSources(home, [], false, [source]),
      options.dir,
    );
    assert.deepEqual(rolledBack, original);
    assert.match((await run("status")).stdout, /Login required/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
