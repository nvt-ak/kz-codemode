import type { PolicyDecision } from "../policy.js";

export type ToolRef = Readonly<{
  server: string;
  tool: string;
}>;

export type PreflightResult = Readonly<{
  staticRefs: readonly ToolRef[];
  deniedRefs: readonly ToolRef[];
  configSuggestions: Readonly<{
    policy: {
      allow: readonly ToolRef[];
    };
  }>;
}>;

type TokenType =
  | "identifier"
  | "string"
  | "number"
  | "regex"
  | "punct"
  | "template_head"
  | "template_middle"
  | "template_tail";

type Token = Readonly<{
  type: TokenType;
  value: string;
}>;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "new",
  "else",
  "do",
  "yield",
  "await",
  "of",
]);

function isIdentifierStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    code === 36 || // $
    code >= 128
  );
}

function isIdentifierPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentifierStart(ch) || (code >= 48 && code <= 57);
}

function isWhitespace(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\f" ||
    ch === "\v"
  );
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function canPrecedeRegex(prev: Token | undefined): boolean {
  if (!prev) {
    return true;
  }
  switch (prev.type) {
    case "identifier":
      return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    case "number":
    case "string":
    case "regex":
    case "template_tail":
      return false;
    case "punct":
      return (
        prev.value !== ")" &&
        prev.value !== "]" &&
        prev.value !== "++" &&
        prev.value !== "--"
      );
    case "template_head":
    case "template_middle":
      return true;
  }
}

function decodeEscape(
  code: string,
  pos: number,
): { char: string; nextPos: number } {
  if (pos >= code.length) {
    return { char: "", nextPos: pos };
  }
  const esc = code[pos];
  switch (esc) {
    case "n":
      return { char: "\n", nextPos: pos + 1 };
    case "r":
      return { char: "\r", nextPos: pos + 1 };
    case "t":
      return { char: "\t", nextPos: pos + 1 };
    case "b":
      return { char: "\b", nextPos: pos + 1 };
    case "f":
      return { char: "\f", nextPos: pos + 1 };
    case "v":
      return { char: "\v", nextPos: pos + 1 };
    case "0":
      if (pos + 1 < code.length && isDigit(code[pos + 1])) {
        return { char: "\0", nextPos: pos + 1 };
      }
      return { char: "\0", nextPos: pos + 1 };
    case "\n":
      return { char: "", nextPos: pos + 1 };
    case "\r":
      return { char: "", nextPos: code[pos + 1] === "\n" ? pos + 2 : pos + 1 };
    case "x": {
      const hex = code.slice(pos + 1, pos + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return {
          char: String.fromCharCode(parseInt(hex, 16)),
          nextPos: pos + 3,
        };
      }
      return { char: "x", nextPos: pos + 1 };
    }
    case "u": {
      if (code[pos + 1] === "{") {
        const closeBrace = code.indexOf("}", pos + 2);
        if (closeBrace !== -1) {
          const hex = code.slice(pos + 2, closeBrace);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            const cp = parseInt(hex, 16);
            if (cp <= 0x10ffff) {
              return {
                char: String.fromCodePoint(cp),
                nextPos: closeBrace + 1,
              };
            }
          }
        }
        return { char: "u", nextPos: pos + 1 };
      }
      const hex = code.slice(pos + 1, pos + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return {
          char: String.fromCharCode(parseInt(hex, 16)),
          nextPos: pos + 5,
        };
      }
      return { char: "u", nextPos: pos + 1 };
    }
    default:
      return { char: esc, nextPos: pos + 1 };
  }
}

