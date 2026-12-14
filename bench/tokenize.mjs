// Pinned proxy tokenizer for T09 category token counts.
//
// The gateway cannot know provider token counts and the company gateway
// model alias (`room-lead` in T08) does not disclose its tokenizer, so
// category breakdowns (discovery / intermediate / final) use one pinned
// BPE encoding for both arms. Relative reductions within a client are
// comparable across arms; absolute numbers are proxy tokens, NOT billed
// tokens. Client-reported usage is recorded separately (Tier A) and the
// report also carries UTF-8 byte counts as a sensitivity check.
import { countTokens } from "gpt-tokenizer/encoding/cl100k_base";

export const TOKENIZER = Object.freeze({
  package: "gpt-tokenizer",
  version: "4.1.2",
  encoding: "cl100k_base",
  kind: "proxy",
});

export function countProxyTokens(text) {
  if (text === undefined || text === null) return 0;
  const s = typeof text === "string" ? text : JSON.stringify(text);
  return s ? countTokens(s) : 0;
}

export function payloadStats(payload) {
  const s = typeof payload === "string" ? payload : JSON.stringify(payload ?? "");
  return {
    proxyTokens: countProxyTokens(s),
    bytes: Buffer.byteLength(s, "utf8"),
    chars: s.length,
  };
}

export function sumPayloadStats(payloads) {
  const out = { proxyTokens: 0, bytes: 0, chars: 0 };
  for (const p of payloads) {
    const s = payloadStats(p);
    out.proxyTokens += s.proxyTokens;
    out.bytes += s.bytes;
    out.chars += s.chars;
  }
  return out;
}
