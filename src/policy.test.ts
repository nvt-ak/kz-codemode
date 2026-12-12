import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configSchema } from './config.js';
import { createPolicySnapshot } from './policy.js';

test('policy defaults to deny and ignores read-only hints', () => {
  const config = configSchema.parse({});
  const policy = createPolicySnapshot(config.policy);
  assert.equal(policy.evaluate('docs', 'read').allowed, false);
  assert.equal(policy.evaluate('docs', 'read').reason, 'not_allowlisted');
});

test('policy allows only the exact server and tool pair', () => {
  const config = configSchema.parse({ policy: { allow: [{ server: 'docs', tool: 'read' }] } });
  const policy = createPolicySnapshot(config.policy);
  assert.equal(policy.evaluate('docs', 'read').allowed, true);
  assert.equal(policy.evaluate('other', 'read').allowed, false);
  assert.equal(policy.evaluate('docs', 'reader').allowed, false);
  assert.equal(policy.evaluate('docs', 'READ').allowed, false);
});

test('policy schema rejects wildcards, empty identities and unknown fields', () => {
  for (const entry of [
    { server: '*', tool: 'read' },
    { server: 'docs', tool: 'read*' },
    { server: '', tool: 'read' },
    { server: 'docs', tool: 'read', readOnlyHint: true },
  ]) {
    assert.throws(() => configSchema.parse({ policy: { allow: [entry] } }));
  }
  assert.throws(() => configSchema.parse({ policy: { allow: [], autoAllow: true } }));
});

test('policy version reflects semantics, not order or duplicates', () => {
  const a = { server: 'docs', tool: 'read' };
  const b = { server: 'graph', tool: 'search' };
  const first = createPolicySnapshot({ allow: [a, b, a] });
  const second = createPolicySnapshot({ allow: [b, a] });
  assert.equal(first.version, second.version);
  assert.notEqual(first.version, createPolicySnapshot({ allow: [a] }).version);
  assert.equal(first.evaluate('docs', 'read').version, first.version);
});

test('snapshot owns its data and cannot be modified by callers', () => {
  const entry = { server: 'docs', tool: 'read' };
  const input = { allow: [entry] };
  const policy = createPolicySnapshot(input);
  entry.tool = 'delete';
  input.allow.push({ server: 'docs', tool: 'write' });
  assert.equal(policy.evaluate('docs', 'read').allowed, true);
  assert.equal(policy.evaluate('docs', 'delete').allowed, false);
  assert.equal(policy.evaluate('docs', 'write').allowed, false);
  assert(Object.isFrozen(policy));
  assert(Object.isFrozen(policy.evaluate('docs', 'read')));
});
