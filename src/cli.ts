#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { inventorySources, DiscoveryError } from "./managed-sources.js";
import { ManagedError } from "./managed-error.js";
import {
  parseAuthConfig,
  resolvePersistedOAuthBindings,
  storeForBinding,
} from "./oauth-resolver.js";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";
import { loginOAuth, openAuthorization } from "./oauth-login.js";
import { previewImport } from "./import.js";
import { startGateway } from "./gateway.js";
import { launchManager } from "./manager.js";
import {
  doctor,
  managedDirectory,
  assertManagedStorage,
  parseSetupArguments,
  restart,
  rollback,
  serveManaged,
  setup,
  update,
} from "./managed-setup.js";

async function main(args: string[]) {
  if (["manage", "update", "status", "doctor", "restart", "rollback"].includes(args[0]) && args.length !== 1)
    throw new ManagedError("Unexpected options");
  if (["setup", "manage", "update", "status", "doctor", "restart", "rollback"].includes(args[0]))
    assertManagedStorage();
  if (args[0] === "auth") {
    if (!["login", "status", "logout"].includes(args[1]))
      throw new Error("Invalid auth arguments");
    let resource: string;
    let trustedOrigins: string[];
    let store: OAuthStore;
    if (args[2] === "--auth-config") {
      const values = new Map<string, string>();
      const projects: string[] = [];
      for (let i = 2; i < args.length; i += 2) {
        const key = args[i],
          value = args[i + 1];
        if (
          !value ||
          ![
            "--auth-config",
            "--source",
            "--scope",
            "--server",
            "--project",
          ].includes(key)
        )
          throw new Error("Invalid auth selector");
        if (key === "--project") projects.push(resolve(value));
        else {
          if (values.has(key)) throw new Error(`Duplicate ${key}`);
          values.set(key, value);
        }
      }
      const path = values.get("--auth-config"),
        source = values.get("--source"),
        scope = values.get("--scope"),
        server = values.get("--server");
      if (!path || !source || !scope || !server)
        throw new Error(
          "Auth selector requires --auth-config, --source, --scope and --server",
        );
      const discovery = await inventorySources(homedir(), projects, [
        source,
      ]);
      const realSource = discovery.sources[0].real;
      const bindings = await resolvePersistedOAuthBindings(
        parseAuthConfig(await readFile(path, "utf8")),
        discovery,
        managedDirectory(),
        realSource,
      );
      const selected = bindings.filter(
        (binding) =>
          binding.source === realSource &&
          JSON.stringify(binding.scope) === JSON.stringify(JSON.parse(scope)) &&
          binding.server === server,
      );
      if (selected.length !== 1)
        throw new Error("Auth selector must match exactly one mapping");
      const identity = storeForBinding(selected[0], homedir());
      resource = identity.resource;
      trustedOrigins = identity.trustedOrigins;
      store = await OAuthStore.open(
        identity.directory,
        resource,
        identity.scope,
        identity.profile,
        trustedOrigins,
      );
    } else {
      if (args.length !== 6 || args[2] !== "--config" || args[4] !== "--server")
        throw new Error("Invalid auth arguments");
      const config = await loadConfig(args[3]);
      const spec = config.servers[args[5]];
      if (!spec || spec.transport !== "http" || !spec.oauth)
        throw new Error("OAuth server not configured");
      resource = spec.url;
      trustedOrigins = spec.oauth.trustedOrigins;
      store = await OAuthStore.open(
        join(homedir(), ".kz-codemode", "oauth"),
        resource,
        spec.oauth.scope,
        spec.oauth.profile,
        trustedOrigins,
      );
    }
    if (args[1] === "logout") {
      await store.logout();
      console.log("Logged out");
    } else if (args[1] === "login") {
      await loginOAuth(store, resource, {
        trustedOrigins,
        authorize: openAuthorization,
      });
      console.log("Authorization complete");
    } else {
      const provider = await StoredOAuthProvider.create(store, {
        redirectUrl: "http://127.0.0.1/callback",
        onAuthorization: () => {
          throw new Error("Interactive login required");
        },
      });
      console.log(
        (await provider.tokens())
          ? "Credentials present; validity not checked"
          : "Login required",
      );
    }
    return;
  }
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(
      `Usage: kz-codemode <command> [options]

Commands:
  auth login|status|logout
    --config PATH --server NAME
    or --auth-config PATH --source PATH --scope JSON --server NAME
       [--project PATH]...

  setup
    [--dry-run] [--force] [--acknowledge-closed-writers]
    [--source PATH]... [--project PATH]... [--auth-config PATH]
    [--migrate-server NAME_OR_JSON]...
    [--port PORT] [--discovery-timeout-ms MS]
    [--allow-read SERVER:TOOL]... [--read-probe JSON]...

  update
  manage
  status
  doctor
  restart
  rollback

  config validate --input PATH
  config import --from codex|claude --input PATH
  serve --config PATH`,
    );
    return;
  }
  if (args[0] === "setup") {
    const options = parseSetupArguments(args.slice(1));
    await setup(options);
    return;
  }
  if (args[0] === "manage") {
    if (args.length !== 1) throw new Error("Unexpected options");
    await launchManager(managedDirectory());
    return;
  }
  if (args[0] === "update") {
    if (args.length !== 1) throw new Error("Unexpected options");
    await update(managedDirectory());
    return;
  }
  if (args[0] === "status" || args[0] === "doctor" || args[0] === "restart" || args[0] === "rollback") {
    if (args.length !== 1) throw new ManagedError("Unexpected options");
    if (args[0] === "status" || args[0] === "doctor") await doctor(managedDirectory());
    else if (args[0] === "restart") await restart(managedDirectory());
    else await rollback(managedDirectory());
    return;
  }
  if (args[0] === "managed-serve") {
    if (args.length !== 3 || args[1] !== "--runtime")
      throw new Error("Invalid managed runtime arguments");
    await serveManaged(args[2]);
    return;
  }
  const option = (key: string): string | undefined => {
    const index = args.indexOf(key);
    return index < 0 ? undefined : args[index + 1];
  };
  if (args[0] === "config" && args[1] === "validate") {
    const path = option("--input");
    if (!path) throw new Error("Provide --input PATH");
    await loadConfig(path);
    console.log("Configuration valid");
    return;
  }
  if (args[0] === "config" && args[1] === "import") {
    const input = option("--input");
    const format = option("--from");
    const scope = option("--scope");
    if (!input || (format !== "codex" && format !== "claude"))
      throw new Error("Provide --from codex|claude --input PATH");
    console.log(
      JSON.stringify(await previewImport(format, input, scope), null, 2),
    );
    return;
  }
  if (args[0] === "serve") {
    const input = option("--config");
    if (!input) throw new Error("Provide --config PATH");
    const port = Number(option("--port") ?? "20219");
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("Invalid port");
    const sandboxImage = process.env.KZ_SANDBOX_IMAGE;
    const gateway = await startGateway(
      await loadConfig(input),
      port,
      sandboxImage
        ? {
            sandbox: {
              image: sandboxImage,
              expectedImageId: process.env.KZ_SANDBOX_IMAGE_ID,
            },
          }
        : undefined,
    );
    console.log(`Listening on http://127.0.0.1:${port}/mcp`);
    console.log("Policy status", gateway.policyStatus());
    if (sandboxImage) {
      const isolation = gateway.isolationStatus();
      console.log("Isolation status", isolation);
      if (isolation.approved && isolation.orphanedSandboxContainers) {
        console.error(
          `Detected ${isolation.orphanedSandboxContainers.length} stale labeled sandbox container(s) from a previous instance; inspect with docker ps -a --filter label=kz-codemode.sandbox=true and remove exact IDs manually if confirmed disposable`,
        );
      }
    }
    const reload = () => {
      void gateway
        .reloadPolicy(() => loadConfig(input))
        .then((status) => {
          console.log("Policy status", status);
        });
    };
    process.on("SIGHUP", reload);
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.once(signal, () => {
        process.off("SIGHUP", reload);
        void gateway.close().finally(() => process.exit());
      });
    return;
  }
  throw new Error(
    "Usage: config validate --input PATH | config import --from codex|claude --input PATH [--scope project-path] | serve --config PATH [--port PORT]",
  );
}
main(process.argv.slice(2)).catch((error: unknown) => {
  if (
    process.argv[2] === "setup" ||
    process.argv[2] === "manage" ||
    process.argv[2] === "doctor" ||
    process.argv[2] === "status" ||
    process.argv[2] === "restart" ||
    process.argv[2] === "rollback"
  ) {
    console.error(
      error instanceof DiscoveryError || error instanceof ManagedError
        ? error.message
        : "Managed operation failed; check configuration, permissions and runtime readiness. Sensitive details suppressed.",
    );
  } else
    console.error(
      "Operation failed. Check the command, configuration and upstream availability; sensitive details are suppressed.",
    );
  process.exitCode = 1;
});
