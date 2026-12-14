import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildReport, renderMarkdown } from "./report.mjs";

function rec(overrides = {}) {
  return {
    schemaVersion: 1,
    repId: "x",
    client: "claude",
    arm: "native",
    tier: "billed",
    scenario: "happy",
    taskId: "TASK-101",
    repIndex: 0,
    warmup: false,
    counted: true,
    wallMs: 1000,
    roundTrips: 4,
    tokens: {
      discovery: { proxyTokens: 100, bytes: 400 },
      intermediate: { proxyTokens: 800, bytes: 3200 },
      finalAnswer: { proxyTokens: 200, bytes: 800 },
      toolChannel: { proxyTokens: 900, bytes: 3600 },
    },
    upstreamCalls: { total: 6 },
    correctness: { pass: true, categories: { task: true, docs: true, code: true, tests: true, dispatch: true } },
    error: null,
    rerunCount: 0,
    ...overrides,
  };
}

function pairSet({ nativePass = true, codemodePass = true, nativeRt = 4, codemodeRt = 3, nativeTok = 800, codemodeTok = 500 } = {}) {
  const records = [];
  for (let i = 0; i < 6; i += 1) {
    records.push(rec({ repId: `n${i}`, arm: "native", repIndex: i, roundTrips: nativeRt, correctness: { pass: nativePass, categories: {} }, tokens: { discovery: { proxyTokens: 100, bytes: 400 }, intermediate: { proxyTokens: nativeTok, bytes: nativeTok * 4 }, finalAnswer: { proxyTokens: 200, bytes: 800 }, toolChannel: { proxyTokens: 100 + nativeTok, bytes: 400 + nativeTok * 4 } } }));
    records.push(rec({
      repId: `c${i}`,
      arm: "codemode",
      repIndex: i,
      roundTrips: codemodeRt,
      correctness: { pass: codemodePass, categories: {} },
      tokens: { discovery: { proxyTokens: 120, bytes: 480 }, intermediate: { proxyTokens: codemodeTok, bytes: codemodeTok * 4 }, finalAnswer: { proxyTokens: 200, bytes: 800 }, toolChannel: { proxyTokens: 120 + codemodeTok, bytes: 480 + codemodeTok * 4 } },
    }));
  }
  return records;
}

describe("buildReport gates", () => {
  it("S3 pass allows S1/S2 evaluation with declared denominators", () => {
    const report = buildReport({ inputs: [{ source: "fake", records: pairSet({}) }] });
    const gates = report.byClient.claude;
    assert.equal(gates.s3.status, "pass");
    assert.equal(gates.s1.status, "fail"); // 25% < 50% threshold
    assert.ok(Math.abs(gates.s1.comparison.estimate - 0.25) < 1e-9);
    assert.equal(gates.s2.status, "pass"); // 37.5% >= 30%
    assert.ok(Math.abs(gates.s2.comparison.estimate - 0.375) < 1e-9);
    assert.ok(gates.s1.comparison.ci95);
  });

  it("S3 fail blocks S1/S2 claims (blockedByS3)", () => {
    const report = buildReport({ inputs: [{ source: "fake", records: pairSet({ codemodePass: false }) }] });
    const gates = report.byClient.claude;
    assert.equal(gates.s3.status, "fail");
    assert.equal(gates.s1.status, "blockedByS3");
    assert.equal(gates.s2.status, "blockedByS3");
  });

  it("warmup records are excluded from aggregates but counted in inputs", () => {
    const records = [...pairSet({}), rec({ repId: "w", arm: "native", warmup: true, counted: false, wallMs: 99999 })];
    const report = buildReport({ inputs: [{ source: "fake", records }] });
    assert.equal(report.inputs.warmupRecords, 1);
    assert.equal(report.groups["claude|happy|native"].wallMs.max, 1000);
  });

  it("S4 section exists even when thresholds miss", () => {
    const report = buildReport({ inputs: [{ source: "fake", records: pairSet({ codemodeRt: 4, codemodeTok: 900 }) }] });
    assert.equal(report.byClient.claude.s1.status, "fail");
    assert.equal(report.byClient.claude.s2.status, "fail");
    assert.ok(report.s4["claude|happy|native"]);
    assert.equal(report.s4["claude|happy|native"].wallMsP50, 1000);
    const md = renderMarkdown(report);
    assert.ok(md.includes("S4 latency"));
    assert.ok(md.includes("blockedByS3") === false);
  });

  it("missing arm yields notMeasured, never a silent pass", () => {
    const report = buildReport({ inputs: [{ source: "fake", records: [rec({})] }] });
    assert.equal(report.byClient.claude.s3.status, "notMeasured");
    assert.equal(report.byClient.claude.s1.status, "notMeasured");
  });
});
