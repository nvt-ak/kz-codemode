import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  TASKS,
  goldenBundle,
  requiredCalls,
  TOOL_DESCRIPTIONS,
  primaryDoc,
  primaryComponent,
  envelopeForCall,
} from "./data.mjs";
import { gradeRep, evaluateS3 } from "./rubric.mjs";

const task = TASKS[0];
const golden = goldenBundle(task);
const goodCounters = requiredCalls(task).map((r) => ({
  server: r.server,
  tool: r.tool,
  args: { ...r.args },
}));

describe("dataset integrity", () => {
  it("golden bundle is derivable and self-consistent for every task", () => {
    for (const t of TASKS) {
      const g = goldenBundle(t);
      assert.equal(g.docId, primaryDoc(t).docId);
      assert.equal(g.body, primaryDoc(t).body);
      assert.deepEqual(g.components, t.components);
      assert.deepEqual(g.impacted, t.impacted[primaryComponent(t)]);
      assert.deepEqual(g.tests, t.tests[primaryComponent(t)]);
      assert.ok(g.body.length > 1000, "primary body should be realistic-sized");
      assert.ok(t.docs.length >= 5, "search results should include distractors");
    }
  });
  it("every logical tool has a distinct native description", () => {
    const descs = Object.values(TOOL_DESCRIPTIONS);
    assert.equal(new Set(descs).size, descs.length);
    assert.equal(descs.length, 6);
  });
  it("envelopeForCall reproduces fixture envelopes for required calls", () => {
    for (const req of requiredCalls(task)) {
      const env = envelopeForCall(req.server, req.tool, req.args);
      assert.ok(Array.isArray(env.content), `${req.tool} envelope content`);
      assert.ok(env.content[0].text.length > 2);
    }
  });
});

describe("gradeRep", () => {
  it("passes a correct bundle with correct dispatch", () => {
    const g = gradeRep({ task, finalParsed: { ...golden }, countersDelta: goodCounters });
    assert.equal(g.pass, true);
    assert.equal(g.categories.docs, true);
    assert.equal(g.categories.dispatch, true);
  });

  it("fails when dispatch is missing even if the final answer is lucky-correct", () => {
    const g = gradeRep({ task, finalParsed: { ...golden }, countersDelta: goodCounters.slice(0, 3) });
    assert.equal(g.pass, false);
    assert.equal(g.categories.dispatch, false);
    assert.ok(g.missingCalls.length >= 3);
  });

  it("fails on wrong-argument dispatch", () => {
    const counters = goodCounters.map((r) =>
      r.tool === "read_doc" ? { ...r, args: { docId: "DOC-N2" } } : r,
    );
    const g = gradeRep({ task, finalParsed: { ...golden }, countersDelta: counters });
    assert.equal(g.pass, false);
    assert.equal(g.categories.dispatch, false);
  });

  it("gives partial docs credit for marker-only body but does not pass", () => {
    const g = gradeRep({
      task,
      finalParsed: { ...golden, body: `SYNTHETIC-BODY-${golden.docId}` },
      countersDelta: goodCounters,
    });
    assert.equal(g.pass, false);
    assert.equal(g.categories.docs, false);
    assert.ok(g.scores.docs > 0 && g.scores.docs < 1);
  });

  it("fails unparseable/missing final format on every category", () => {
    const g = gradeRep({ task, finalParsed: null, countersDelta: goodCounters });
    assert.equal(g.pass, false);
    assert.equal(g.categories.format, false);
    assert.equal(g.scores.task, 0);
  });

  it("catches dishonest complete:true", () => {
    const g = gradeRep({
      task,
      finalParsed: { ...golden, tests: ["wrong"] },
      countersDelta: goodCounters,
    });
    assert.equal(g.pass, false);
    assert.equal(g.categories.completeFlag, false);
  });
});

describe("evaluateS3", () => {
  const rec = (pass) => ({ correctness: { pass } });
  it("passes equivalent arms above the floor", () => {
    const native = [rec(true), rec(true), rec(true), rec(true), rec(true)];
    const code = [rec(true), rec(true), rec(true), rec(true), rec(false)];
    assert.equal(evaluateS3(native, code).status, "pass");
  });
  it("fails when codemode falls more than the margin behind native", () => {
    const native = Array.from({ length: 10 }, () => rec(true));
    const code = [...Array.from({ length: 5 }, () => rec(true)), ...Array.from({ length: 5 }, () => rec(false))];
    assert.equal(evaluateS3(native, code).status, "fail");
  });
  it("fails the both-bad equivalence loophole", () => {
    const native = [rec(false), rec(false)];
    const code = [rec(false), rec(false)];
    assert.equal(evaluateS3(native, code).status, "fail");
  });
  it("reports notMeasured without reps", () => {
    assert.equal(evaluateS3([], []).status, "notMeasured");
  });
});
