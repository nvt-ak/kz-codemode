import { createHash } from 'node:crypto';
import type { Config } from './config.js';

type PolicyConfig = Config['policy'];
export type PolicyDecision = Readonly<{
  allowed: boolean;
  reason: 'allowed' | 'not_allowlisted';
  version: string;
}>;
export type PolicySnapshot = Readonly<{
  version: string;
  evaluate(server: string, tool: string): PolicyDecision;
}>;

const identityKey = (server: string, tool: string) => JSON.stringify([server, tool]);

export function createPolicySnapshot(config: PolicyConfig): PolicySnapshot {
  const identities = [...new Set(config.allow.map(({ server, tool }) => identityKey(server, tool)))].sort();
  const allowed = new Set(identities);
  const version = createHash('sha256').update(JSON.stringify(identities)).digest('hex');
  return Object.freeze({
    version,
    evaluate(server: string, tool: string): PolicyDecision {
      const isAllowed = allowed.has(identityKey(server, tool));
      return Object.freeze({
        allowed: isAllowed,
        reason: isAllowed ? 'allowed' : 'not_allowlisted',
        version,
      });
    },
  });
}
