import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { percentile, summarize, reduction, pairedBootstrapReduction, mulberry32 } from "./stats.mjs";

describe("percentile (linear interpolation)", () => {
  it("interpolates between ranks", () => {
    assert.equal(percentile([10, 20, 30, 40], 50), 25);
    assert.equal(percentile([10, 20, 30, 40], 95), 38.5);
    assert.equal(percentile([7], 95), 7);
    assert.equal(percentile([], 50), null);
  });
});

describe("summarize / reduction", () => {
  it("computes mean, sd and cv", () => {
    const s = summarize([10, 20, 30]);
    assert.equal(s.n, 3);
    assert.equal(s.mean, 20);
    assert.equal(s.p50, 20);
    assert.ok(Math.abs(s.sd - 10) < 1e-9);
    assert.ok(Math.abs(s.cv - 0.5) < 1e-9);
  });
  it("reduction guards zero baseline", () => {
    assert.equal(reduction(100, 40), 0.6);
    assert.equal(reduction(0, 40), null);
    assert.equal(reduction(null, 40), null);
  });
  it("empty summary is nulls", () => {
    const s = summarize([]);
    assert.equal(s.n, 0);
    assert.equal(s.p95, null);
  });
});

describe("pairedBootstrapReduction", () => {
  it("is deterministic for a fixed seed", () => {
    const pairs = [
      { baseline: 10, treatment: 4 },
      { baseline: 12, treatment: 5 },
      { baseline: 9, treatment: 6 },
      { baseline: 11, treatment: 4 },
    ];
    const a = pairedBootstrapReduction(pairs, { resamples: 2000 });
    const b = pairedBootstrapReduction(pairs, { resamples: 2000 });
    assert.deepEqual(a, b);
    assert.ok(a.estimate > 0.5);
    assert.ok(a.ci95[0] <= a.estimate && a.estimate <= a.ci95[1]);
  });
  it("single pair gives estimate without CI", () => {
    const r = pairedBootstrapReduction([{ baseline: 4, treatment: 2 }]);
    assert.equal(r.nPairs, 1);
    assert.equal(r.estimate, 0.5);
    assert.equal(r.ci95, null);
  });
  it("mulberry32 is reproducible and in range", () => {
    const r1 = mulberry32(42);
    const seq = [r1(), r1(), r1()];
    const r2 = mulberry32(42);
    assert.deepEqual(seq, [r2(), r2(), r2()]);
    assert.ok(seq.every((v) => v >= 0 && v < 1));
  });
});
