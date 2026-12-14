// Transcript analyzers for billed reps (T09).
//
// Transcripts are parsed in memory only and never persisted; analyzers
// return counts, tool names, payload sizes and hashes — not payload text
// or generated code. Round-trip counting is pre-registered per client:
//
// - Claude (`-p` stream-json): one round trip per distinct assistant
//   message id (each id is one model API response), including the final
//   text-only response. Tool-result payloads are counted when the client
//   emits user/tool_result blocks; otherwise the runner reconstructs
//   payload sizes from fixture ground truth and marks the source.
// - Codex (`exec --json`): the JSONL stream exposes no per-internal-turn
//   boundary, so a round trip is inferred as one batch of consecutive
//   completed mcp_tool_call items, plus one per agent_message item
//   (minimum 1). This proxy is declared and used only for within-client
//   paired comparisons (native vs Code Mode on the same client).
import { createHash } from "node:crypto";
import { payloadStats } from "./tokenize.mjs";

export const sha256Prefix = (text) =>
  createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 16);

export function extractJsonObject(text) {
  if (!text) return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function toolTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block?.type === "text") return block.text ?? "";
      return JSON.stringify(block);
    })
    .join("\n");
}

export function analyzeClaude(events) {
  const turnsById = new Map();
  const orderedTurns = [];
  const toolResults = [];
  const models = new Set();
  let finalText = "";
  let costUsd = 0;
  let resultUsage = null;
  let sessionId = null;

  const usageSum = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, seen: false };

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "system" && ev.session_id) sessionId = ev.session_id;

    if (ev.type === "assistant" && ev.message) {
      const msgId = ev.message.id ?? `anon-${orderedTurns.length}`;
      if (!turnsById.has(msgId)) {
        const turn = { id: msgId, tools: [], text: "" };
        turnsById.set(msgId, turn);
        orderedTurns.push(turn);
        const usage = ev.message.usage;
        if (usage && typeof usage === "object") {
          const hasTokens =
            (usage.input_tokens ?? 0) > 0 ||
            (usage.output_tokens ?? 0) > 0 ||
            (usage.cache_read_input_tokens ?? 0) > 0 ||
            (usage.cache_creation_input_tokens ?? 0) > 0;
          if (hasTokens) usageSum.seen = true;
          usageSum.inputTokens += usage.input_tokens ?? 0;
          usageSum.outputTokens += usage.output_tokens ?? 0;
          usageSum.cacheReadTokens += usage.cache_read_input_tokens ?? 0;
          usageSum.cacheCreationTokens += usage.cache_creation_input_tokens ?? 0;
        }
        if (ev.message.model) models.add(ev.message.model);
      }
      const turn = turnsById.get(msgId);
      for (const block of ev.message.content ?? []) {
        if (block.type === "tool_use") {
          turn.tools.push({
            id: block.id ?? null,
            name: block.name,
            inputStats: payloadStats(block.input ?? {}),
            inputHash: sha256Prefix(JSON.stringify(block.input ?? {})),
          });
        } else if (block.type === "text") {
          turn.text += block.text ?? "";
        }
      }
    }

    if (ev.type === "user" && ev.message?.content) {
      for (const block of ev.message.content) {
        if (block.type === "tool_result") {
          const textPayload = toolTextContent(block.content);
          toolResults.push({
            toolUseId: block.tool_use_id ?? null,
            isError: block.is_error === true,
            stats: payloadStats(textPayload),
            hash: sha256Prefix(textPayload),
          });
        }
      }
    }

    if (ev.type === "result") {
      if (typeof ev.result === "string") finalText = ev.result;
      if (typeof ev.total_cost_usd === "number") costUsd += ev.total_cost_usd;
      for (const m of Object.keys(ev.modelUsage ?? {})) models.add(m);
      if (ev.modelUsage) resultUsage = ev.modelUsage;
      if (ev.usage) resultUsage = resultUsage ?? ev.usage;
    }
  }

  if (!finalText) {
    for (let i = orderedTurns.length - 1; i >= 0; i -= 1) {
      if (orderedTurns[i].text) { finalText = orderedTurns[i].text; break; }
    }
  }

  const toolTurns = orderedTurns.filter((t) => t.tools.length > 0);
  const finalTurns = orderedTurns.length - toolTurns.length;
  // Map tool_use ids to names so tool_result payloads can be classified.
  // (Turns above intentionally do not retain ids; classification by order
  // is done by the runner using inputStats/tool names per turn.)

  return {
    client: "claude",
    roundTrips: orderedTurns.length,
    roundTripDetail: {
      countMethod: "claude-assistant-message-id",
      discoveryTurns: 0, // filled by runner classification
      toolTurns: toolTurns.length,
      finalTurns,
    },
    turns: orderedTurns.map((t) => ({
      kind: t.tools.length ? "tool" : "text",
      tools: t.tools.map((x) => x.name),
      toolUses: t.tools.map((x) => ({ id: x.id, name: x.name, inputStats: x.inputStats, inputHash: x.inputHash })),
    })),
    toolResults,
    toolResultPayloadSource: toolResults.length ? "transcript" : "unavailable",
    finalText,
    finalHash: sha256Prefix(finalText),
    models: [...models],
    sessionHash: sessionId ? sha256Prefix(sessionId) : null,
    clientUsage: usageSum.seen
      ? {
          inputTokens: usageSum.inputTokens,
          outputTokens: usageSum.outputTokens,
          cacheReadTokens: usageSum.cacheReadTokens,
          cacheCreationTokens: usageSum.cacheCreationTokens,
          source: "per-assistant-message-usage",
        }
      : resultUsage
        ? { source: "result-modelUsage", raw: resultUsage }
        : null,
    costUsd: costUsd || null,
  };
}

