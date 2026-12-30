import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { Ajv } from "@modelcontextprotocol/client/validators/ajv";
import type { Config } from "./config.js";
import type { Source } from "./managed-sources.js";
import { ManagedError } from "./managed-error.js";
import { applyOAuthBindings, type OAuthBinding } from "./oauth-resolver.js";
import {
  connectCatalog,
  listCatalog,
  type CatalogTool,
} from "./upstream-catalog.js";

type Approval = { server: string; tool: string };
type Probe = Approval & { arguments: Record<string, unknown> };
export type PickerSelection = { approvals: Approval[]; probe: Probe };
export type PickerSelections = Map<Source["scopes"][number], PickerSelection>;
type Scope = { source: Source; scope: Source["scopes"][number] };
const safe = (value: unknown) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .slice(0, 160);
class PickerCancelled extends ManagedError {
  constructor() {
    super("Setup cancelled; provider files unchanged.");
  }
}

export type DiscoveryProgress = {
  start: (server: string) => {
    phase: (value: string) => void;
    stop: () => void;
  };
};
export function createDiscoveryProgress(
  write: (text: string) => void,
  schedule: (callback: () => void) => { stop: () => void } = (callback) => {
    const timer = setInterval(callback, 5_000);
    timer.unref();
    return { stop: () => clearInterval(timer) };
  },
  now: () => number = Date.now,
): DiscoveryProgress {
  return {
    start(server) {
      const started = now();
      let phase = "connecting";
      const render = () =>
        write(
          `\r${safe(server)}: ${phase} (${Math.floor((now() - started) / 1000)}s elapsed)`,
        );
      render();
      const timer = schedule(render);
      return {
        phase(value) {
          phase = value;
          render();
        },
        stop() {
          timer.stop();
          write("\n");
        },
      };
    },
  };
}
const terminalProgress = createDiscoveryProgress((text) =>
  process.stdout.write(text),
);

export function effectiveDiscoveryTimeoutMs(override?: number): number {
  return override ?? 120_000;
}

const paginationNames = new Set(["limit", "pageSize", "page_size", "perPage", "per_page"]);

export function paginationSmokeDefault(schema: Record<string, unknown>): number | undefined {
  const type = schema.type;
  if (type !== "number" && type !== "integer" &&
      !(Array.isArray(type) && type.some((entry) => entry === "number" || entry === "integer")))
    return undefined;
  if ("$ref" in schema || "allOf" in schema || "anyOf" in schema || "oneOf" in schema || "not" in schema)
    return undefined;
  const min = typeof schema.minimum === "number" ? schema.minimum : undefined;
  const exclusive = typeof schema.exclusiveMinimum === "number" ? schema.exclusiveMinimum : undefined;
  const first = Math.max(1, Math.ceil(min ?? 0), exclusive === undefined ? 1 : Math.floor(exclusive) + 1);
  let step = 1;
  const multiple = typeof schema.multipleOf === "number" && schema.multipleOf > 0 ? schema.multipleOf : undefined;
  if (multiple) {
    const [coefficient, exponent = "0"] = String(multiple).toLowerCase().split("e");
    const decimals = (coefficient.split(".")[1]?.length ?? 0) - Number(exponent);
    if (!Number.isInteger(decimals) || Math.abs(decimals) > 12) return undefined;
    const scale = 10 ** Math.max(0, decimals);
    const numerator = Math.round(multiple * scale);
    if (!Number.isSafeInteger(numerator) || numerator <= 0) return undefined;
    const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;
    step = numerator / gcd(numerator, scale);
  }
  const candidates: number[] = [];
  for (let value = Math.ceil(first / step) * step, count = 0; count < 10_000 && Number.isSafeInteger(value); value += step, count++)
    candidates.push(value);
  for (const value of Array.isArray(schema.enum) ? schema.enum : [])
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) candidates.push(value);
  if (typeof schema.const === "number" && Number.isSafeInteger(schema.const) && schema.const > 0)
    candidates.push(schema.const);
  const validate = new Ajv({ strict: false, allErrors: true, ownProperties: true }).compile(schema);
  candidates.sort((left, right) => left - right);
  for (const candidate of candidates)
    if (Number.isFinite(candidate) && candidate > 0 && validate(candidate)) return candidate;
  return undefined;
}

