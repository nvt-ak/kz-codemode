import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { withManagedLock } from "./managed-lock.js";
import { ManagedError } from "./managed-error.js";
import { parseJsonWithNumberCheck } from "./json-numbers.js";

const hash = (data: string) => createHash("sha256").update(data).digest("hex");
export type MigrationEntry = {
  path: string;
  original: string | null;
  replacement: string;
  mode: number;
  replacementMode?: number;
};
type SavedEntry = {
  path: string;
  backup: string;
  before: string;
  after: string;
  mode: number;
  intent?: boolean;
  created?: boolean;
  metadataBaseline?: string;
};
export type MigrationServers = { migrated: string[]; retained: string[] };
type Manifest = {
  version: 1;
  state: "preparing" | "active" | "rolled-back";
  entries: SavedEntry[];
  selection?: string[];
  servers?: MigrationServers;
};

async function atomic(
  path: string,
  data: string,
  mode: number,
  expected?: string | null,
  beforeCompare?: () => Promise<void>,
  replace = rename,
) {
  const temp = join(dirname(path), `.kz-codemode-${randomUUID()}.tmp`);
  try {
    const file = await open(temp, "wx", mode);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await chmod(temp, mode);
    if (expected !== undefined) {
      await beforeCompare?.();
      if ((await current(path)) !== expected)
        throw new Error(`Concurrent edit: ${path}`);
    }
    // rename is atomic, but no portable filesystem primitive makes this comparison
    // conditional on rename. Noncooperating writers can still race this last check.
    await replace(temp, path);
    const parent = await open(dirname(path), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await rm(temp, { force: true });
  }
}
async function manifestWrite(dir: string, manifest: Manifest) {
  await atomic(join(dir, "manifest.json"), JSON.stringify(manifest), 0o600);
}
async function manifestRead(dir: string): Promise<Manifest> {
  const value: unknown = JSON.parse(
    await readFile(join(dir, "manifest.json"), "utf8"),
  );
  if (
    !value ||
    typeof value !== "object" ||
    (value as Manifest).version !== 1 ||
    !Array.isArray((value as Manifest).entries)
  )
    throw new Error("Invalid migration manifest");
  return value as Manifest;
}
async function current(path: string): Promise<string | null> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error(`Not a regular file: ${path}`);
  return readFile(path, "utf8");
}

/** Cooperative operations share a kernel lock; external editors need not honor it. */
export async function withMigrationLock<T>(
  dir: string,
  action: () => Promise<T>,
): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  return withManagedLock(dir, "migration.lock", action);
}

