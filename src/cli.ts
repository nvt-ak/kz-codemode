#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { previewImport } from "./import.js";
import { startGateway } from "./gateway.js";

async function main(args: string[]) {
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
main(process.argv.slice(2)).catch(() => {
  console.error(
    "Operation failed. Check the command, configuration and upstream availability; sensitive details are suppressed.",
  );
  process.exitCode = 1;
});