function readQuotedString(
  code: string,
  start: number,
  quote: string,
): { token: Token; nextPos: number } {
  let i = start + 1;
  let value = "";
  while (i < code.length) {
    const ch = code[i];
    if (ch === quote) {
      return { token: { type: "string", value }, nextPos: i + 1 };
    }
    if (ch === "\\") {
      const decoded = decodeEscape(code, i + 1);
      value += decoded.char;
      i = decoded.nextPos;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      // Unterminated string literal; recover gracefully at newline.
      return { token: { type: "string", value }, nextPos: i };
    }
    value += ch;
    i++;
  }
  return { token: { type: "string", value }, nextPos: i };
}

function readTemplateSegment(
  code: string,
  start: number,
  isHead: boolean,
): { token: Token; nextPos: number; hasInterpolation: boolean } {
  let i = start + 1;
  let value = "";
  while (i < code.length) {
    const ch = code[i];
    if (ch === "`") {
      return {
        token: { type: isHead ? "string" : "template_tail", value },
        nextPos: i + 1,
        hasInterpolation: false,
      };
    }
    if (ch === "$" && code[i + 1] === "{") {
      return {
        token: { type: isHead ? "template_head" : "template_middle", value },
        nextPos: i + 2,
        hasInterpolation: true,
      };
    }
    if (ch === "\\") {
      const decoded = decodeEscape(code, i + 1);
      value += decoded.char;
      i = decoded.nextPos;
      continue;
    }
    value += ch;
    i++;
  }
  return {
    token: { type: isHead ? "string" : "template_tail", value },
    nextPos: i,
    hasInterpolation: false,
  };
}

function readRegexLiteral(
  code: string,
  start: number,
): { token: Token; nextPos: number } {
  let i = start + 1;
  let inClass = false;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      i++;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      i++;
      continue;
    }
    if (ch === "/" && !inClass) {
      i++;
      while (i < code.length && isIdentifierPart(code[i])) {
        i++;
      }
      return {
        token: { type: "regex", value: code.slice(start, i) },
        nextPos: i,
      };
    }
    if (ch === "\n" || ch === "\r") {
      break;
    }
    i++;
  }
  return { token: { type: "regex", value: code.slice(start, i) }, nextPos: i };
}

function readNumberLiteral(
  code: string,
  start: number,
): { token: Token; nextPos: number } {
  let i = start;
  while (i < code.length) {
    const ch = code[i];
    if (isIdentifierPart(ch) || ch === ".") {
      i++;
    } else if (
      (ch === "+" || ch === "-") &&
      (code[i - 1] === "e" || code[i - 1] === "E")
    ) {
      i++;
    } else {
      break;
    }
  }
  return { token: { type: "number", value: code.slice(start, i) }, nextPos: i };
}

