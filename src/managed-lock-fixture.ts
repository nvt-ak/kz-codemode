import { withMigrationLock } from "./managed-transaction.js";
await withMigrationLock(process.argv[2], async () => {
  process.stdout.write("locked\n");
  await new Promise<void>(() => {});
});
