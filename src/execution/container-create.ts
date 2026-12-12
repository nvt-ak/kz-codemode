import { randomBytes } from 'node:crypto';
import { dockerCommand, type DockerCommand } from './container-lifecycle.js';

export class ContainerCleanupPending extends Error {
  readonly cleanup_pending = true;
  constructor(readonly nameHint: string) {
    super(`Container creation unresolved; cleanup pending for ${nameHint}`);
  }
}

export async function createOwnedContainer(image: string, args: string[], command: DockerCommand = dockerCommand): Promise<{id: string}> {
  const token = randomBytes(32).toString('hex');
  const name = `kz-sandbox-${randomBytes(16).toString('hex')}`;
  try {
    const result = await command(['create', '--label', `kz-codemode.owner=${token}`, '--label', 'kz-codemode.sandbox=true', '--name', name, ...args, image]);
    const id = result.stdout.trim();
    if (result.code === 0 && /^[a-f0-9]{64}$/.test(id)) return {id};
  } catch { /* Reconcile a potentially accepted daemon request. */ }
  for (let attempt = 0; attempt < 3; attempt++) {
    const inspection = await command(['inspect', name]).catch(() => undefined);
    if (inspection?.code === 0) {
      const parsed: unknown = JSON.parse(inspection.stdout);
      const entry = Array.isArray(parsed) ? parsed[0] : parsed;
      const obj = entry as {Id?: unknown; Name?: unknown; Config?: {Labels?: Record<string, string>}};
      if (typeof obj.Id !== 'string' || !/^[a-f0-9]{64}$/.test(obj.Id) || obj.Name !== `/${name}` || obj.Config?.Labels?.['kz-codemode.owner'] !== token || obj.Config?.Labels?.['kz-codemode.sandbox'] !== 'true') throw new Error('Container ownership mismatch');
      return {id: obj.Id};
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new ContainerCleanupPending(name);
}
