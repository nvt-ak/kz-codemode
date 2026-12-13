import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configSchema } from '../config.js';
import { createPolicySnapshot } from '../policy.js';
import { extractStaticMcpCalls, preflightExecuteCode } from './preflight.js';

test('extracts sequential and parallel mcp.call with single, double, and static template literals', () => {
  const code = `
    const a = await mcp.call('docs', "search", { q: 'auth' });
    const [b, c] = await Promise.all([
      mcp.call(\`graph\`, 'query', { limit: 10 }),
      mcp.call("fs", \`read_file\`),
    ]);
  `;

  assert.deepEqual(extractStaticMcpCalls(code), [
    { server: 'docs', tool: 'search' },
    { server: 'graph', tool: 'query' },
    { server: 'fs', tool: 'read_file' },
  ]);
});

test('extracts bracket notation mcp["call"] and parenthesized callees', () => {
  const code = `
    await mcp["call"]("s1", "t1", {});
    await mcp['call']('s2', 't2');
    await mcp[\`call\`](\`s3\`, \`t3\`);
    await (mcp.call)("s4", "t4");
    await (mcp["call"])("s5", "t5", { ok: true });
    await (mcp).call("s6", "t6");
  `;

  assert.deepEqual(extractStaticMcpCalls(code), [
    { server: 's1', tool: 't1' },
    { server: 's2', tool: 't2' },
    { server: 's3', tool: 't3' },
    { server: 's4', tool: 't4' },
    { server: 's5', tool: 't5' },
    { server: 's6', tool: 't6' },
  ]);
});

test('deduplicates repeated literal calls in order of first appearance', () => {
  const code = `
    await mcp.call("docs", "read", { id: 1 });
    await mcp.call('graph', 'search', {});
    await mcp['call'](\`docs\`, "read", { id: 2 });
    await (mcp.call)('docs', 'read');
    await mcp.call("graph", "search");
  `;

  assert.deepEqual(extractStaticMcpCalls(code), [
    { server: 'docs', tool: 'read' },
    { server: 'graph', tool: 'search' },
  ]);
});

test('skips dynamic or computed tool references without throwing', () => {
  const code = `
    const srv = "docs";
    await mcp.call(srv, "read", {});
    await mcp.call("docs", toolName, {});
    await mcp.call("do" + "cs", "read", {});
    await mcp.call(\`docs-\${env}\`, "read", {});
    await mcp.call("docs", \`read_\${suffix}\`, {});
    await mcp.call(getServer(), "read", {});
    await mcp.call("docs");
    await mcp.call("only_one",);
    await mcp.call("docs", "allowed_literal", { nested: mcp.call("inner", "tool") });
    const msg = \`prefix \${mcp.call("tmpl_srv", "tmpl_tool")}\`;
  `;

  assert.deepEqual(extractStaticMcpCalls(code), [
    { server: 'docs', tool: 'allowed_literal' },
    { server: 'inner', tool: 'tool' },
    { server: 'tmpl_srv', tool: 'tmpl_tool' },
  ]);
});

test('ignores fake mcp.call in comments, strings, regexes, and non-root member access', () => {
  const code = `
    // mcp.call("comment", "line");
    /*
      mcp.call("comment", "block");
      mcp["call"]("comment", "block2");
    */
    const s1 = 'mcp.call("single", "quote")';
    const s2 = "mcp.call('double', 'quote')";
    const s3 = \`mcp.call("template", "str")\`;
    const re = /mcp\\.call\\("regex", "lit"\\)/g;
    const re2 = /"fake"/;
    other.mcp.call("other", "member");
    other?.mcp.call("other_opt", "member");
    const bound = mcp.call.bind(mcp);
    await mcp.call("real", "tool");
  `;

  assert.deepEqual(extractStaticMcpCalls(code), [{ server: 'real', tool: 'tool' }]);
});

test('decodes string escape sequences in static arguments', () => {
  const code = `
    await mcp.call('ser\\'ver', "to\\"ol\\\\x");
    await mcp.call("a\\x2db", \`c\\u005fd\`);
  `;

  assert.deepEqual(extractStaticMcpCalls(code), [
    { server: "ser'ver", tool: 'to"ol\\x' },
    { server: 'a-b', tool: 'c_d' },
  ]);
});

test('handles malformed or incomplete code without throwing', () => {
  const code = `
    mcp.call("ok", "tool");
    mcp.call("unterminated
    /* unterminated comment mcp.call("no", "no")
  `;

  assert.deepEqual(extractStaticMcpCalls(code), [{ server: 'ok', tool: 'tool' }]);
});

test('extracts toolRef object form in both key orders and ignores dynamic ref values', () => {
  const code = `
    await mcp.call({ server: 'docs', tool: 'search' }, { q: 1 });
    await mcp.call({ "tool": "read", 'server': "fs" }, {});
    await mcp.call({ server, tool }, {});
    await mcp.call({ server: srv, tool: 'read' }, {});
    await mcp.call({ ...ref }, {});
    await mcp.call(ref, {});
    await mcp.call('docs', 'write', {});
  `;

  assert.deepEqual(extractStaticMcpCalls(code), [
    { server: 'docs', tool: 'search' },
    { server: 'fs', tool: 'read' },
    { server: 'docs', tool: 'write' },
  ]);
});

test('preflightExecuteCode collects multiple denied tools and builds exact configSuggestions without mutating policy', () => {
  const config = configSchema.parse({
    policy: {
      allow: [{ server: 'docs', tool: 'read' }],
    },
  });
  const policy = createPolicySnapshot(config.policy);
  const originalVersion = policy.version;

  const code = `
    await mcp.call("docs", "read", { id: 1 });
    await mcp.call("docs", "write", { id: 2 });
    await mcp["call"]("graph", "mutate", { node: "a" });
    await mcp.call("docs", "write", { id: 3 });
    await mcp.call(dynamicServer, "unknown", {});
  `;

  const result = preflightExecuteCode(code, (server, tool) => policy.evaluate(server, tool));

  assert.deepEqual(result.staticRefs, [
    { server: 'docs', tool: 'read' },
    { server: 'docs', tool: 'write' },
    { server: 'graph', tool: 'mutate' },
  ]);
  assert.deepEqual(result.deniedRefs, [
    { server: 'docs', tool: 'write' },
    { server: 'graph', tool: 'mutate' },
  ]);
  assert.deepEqual(result.configSuggestions, {
    policy: {
      allow: [
        { server: 'docs', tool: 'write' },
        { server: 'graph', tool: 'mutate' },
      ],
    },
  });

  // Policy remains completely unchanged
  assert.equal(policy.version, originalVersion);
  assert.equal(policy.evaluate('docs', 'write').allowed, false);
  assert.equal(policy.evaluate('graph', 'mutate').allowed, false);
});
