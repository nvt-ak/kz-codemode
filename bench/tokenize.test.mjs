import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TOKENIZER, countProxyTokens, payloadStats, sumPayloadStats } from "./tokenize.mjs";

describe("pinned proxy tokenizer", () => {
  it("carries its identity for the report", () => {
    assert.equal(TOKENIZER.package, "gpt-tokenizer");
    assert.equal(TOKENIZER.version, "4.1.2");
    assert.equal(TOKENIZER.encoding, "cl100k_base");
    assert.equal(TOKENIZER.kind, "proxy");
  });
  it("counts a known string stably", () => {
    // cl100k_base: "hello world" is 2 tokens in this encoding family.
    assert.equal(countProxyTokens("hello world"), 2);
    assert.equal(countProxyTokens(""), 0);
    assert.equal(countProxyTokens(null), 0);
  });
  it("payloadStats reports tokens/bytes/chars consistently", () => {
    const s = payloadStats({ hello: "wörld" });
    assert.ok(s.proxyTokens >= 1);
    assert.ok(s.bytes > s.chars || s.bytes >= s.chars);
    assert.equal(s.chars, JSON.stringify({ hello: "wörld" }).length);
  });
  it("sumPayloadStats aggregates", () => {
    const s = sumPayloadStats(["hello world", { a: 1 }]);
    assert.equal(s.proxyTokens, countProxyTokens("hello world") + countProxyTokens({ a: 1 }));
  });
});
