import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { analyzeClaude, analyzeCodex, extractJsonObject } from "./transcript.mjs";

describe("analyzeClaude", () => {
  it("counts distinct assistant message ids as round trips incl. final", () => {
    const events = [
      { type: "system", session_id: "s1" },
      { type: "assistant", message: { id: "m1", model: "room-lead", usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: "tool_use", id: "t1", name: "mcp__kz__search", input: { query: "get_task" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "{\"hits\":[]}" }] }] } },
      // duplicate chunk of same message id must not add a round trip
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "" }] } },
      { type: "assistant", message: { id: "m2", usage: { input_tokens: 160, output_tokens: 20 }, content: [{ type: "tool_use", id: "t2", name: "mcp__kz__execute", input: { code: "return 1" } }] } },
      { type: "assistant", message: { id: "m3", content: [{ type: "text", text: "{\"ok\":true}" }] } },
      { type: "result", result: "{\"ok\":true}", total_cost_usd: 0.12, modelUsage: { "room-lead": { inputTokens: 500 } } },
    ];
    const a = analyzeClaude(events);
    assert.equal(a.roundTrips, 3);
    assert.equal(a.toolResults.length, 1);
    assert.ok(a.toolResults[0].stats.proxyTokens >= 1);
    assert.deepEqual(a.models, ["room-lead"]);
    assert.equal(a.clientUsage.inputTokens, 260);
    assert.equal(a.costUsd, 0.12);
    assert.equal(a.finalText, "{\"ok\":true}");
    assert.equal(a.turns[0].toolUses[0].id, "t1");
  });

  it("falls back to result modelUsage when per-message usage is empty", () => {
    const a = analyzeClaude([
      { type: "assistant", message: { id: "m1", usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: "text", text: "x" }] } },
      { type: "result", result: "x", modelUsage: { "room-lead": { inputTokens: 123, outputTokens: 45 } } },
    ]);
    assert.equal(a.clientUsage.source, "result-modelUsage");
  });

  it("falls back to last assistant text without a result event", () => {
    const a = analyzeClaude([
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "final here" }] } },
    ]);
    assert.equal(a.finalText, "final here");
    assert.equal(a.roundTrips, 1);
  });
});

describe("analyzeCodex", () => {
  it("groups consecutive tool items into one inferred turn", () => {
    const events = [
      { type: "thread.started", thread_id: "th1" },
      { type: "item.completed", item: { type: "reasoning", text: "..." } },
      { type: "item.completed", item: { type: "mcp_tool_call", server: "kz", tool: "search", result: { content: [{ type: "text", text: "{}" }] } } },
      { type: "item.completed", item: { type: "mcp_tool_call", server: "kz", tool: "execute", result: "{\"status\":\"succeeded\"}" } },
      { type: "item.completed", item: { type: "agent_message", text: "{\"ok\":true}" } },
      { type: "turn.completed", usage: { input_tokens: 1000, output_tokens: 50, reasoning_output_tokens: 5, total_tokens: 1055 } },
    ];
    const a = analyzeCodex(events);
    // 1 tool batch + 1 final text turn; reasoning not counted separately.
    assert.equal(a.roundTrips, 2);
    assert.equal(a.toolResults.length, 2);
    assert.equal(a.clientUsage.inputTokens, 1000);
    assert.equal(a.finalText, "{\"ok\":true}");
    assert.equal(a.completed, true);
  });

  it("reasoning items separate tool batches into distinct turns", () => {
    const call = (tool) => ({ type: "item.completed", item: { type: "mcp_tool_call", server: "kz", tool } });
    const reason = () => ({ type: "item.completed", item: { type: "reasoning", text: "thinking" } });
    const msg = (text) => ({ type: "item.completed", item: { type: "agent_message", text } });
    const a = analyzeCodex([reason(), call("t_a"), reason(), call("t_b"), call("t_c"), reason(), msg("{}")]);
    // batch1 (t_a), batch2 (t_b+t_c parallel batch), final text = 3
    assert.equal(a.roundTrips, 3);
  });

  it("counts separated batches separately (native parallel batches)", () => {
    const call = (tool) => ({ type: "item.completed", item: { type: "mcp_tool_call", server: "kz", tool } });
    const msg = (text) => ({ type: "item.completed", item: { type: "agent_message", text } });
    const a = analyzeCodex([call("t_a"), msg("checking"), call("t_b"), call("t_c"), msg("{}")]);
    assert.equal(a.roundTrips, 4);
  });
});

describe("extractJsonObject", () => {
  it("extracts the outermost JSON object from noisy text", () => {
    assert.deepEqual(extractJsonObject("noise {\"a\":1} tail"), { a: 1 });
    assert.equal(extractJsonObject("no json"), null);
    assert.equal(extractJsonObject(""), null);
  });
});