export function analyzeCodex(events) {
  const items = [];
  let finalText = "";
  let usage = null;
  let threadId = null;
  let completed = false;
  let failure = null;

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "thread.started") threadId = ev.thread_id ?? threadId;
    if (ev.type === "item.completed" && ev.item) {
      items.push(ev.item);
      if (ev.item.type === "agent_message" && typeof ev.item.text === "string") {
        finalText = ev.item.text;
      }
    }
    if (ev.type === "turn.completed") {
      usage = ev.usage ?? null;
      completed = true;
    }
    if (ev.type === "turn.failed") failure = ev.error?.message ?? "turn.failed";
    if (ev.type === "error" && ev.message) failure = failure ?? String(ev.message);
  }

  // Infer turns: consecutive mcp_tool_call items form one batch; each
  // agent_message is its own (text) turn. Reasoning items accompany a
  // turn and are not counted separately.
  const turns = [];
  let currentBatch = null;
  const flushBatch = () => {
    if (currentBatch) turns.push(currentBatch);
    currentBatch = null;
  };
  for (const item of items) {
    if (item.type === "mcp_tool_call") {
      if (!currentBatch) currentBatch = { kind: "tool", tools: [] };
      currentBatch.tools.push(`mcp__${item.server ?? "?"}__${item.tool ?? "?"}`);
    } else if (item.type === "agent_message") {
      flushBatch();
      turns.push({ kind: "text", tools: [] });
    } else if (item.type === "reasoning") {
      // A reasoning item starts a new model turn; without flushing here,
      // tool batches separated by reasoning would merge into one.
      flushBatch();
    }
  }
  flushBatch();
  if (!turns.length) turns.push({ kind: "text", tools: [] });

  const toolResults = [];
  for (const item of items) {
    if (item.type === "mcp_tool_call" && item.result != null) {
      const textPayload = typeof item.result === "string" ? item.result : JSON.stringify(item.result);
      toolResults.push({
        name: `mcp__${item.server ?? "?"}__${item.tool ?? "?"}`,
        isError: false,
        stats: payloadStats(textPayload),
        hash: sha256Prefix(textPayload),
      });
    }
  }

  const toolTurns = turns.filter((t) => t.kind === "tool").length;
  return {
    client: "codex",
    roundTrips: turns.length,
    roundTripDetail: {
      countMethod: "codex-tool-batch-plus-text-proxy",
      discoveryTurns: 0, // filled by runner classification
      toolTurns,
      finalTurns: turns.length - toolTurns,
    },
    turns,
    toolResults,
    toolResultPayloadSource: toolResults.length ? "transcript" : "unavailable",
    finalText,
    finalHash: sha256Prefix(finalText),
    models: [], // runner fills from usage/config observation if present
    threadHash: threadId ? sha256Prefix(threadId) : null,
    clientUsage: usage
      ? {
          inputTokens: usage.input_tokens ?? null,
          outputTokens: usage.output_tokens ?? null,
          reasoningOutputTokens: usage.reasoning_output_tokens ?? null,
          totalTokens: usage.total_tokens ?? null,
          source: "turn.completed-usage",
        }
      : null,
    completed,
    failure,
  };
}