/** Back up all originals and journal before changing any source. Caller owns the lock. */
export async function applyMigration(
  dir: string,
  inputs: MigrationEntry[],
  afterWrite?: (index: number) => Promise<void>,
  beforeCompare?: (index: number) => Promise<void>,
  replace = rename,
  selection?: string[],
  servers?: MigrationServers,
): Promise<void> {
  if (new Set(inputs.map((entry) => entry.path)).size !== inputs.length)
    throw new Error("Duplicate migration path");
  try {
    await stat(join(dir, "manifest.json"));
    throw new Error("Migration manifest already exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const entry of inputs)
    if ((await current(entry.path)) !== entry.original)
      throw new Error(`Concurrent edit: ${entry.path}`);
  const backupDir = join(dir, "backups");
  const entries: SavedEntry[] = inputs.map((entry, index) => ({
    path: entry.path,
    backup: join(backupDir, `${index}.bak`),
    before: hash(entry.original ?? ""),
    ...(entry.original === null ? { created: true } : {}),
    after: hash(entry.replacement),
    mode: entry.mode,
  }));
  const manifest: Manifest = {
    version: 1,
    state: "preparing",
    entries,
    ...(selection ? { selection } : {}),
    ...(servers ? { servers } : {}),
  };
  await manifestWrite(dir, manifest);
  await mkdir(backupDir, { mode: 0o700 });
  for (const [index, entry] of inputs.entries()) {
    const backup = await open(entries[index].backup, "wx", 0o600);
    try {
      await backup.writeFile(entry.original ?? "");
      await backup.sync();
    } finally {
      await backup.close();
    }
  }
  const backupDirectory = await open(backupDir, "r");
  try {
    await backupDirectory.sync();
  } finally {
    await backupDirectory.close();
  }
  try {
    for (const [index, entry] of inputs.entries()) {
      if ((await current(entry.path)) !== entry.original)
        throw new Error(`Concurrent edit: ${entry.path}`);
      entries[index].intent = true;
      await manifestWrite(dir, manifest);
      await atomic(
        entry.path,
        entry.replacement,
        entry.replacementMode ?? 0o600,
        entry.original,
        beforeCompare && (() => beforeCompare(index)),
        replace,
      );
      await afterWrite?.(index);
    }
    manifest.state = "active";
    await manifestWrite(dir, manifest);
  } catch (error) {
    try {
      await restore(dir, manifest);
    } catch {
      throw new ManagedError("Migration failed; rollback requires attention");
    }
    throw error;
  }
}

async function restore(
  dir: string,
  manifest: Manifest,
  beforeCompare?: (path: string) => Promise<void>,
) {
  const conflicts: string[] = [];
  for (const entry of manifest.entries) {
    if (
      entry.intent === false ||
      (manifest.state === "preparing" && entry.intent === undefined)
    )
      continue;
    try {
      const value = await current(entry.path);
      if (entry.created ? value === null : value !== null && hash(value) === entry.before) continue;
      if (value === null || hash(value) !== entry.after) {
        conflicts.push(entry.path);
        continue;
      }
      if (entry.created) {
        await beforeCompare?.(entry.path);
        if ((await current(entry.path)) !== value) {
          conflicts.push(entry.path);
          continue;
        }
        await rm(entry.path);
        continue;
      }
      const backup = await readFile(entry.backup, "utf8");
      if (hash(backup) !== entry.before) {
        conflicts.push(entry.path);
        continue;
      }
      const managed = await current(entry.path);
      if (managed === null || hash(managed) !== entry.after) {
        conflicts.push(entry.path);
        continue;
      }
      await atomic(
        entry.path,
        backup,
        entry.mode,
        managed,
        beforeCompare && (() => beforeCompare(entry.path)),
      );
    } catch {
      conflicts.push(entry.path);
    }
  }
  if (conflicts.length)
    throw new ManagedError(
      "Rollback conflict: provider files changed; resolve conflicts before retrying rollback",
    );
  manifest.state = "rolled-back";
  await manifestWrite(dir, manifest);
}
export async function readMigrationServers(dir: string): Promise<MigrationServers | undefined> {
  return (await manifestRead(dir)).servers;
}

export async function migrationState(dir: string) {
  return (await manifestRead(dir)).state;
}

async function verifySelection(manifest: Manifest, selected?: string[]) {
  if (!selected) return;
  if (
    !Array.isArray(manifest.selection) ||
    manifest.selection.some((path) => typeof path !== "string")
  )
    throw new ManagedError(
      "Original source selection is unknown; use rollback without --source before retrying",
    );
  const paths = manifest.selection;
  if (
    selected.length !== paths.length ||
    paths.some((path) => !selected.includes(path))
  )
    throw new ManagedError("Selected sources do not match original migration");
}

export async function verifyMigrationSelection(
  dir: string,
  selected?: string[],
): Promise<void> {
  await verifySelection(await manifestRead(dir), selected);
}

export async function recoverPreparingMigration(
  dir: string,
  selected?: string[],
): Promise<void> {
  await verifyMigrationSelection(dir, selected);
  await withMigrationLock(dir, async () => {
    const manifest = await manifestRead(dir);
    await verifySelection(manifest, selected);
    if (manifest.state === "preparing") await restore(dir, manifest);
  });
}

export async function verifyActiveMigration(
  dir: string,
  selected?: string[],
): Promise<void> {
  const manifest = await manifestRead(dir);
  if (manifest.state !== "active")
    throw new ManagedError("Migration is not active; use rollback");
  await verifySelection(manifest, selected);
  for (const entry of manifest.entries) {
    const value = await current(entry.path);
    if (value === null || hash(value) !== entry.after)
      throw new ManagedError("Managed provider configuration changed or is missing");
  }
}

/** Caller owns the migration lock. Only client disabledServers metadata may drift. */
export async function acceptClientMetadata(
  dir: string,
  selected?: string[],
  dryRun = false,
): Promise<void> {
  const manifestPath = join(dir, "manifest.json");
  const originalManifest = await readFile(manifestPath, "utf8");
  const manifest = await manifestRead(dir);
  if (manifest.state !== "active")
    throw new ManagedError("--force requires an active migration");
  await verifySelection(manifest, selected);
  const snapshots: { entry: SavedEntry; value: string }[] = [];
  for (const entry of manifest.entries) {
    const value = await current(entry.path);
    if (value === null)
      throw new ManagedError("--force cannot accept a missing provider file");
    // Instruction files and other non-provider entries remain strictly checked.
    const unchanged = hash(value) === entry.after;
    let parsed: unknown;
    let unsafeJsonNumber = false;
    try {
      if (unchanged) parsed = JSON.parse(value);
      else ({ value: parsed, unsafeJsonNumber } = parseJsonWithNumberCheck(value));
    } catch {
      if (unchanged) continue;
      throw new ManagedError("--force only accepts JSON client metadata changes");
    }
    if (unsafeJsonNumber)
      throw new ManagedError("--force cannot accept JSON numeric values that would lose precision; restore non-metadata changes before retrying");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        !("mcpServers" in parsed) || !parsed.mcpServers ||
        typeof parsed.mcpServers !== "object" || !("kz-codemode" in parsed.mcpServers) ||
        !parsed.mcpServers["kz-codemode"]) {
      if (unchanged) continue;
      throw new ManagedError("--force cannot accept changed gateway configuration");
    }
    const root: typeof parsed & { disabledServers?: unknown } = parsed;
    if (root.disabledServers !== undefined &&
        (!Array.isArray(root.disabledServers) ||
         root.disabledServers.some((name: unknown) => typeof name !== "string")))
      throw new ManagedError("Invalid disabledServers metadata");
    if (root.disabledServers?.includes("kz-codemode"))
      throw new ManagedError("kz-codemode is disabled; --force will not enable it");
    if (unchanged) continue;
    delete root.disabledServers;
    const baseline = hash(JSON.stringify(root, null, 2) + "\n");
    if (baseline !== (entry.metadataBaseline ?? entry.after))
      throw new ManagedError("--force refuses changes outside disabledServers metadata");
    entry.metadataBaseline = baseline;
    snapshots.push({ entry, value });
  }
  if (dryRun || !snapshots.length) return;
  const backupDir = join(dir, "backups", `checksum-${randomUUID()}`);
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  await atomic(join(backupDir, "manifest.json"), originalManifest, 0o600);
  for (const [index, { entry, value }] of snapshots.entries()) {
    await atomic(join(backupDir, `${index}.bak`), value, 0o600);
    entry.after = hash(value);
  }
  for (const { entry, value } of snapshots) {
    if (await current(entry.path) !== value)
      throw new ManagedError("Concurrent provider edit; checksum was not updated");
  }
  await atomic(manifestPath, JSON.stringify(manifest), 0o600, originalManifest);
}

export async function rollbackMigration(
  dir: string,
  beforeCompare?: (path: string) => Promise<void>,
  selected?: string[],
): Promise<void> {
  const manifest = await manifestRead(dir);
  await verifySelection(manifest, selected);
  if (manifest.state === "rolled-back") return;
  await restore(dir, manifest, beforeCompare);
}
