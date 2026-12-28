import { createHash, randomBytes } from "node:crypto";
import { chmod, cp, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative as relativePath } from "node:path";
import { ManagedError, cleanupWarning, stageError } from "./managed-error.js";

const assets = ["dist", "node_modules", "package.json", "sandbox/Dockerfile", "sandbox/package.json", "sandbox/package-lock.json", "sandbox/runner.js"];

async function fingerprint(root: string) {
  const hash = createHash("sha256");
  hash.update(`node-abi\0${process.versions.modules}\0${process.platform}\0${process.arch}\0`);
  const canonicalRoot = await realpath(root);
  async function visit(path: string, relative: string, ancestors: Set<string>) {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      const target = await readlink(path);
      const resolved = await realpath(path);
      const relativeTarget = relativePath(canonicalRoot, resolved);
      if (isAbsolute(target) || relativeTarget === ".." || relativeTarget.startsWith("../")) throw new Error(`External runtime asset link: ${relative}`);
      hash.update(`l\0${relative}\0${target}\0`);
    } else if (info.isDirectory()) {
      const actual = await realpath(path);
      if (ancestors.has(actual)) throw new Error("Cyclic runtime asset link");
      hash.update(`d\0${relative}\0`);
      const next = new Set(ancestors).add(actual);
      for (const name of (await readdir(actual)).sort()) await visit(join(actual, name), `${relative}/${name}`, next);
    } else if (info.isFile()) {
      const bytes = await readFile(path);
      hash.update(`f\0${relative}\0${info.mode & 0o777}\0${bytes.length}\0`).update(bytes);
    } else throw new Error(`Unsupported runtime asset: ${relative}`);
  }
  for (const asset of assets) await visit(join(root, asset), asset, new Set());
  return hash.digest("hex");
}

async function unprotect(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory()) return;
  await chmod(path, 0o700);
  for (const name of await readdir(path)) await unprotect(join(path, name));
}

async function protect(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await protect(join(path, name));
    await chmod(path, 0o500);
  } else if (info.isFile()) await chmod(path, info.mode & 0o111 ? 0o500 : 0o400);
}

export async function verifyRelease(path: string, digest: string, nodeAbi: string): Promise<void> {
  if (nodeAbi !== process.versions.modules) throw new ManagedError("Managed runtime Node ABI changed; rebuild dependencies and reinstall the managed release");
  if (!/^[0-9a-f]{64}$/.test(digest) || await fingerprint(path) !== digest) throw new ManagedError("Installed release integrity check failed; rebuild dependencies and reinstall the managed release");
}

/** Publish a private, content-addressed release without mutating existing releases. */
export async function installRelease(source: string, root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = join(root, `.stage-${randomBytes(16).toString("hex")}`);
  await mkdir(stage, { mode: 0o700 });
  let failure: unknown;
  try {
    for (const asset of assets) {
      await mkdir(dirname(join(stage, asset)), { recursive: true, mode: 0o700 });
      await cp(join(source, asset), join(stage, asset), { recursive: true, verbatimSymlinks: true });
    }
    await protect(stage);
    const digest = await fingerprint(stage);
    const release = join(root, digest);
    try { await rename(stage, release); }
    catch (error) {
      try { await lstat(release); }
      catch { throw error; }
      if (await fingerprint(release) !== digest) throw new Error("Installed release content mismatch");
    }
    const parent = await open(root, "r");
    try { await parent.sync(); } finally { await parent.close(); }
    return { path: release, digest };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await unprotect(stage); await rm(stage, { recursive: true, force: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (failure !== undefined) throw cleanupWarning(stageError("release installation", failure), "release staging");
        throw stageError("release staging cleanup", error);
      }
    }
  }
}
