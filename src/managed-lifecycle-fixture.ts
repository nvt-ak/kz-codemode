import { createServer } from "node:http";
import { once } from "node:events";
import { open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startOwnedRuntime } from "./managed-setup.js";
import { startGateway } from "./gateway.js";

const dir = process.argv[2];
let command = "";
for await (const chunk of process.stdin) command += String(chunk);
await startOwnedRuntime(dir, command, async desired => {
  if (process.env.MANAGED_BARRIER === "1") {
    const claimed = await open(join(dir, "claimed"), "wx", 0o600);
    await claimed.close();
    process.send?.("claimed");
    await once(process, "message");
  }
  if (process.env.MANAGED_RESTART_FIXTURE === "1") {
    const gateway = await startGateway({}, desired.port, {
      managed: true,
      managedToken: desired.providerToken,
      managedControl: { token: desired.token, shutdown: () => {
        void gateway.close().finally(async () => {
          process.send?.("listener closed");
          // Exercise actual cross-process cleanup after the TCP listener closes.
          await delay(350);
          await rm(join(dir, `ready-${desired.token}`), { force: true });
          process.exit();
        });
      } },
      sandbox: {
        image: "fixture",
        verifyGate: async () => ({ approved: true, profileId: "fixture", imageId: "fixture", platform: "test", serverVersion: "test" }),
        discoverOrphans: async () => [],
      },
    });
    return gateway.close;
  }
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${desired.token}`) { res.writeHead(403).end(); return; }
    if (req.url === "/_managed/health") { res.writeHead(204).end(); return; }
    if (req.url === "/_managed/shutdown") {
      void readFile(join(dir, "desired.json")).then(() => res.writeHead(409).end(), () => {
        res.writeHead(204).end(); server.close(() => { void rm(join(dir, `ready-${desired.token}`), { force: true }).finally(() => process.exit()); });
      });
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(desired.port, "127.0.0.1");
  await once(server, "listening");
  return async () => { server.close(); };
});