function tokenizeJs(code: string): Token[] {
  const tokens: Token[] = [];
  // Track brace depth at each active template interpolation so `}` resumes the template.
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;
  let i = 0;

  while (i < code.length) {
    const ch = code[i];

    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n" && code[i] !== "\r") {
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && code[i + 1] === "*") {
      const closeIdx = code.indexOf("*/", i + 2);
      i = closeIdx === -1 ? code.length : closeIdx + 2;
      continue;
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const { token, nextPos } = readQuotedString(code, i, ch);
      tokens.push(token);
      i = nextPos;
      continue;
    }

    // Template literal start
    if (ch === "`") {
      const { token, nextPos, hasInterpolation } = readTemplateSegment(
        code,
        i,
        true,
      );
      tokens.push(token);
      if (hasInterpolation) {
        templateBraceDepths.push(braceDepth);
      }
      i = nextPos;
      continue;
    }

    // Resume template literal when closing an interpolation's `}`
    if (
      ch === "}" &&
      templateBraceDepths.length > 0 &&
      templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
    ) {
      const { token, nextPos, hasInterpolation } = readTemplateSegment(
        code,
        i,
        false,
      );
      tokens.push(token);
      if (!hasInterpolation) {
        templateBraceDepths.pop();
      }
      i = nextPos;
      continue;
    }

    if (ch === "{") {
      braceDepth++;
      tokens.push({ type: "punct", value: "{" });
      i++;
      continue;
    }

    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ type: "punct", value: "}" });
      i++;
      continue;
    }

    // Regex literal vs division
    if (ch === "/" && canPrecedeRegex(tokens[tokens.length - 1])) {
      const { token, nextPos } = readRegexLiteral(code, i);
      tokens.push(token);
      i = nextPos;
      continue;
    }

    // Numbers
    if (
      isDigit(ch) ||
      (ch === "." && i + 1 < code.length && isDigit(code[i + 1]))
    ) {
      const { token, nextPos } = readNumberLiteral(code, i);
      tokens.push(token);
      i = nextPos;
      continue;
    }

    // Identifiers
    if (isIdentifierStart(ch)) {
      let end = i + 1;
      while (end < code.length && isIdentifierPart(code[end])) {
        end++;
      }
      tokens.push({ type: "identifier", value: code.slice(i, end) });
      i = end;
      continue;
    }

    // Multi-character punctuation relevant to call matching / regex detection
    const twoChar = code.slice(i, i + 2);
    if (twoChar === "?." && !isDigit(code[i + 2] ?? "")) {
      tokens.push({ type: "punct", value: "?." });
      i += 2;
      continue;
    }
    if (twoChar === "++" || twoChar === "--" || twoChar === "=>") {
      tokens.push({ type: "punct", value: twoChar });
      i += 2;
      continue;
    }

    tokens.push({ type: "punct", value: ch });
    i++;
  }

  return tokens;
}

function isToken(
  token: Token | undefined,
  type: TokenType,
  value?: string,
): boolean {
  if (!token || token.type !== type) {
    return false;
  }
  return value === undefined || token.value === value;
}

/**
 * Matches `mcp.call(`, `mcp["call"](`, `(mcp.call)(`, `(mcp["call"])(`, `(mcp).call(`, etc.
 * Returns the index of the opening `(` of the argument list, or -1 if not a match.
 */
function matchMcpCallOpenParen(
  tokens: readonly Token[],
  mcpIndex: number,
): number {
  let openParensBefore = 0;
  let back = mcpIndex - 1;
  while (back >= 0 && isToken(tokens[back], "punct", "(")) {
    openParensBefore++;
    back--;
  }

  const preceding = back >= 0 ? tokens[back] : undefined;
  if (isToken(preceding, "punct", ".") || isToken(preceding, "punct", "?.")) {
    return -1;
  }

  let cursor = mcpIndex + 1;
  let remainingClosures = openParensBefore;
  while (remainingClosures > 0 && isToken(tokens[cursor], "punct", ")")) {
    remainingClosures--;
    cursor++;
  }

  if (
    isToken(tokens[cursor], "punct", ".") &&
    isToken(tokens[cursor + 1], "identifier", "call")
  ) {
    cursor += 2;
  } else if (
    isToken(tokens[cursor], "punct", "[") &&
    isToken(tokens[cursor + 1], "string", "call") &&
    isToken(tokens[cursor + 2], "punct", "]")
  ) {
    cursor += 3;
  } else {
    return -1;
  }

  while (remainingClosures > 0 && isToken(tokens[cursor], "punct", ")")) {
    remainingClosures--;
    cursor++;
  }

  return isToken(tokens[cursor], "punct", "(") ? cursor : -1;
}