export async function pickScopes(
  scopes: Scope[],
  bindings: OAuthBinding[],
  discoveryTimeoutMs?: number,
  progress: DiscoveryProgress = terminalProgress,
  selectScopes?: (ask: (message: string) => Promise<string>) => Promise<Scope[]>,
): Promise<PickerSelections> {
  let hidden = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!hidden) process.stdout.write(chunk);
      callback();
    },
  });
  const reader = createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once("SIGINT", interrupt);
  reader.on("SIGINT", interrupt);
  reader.on("close", interrupt);
  const ask = async (message: string, secret = false, allowEmpty = false) => {
    if (abort.signal.aborted) throw new PickerCancelled();
    let answer: string;
    try {
      if (secret) {
        process.stdout.write(message);
        hidden = true;
      }
      answer = await reader.question(secret ? "" : message, {
        signal: abort.signal,
      });
    } catch {
      throw new PickerCancelled();
    } finally {
      if (secret) {
        hidden = false;
        process.stdout.write("\n");
      }
    }
    if (!answer.length && !allowEmpty) throw new PickerCancelled();
    return answer;
  };
  const menu = async <T>(message: string, choices: { label: string; value: T }[]): Promise<T> => {
    if (abort.signal.aborted) throw new PickerCancelled();
    let selected = 0;
    const render = () => {
      process.stdout.write(`\r\u001b[2K${message} (↑/↓, Enter)\n`);
      for (const [index, choice] of choices.entries())
        process.stdout.write(`\u001b[2K${index === selected ? ">" : " "} ${choice.label}\n`);
    };
    hidden = true;
    render();
    try {
      let resolve!: (value: T) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
      const cleanup = () => {
        process.stdin.off("keypress", onKey);
        abort.signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => { cleanup(); reject(new PickerCancelled()); };
      const onKey = (_text: string, key: { name?: string; ctrl?: boolean }) => {
        if (key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "d"))) return onAbort();
        if (key.name === "return" || key.name === "enter") {
          cleanup();
          resolve(choices[selected].value);
        } else if (key.name === "up" || key.name === "down") {
          selected = (selected + (key.name === "up" ? -1 : 1) + choices.length) % choices.length;
          process.stdout.write(`\u001b[${choices.length + 1}A`);
          render();
        }
      };
      process.stdin.on("keypress", onKey);
      abort.signal.addEventListener("abort", onAbort, { once: true });
      return await promise;
    } finally { hidden = false; }
  };
  const confirm = async (message: string) => {
    const answer = await ask(message + " [yes/cancel]: ");
    if (answer.trim().toLowerCase() !== "yes") throw new PickerCancelled();
  };
  try {
    if (selectScopes) scopes = await selectScopes(ask);
    await confirm(
      "Connect to configured MCP servers to discover tools? Stdio servers execute configured commands; no tools will be called during discovery.",
    );
    const selections: PickerSelections = new Map();
    for (const { source, scope } of scopes) {
      console.log(
        `\nScope ${safe(source.path)} / ${safe(JSON.stringify(scope.path))}`,
      );
      const scopeBindings = bindings.filter(
        (b) =>
          b.source === source.real &&
          JSON.stringify(b.scope) === JSON.stringify(scope.path),
      );
      const servers: Config["servers"] = applyOAuthBindings(
        scope.servers,
        scopeBindings,
      );
      const catalog: { server: string; tool: CatalogTool }[] = [];
      for (const [server, spec] of Object.entries(servers)) {
        let client;
        const timeoutMs = effectiveDiscoveryTimeoutMs(discoveryTimeoutMs);
        const deadline = Date.now() + timeoutMs;
        const timeout = AbortSignal.timeout(timeoutMs);
        const signal = AbortSignal.any([abort.signal, timeout]);
        const status = progress.start(server);
        let phase = "connecting";
        try {
          client = await connectCatalog(spec, signal, timeoutMs);
          if (signal.aborted) throw signal.reason;
          phase = "listing tools";
          status.phase(phase);
          for (const tool of await listCatalog(client, spec, signal, deadline))
            catalog.push({ server, tool });
          if (signal.aborted || Date.now() > deadline)
            throw signal.reason ?? new Error("Discovery deadline exceeded");
        } catch (error) {
          if (abort.signal.aborted) throw new PickerCancelled();
          if (timeout.aborted)
            throw new ManagedError(
              `Discovery timed out for ${safe(server)} after ${timeoutMs}ms; provider files unchanged. Increase --discovery-timeout-ms for slow startup.`,
            );
          let code = "";
          let status = 0;
          if (error && typeof error === "object") {
            if ("code" in error && typeof error.code === "string")
              code = error.code;
            if ("status" in error && typeof error.status === "number")
              status = error.status;
          }
          const kind =
            code === "ENOENT"
              ? "configured command was not found"
              : code === "EACCES"
                ? "configured command could not be executed"
                : status === 401 || status === 403
                  ? "upstream authentication failed"
                  : phase === "connecting"
                    ? "MCP handshake failed"
                    : "tool catalog request failed";
          throw new ManagedError(
            `Discovery failed for ${safe(server)}: ${kind}; provider files unchanged.`,
          );
        } finally {
          status.stop();
          await client?.close().catch(() => {});
        }
      }
      if (!catalog.length)
        throw new ManagedError(
          "Catalog is empty for this scope; provider files unchanged.",
        );
      for (const [index, item] of catalog.entries())
        console.log(
          `${index + 1}. ${safe(item.server)} / ${safe(item.tool.name)} — ${safe(item.tool.description)} (readOnlyHint: ${item.tool.annotations?.readOnlyHint === true ? "true" : "not asserted"})`,
        );
      console.log(
        "Annotations are advisory. Selected tools grant real authority and may have side effects. Unselected tools are inaccessible.",
      );
      let chosen: number[] = [];
      while (!chosen.length) {
        const answer = await ask(
          "Select read capabilities (numbers and ranges, e.g. 1,3-5; blank cancels): ",
        );
        const numbers = new Set<number>();
        let valid = true;
        for (const part of answer.split(",")) {
          const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
          if (!match) {
            valid = false;
            break;
          }
          const start = Number(match[1]),
            end = Number(match[2] ?? match[1]);
          if (start < 1 || end < start || end > catalog.length) {
            valid = false;
            break;
          }
          for (let n = start; n <= end; n++) numbers.add(n - 1);
        }
        if (valid) chosen = [...numbers];
        else console.log("Invalid selection; enter listed numbers or ranges.");
      }
      const approvals = chosen.map((n) => ({
        server: catalog[n].server,
        tool: catalog[n].tool.name,
      }));
      await confirm(
        `Grant these ${approvals.length} exact capabilities in this scope? They may have side effects.`,
      );
      for (const [i, n] of chosen.entries())
        console.log(
          `${i + 1}. ${safe(catalog[n].server)} / ${safe(catalog[n].tool.name)}`,
        );
      let selected = -1;
      while (selected < 0) {
        const answer = await ask(
          "Choose a selected tool for the required smoke probe: ",
        );
        const n = Number(answer);
        if (Number.isInteger(n) && n >= 1 && n <= chosen.length)
          selected = chosen[n - 1];
        else console.log("Enter a listed number.");
      }
      const item = catalog[selected],
        schema = item.tool.inputSchema;
      let validate;
      try {
        validate = new Ajv({ strict: false, allErrors: true, ownProperties: true }).compile(schema);
      } catch {
        throw new ManagedError(
          "Unsupported tool input schema; provider files unchanged. Use an explicitly validated --read-probe.",
        );
      }
      const properties =
        schema.properties && typeof schema.properties === "object"
          ? schema.properties
          : {};
      const required = Array.isArray(schema.required) ? schema.required : [];
      console.log(
        "Argument fields (input values are hidden):",
      );
      const smokeDefaults = new Map<string, number>();
      for (const [name, raw] of Object.entries(properties)) {
        if (!paginationNames.has(name) || !raw || typeof raw !== "object") continue;
        try {
          const candidate = paginationSmokeDefault(raw as Record<string, unknown>);
          if (candidate !== undefined) smokeDefaults.set(name, candidate);
        } catch { /* Unsupported property schemas receive no suggested value. */ }
      }
      for (const [name, raw] of Object.entries(properties).slice(0, 100)) {
        const prop =
          raw && typeof raw === "object"
            ? (raw as Record<string, unknown>)
            : {};
        console.log(
          `  ${safe(name)}: ${safe(prop.type ?? "JSON")} ${required.includes(name) ? "required" : "optional"}`,
        );
      }
      for (const name of required.slice(0, 100))
        if (typeof name === "string" && !Object.hasOwn(properties, name))
          console.log(`  ${safe(name)}: JSON required (use Advanced full JSON)`);
      let args: Record<string, unknown>;
      let appliedDefaults: [string, number][] = [];
      while (true) {
        try {
          const fields: Record<string, unknown> = {};
          const usedDefaults = new Set<string>();
          let entire: unknown;
          const entries = Object.entries(properties);
          if (!entries.length) {
            entire = JSON.parse(await ask("JSON object arguments (hidden; {} for none): ", true));
          } else {
            for (const [name, raw] of entries) {
              const prop = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
              const primitive = ["string", "number", "integer", "boolean"].includes(String(prop.type)) ||
                (Array.isArray(prop.type) && prop.type.some((entry) => ["string", "number", "integer", "boolean"].includes(String(entry)))) ||
                Array.isArray(prop.enum);
              const smokeDefault = smokeDefaults.get(name);
              const pagination = paginationNames.has(name);
              const options = [
                ...(smokeDefault !== undefined ? [{ label: `Use smoke default (${smokeDefault})`, value: "default" }] : []),
                ...(primitive ? [{ label: "Enter value", value: "value" }] : []),
                ...(!required.includes(name) ? [{ label: pagination ? "Omit field (use upstream behavior; may return a large response)" : "Skip field", value: "skip" }] : []),
                { label: "Advanced full JSON", value: "json" },
                { label: "Cancel", value: "cancel" },
              ];
              const action = await menu(`${safe(name)} (${safe(prop.type ?? "JSON")})`, options);
              if (action === "cancel") throw new PickerCancelled();
              if (action === "skip") continue;
              if (action === "default") {
                fields[name] = smokeDefault;
                usedDefaults.add(name);
              } else if (action === "json") {
                usedDefaults.clear();
                entire = JSON.parse(await ask("JSON object arguments (hidden): ", true));
                break;
              }
              if (action === "value") {
                if (Array.isArray(prop.enum) || prop.type === "boolean") {
                  const values: unknown[] = Array.isArray(prop.enum) ? prop.enum : [true, false];
                  const choice = await menu(`${safe(name)} value`, [
                    ...values.map((value, index) => ({ label: `Option ${index + 1}: ${safe(JSON.stringify(value))}`, value: index })),
                    { label: "Cancel", value: -1 },
                  ]);
                  if (choice < 0) throw new PickerCancelled();
                  fields[name] = values[choice];
                } else {
                  const answer = await ask(`${safe(name)} value (hidden): `, true, prop.type === "string");
                  fields[name] = prop.type === "string" ? answer : JSON.parse(answer);
                }
              }
            }
          }
          const parsed = entire === undefined ? fields : entire;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            throw new Error();
          if (!validate(parsed)) {
            console.log(
              "Arguments do not match the schema; retry or select Advanced full JSON.",
            );
            continue;
          }
          args = parsed as Record<string, unknown>;
          appliedDefaults = [...smokeDefaults].filter(([name]) => usedDefaults.has(name));
          break;
        } catch (error) {
          if (error instanceof PickerCancelled) throw error;
          console.log(
            "Invalid JSON or arguments; retry. Input values are hidden.",
          );
        }
      }
      console.log(
        `Probe ${safe(item.server)} / ${safe(item.tool.name)}; argument keys: ${safe(Object.keys(args).slice(0, 100).join(", "))}. Values hidden.`,
      );
      if (appliedDefaults.length)
        console.log(`Applied pagination smoke defaults: ${appliedDefaults.map(([name, value]) => `${safe(name)}=${value}`).join(", ")}.`);
      await confirm(
        "Approve running this probe through the managed gateway during setup? The tool may have side effects.",
      );
      selections.set(scope, {
        approvals,
        probe: { server: item.server, tool: item.tool.name, arguments: args },
      });
    }
    console.log("Targets and selected permissions:");
    for (const { source, scope } of scopes) {
      console.log(
        `${safe(source.path)} / ${safe(JSON.stringify(scope.path))}:`,
      );
      for (const approval of selections.get(scope)!.approvals)
        console.log(`  ${safe(approval.server)} / ${safe(approval.tool)}`);
    }
    console.log(
      "Only selected tools are accessible through the gateway. Restart providers after setup.",
    );
    await confirm(
      "Close all providers, editors and other configuration writers before cutover. Confirm they are closed and approve migration.",
    );
    return selections;
  } finally {
    process.off("SIGINT", interrupt);
    reader.close();
  }
}