function extractFirstTwoStaticArgs(
  tokens: readonly Token[],
  openParenIndex: number,
): ToolRef | null {
  const args: Token[][] = [[]];
  let parenDepth = 1;
  let bracketDepth = 0;
  let braceDepth = 0;
  let templateDepth = 0;

  for (let i = openParenIndex + 1; i < tokens.length; i++) {
    const tok = tokens[i];
    const atTopLevel =
      parenDepth === 1 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      templateDepth === 0;

    if (tok.type === "punct") {
      if (tok.value === "(") {
        parenDepth++;
      } else if (tok.value === ")") {
        parenDepth--;
        if (parenDepth === 0) {
          break;
        }
      } else if (tok.value === "[") {
        bracketDepth++;
      } else if (tok.value === "]") {
        bracketDepth = Math.max(0, bracketDepth - 1);
      } else if (tok.value === "{") {
        braceDepth++;
      } else if (tok.value === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (tok.value === "," && atTopLevel) {
        if (args.length >= 2) {
          // Already collected the first two arguments; ignore trailing arguments.
          break;
        }
        args.push([]);
        continue;
      }
    } else if (tok.type === "template_head") {
      templateDepth++;
    } else if (tok.type === "template_tail") {
      templateDepth = Math.max(0, templateDepth - 1);
    }

    if (args.length <= 2) {
      args[args.length - 1].push(tok);
    }
  }

  const first = args[0];

  // toolRef object form: mcp.call({ server: "s", tool: "t" }, arguments)
  // Keys may be identifiers or strings, in either order. Anything dynamic
  // (spread, computed keys/values) is left to the runtime broker check.
  if (first[0] && isToken(first[0], "punct", "{")) {
    const fields = new Map<string, string>();
    let cursor = 1;
    let valid = true;
    while (cursor < first.length && !isToken(first[cursor], "punct", "}")) {
      const keyToken = first[cursor];
      const valueToken = first[cursor + 2];
      if (
        (!isToken(keyToken, "identifier") && !isToken(keyToken, "string")) ||
        !isToken(first[cursor + 1], "punct", ":") ||
        !isToken(valueToken, "string")
      ) {
        valid = false;
        break;
      }
      fields.set(keyToken.value, valueToken.value);
      cursor += 3;
      if (isToken(first[cursor], "punct", ",")) {
        cursor++;
      } else if (!isToken(first[cursor], "punct", "}")) {
        valid = false;
        break;
      }
    }
    if (
      valid &&
      isToken(first[cursor], "punct", "}") &&
      cursor === first.length - 1 &&
      fields.has("server") &&
      fields.has("tool")
    ) {
      return { server: fields.get("server")!, tool: fields.get("tool")! };
    }
    return null;
  }

  if (args.length < 2) {
    return null;
  }

  const second = args[1];
  if (first.length !== 1 || second.length !== 1) {
    return null;
  }
  if (first[0].type !== "string" || second[0].type !== "string") {
    return null;
  }

  return { server: first[0].value, tool: second[0].value };
}

export function extractStaticMcpCalls(code: string): ToolRef[] {
  const tokens = tokenizeJs(code);
  const seen = new Set<string>();
  const refs: ToolRef[] = [];

  for (let i = 0; i < tokens.length; i++) {
    if (!isToken(tokens[i], "identifier", "mcp")) {
      continue;
    }

    const openParenIndex = matchMcpCallOpenParen(tokens, i);
    if (openParenIndex === -1) {
      continue;
    }

    const ref = extractFirstTwoStaticArgs(tokens, openParenIndex);
    if (!ref) {
      continue;
    }

    const key = JSON.stringify([ref.server, ref.tool]);
    if (!seen.has(key)) {
      seen.add(key);
      refs.push(ref);
    }
  }

  return refs;
}

export function preflightExecuteCode(
  code: string,
  evaluate: (server: string, tool: string) => PolicyDecision,
): PreflightResult {
  const staticRefs = extractStaticMcpCalls(code);
  const deniedRefs: ToolRef[] = [];

  for (const ref of staticRefs) {
    const decision = evaluate(ref.server, ref.tool);
    if (!decision.allowed) {
      deniedRefs.push(ref);
    }
  }

  return Object.freeze({
    staticRefs,
    deniedRefs,
    configSuggestions: Object.freeze({
      policy: Object.freeze({
        allow: deniedRefs.map((ref) => ({
          server: ref.server,
          tool: ref.tool,
        })),
      }),
    }),
  });
}
