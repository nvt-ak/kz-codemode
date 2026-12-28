import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { normalizeTrustedOrigin } from "./oauth-network.js";

export const trustedOriginsSchema = z.array(z.string().transform((value, ctx) => {
  try { return normalizeTrustedOrigin(value); } catch { ctx.addIssue({ code: "custom", message: "Invalid trusted OAuth origin" }); return z.NEVER; }
})).default([]);

const stringMap = z.record(z.string(), z.string());
const timeoutFields = {
  idleTimeoutMs: z.number().int().min(1).max(2147483647).optional(),
  maxTotalTimeoutMs: z.number().int().min(1).max(2147483647).optional(),
};
const stdio = z
  .object({
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: stringMap.optional(),
    inheritEnv: z
      .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/))
      .optional(),
    ...timeoutFields,
  })
  .strict();
const http = z
  .object({
    transport: z.literal("http"),
    url: z
      .url()
      .refine(
        (value) => ["http:", "https:"].includes(new URL(value).protocol),
        "Expected HTTP(S) URL",
      ),
    headers: stringMap.optional(),
    oauth: z.object({
      profile: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
      scope: z.string().min(1).max(1024),
      trustedOrigins: trustedOriginsSchema,
    }).strict().optional(),
    ...timeoutFields,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.oauth) return;
    const url = new URL(value.url);
    if (url.username || url.password || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) ctx.addIssue({ code: "custom", message: "OAuth requires HTTPS or loopback HTTP without URL credentials or fragment" });
    if (Object.keys(value.headers ?? {}).some(key => key.toLowerCase() === "authorization")) ctx.addIssue({ code: "custom", message: "OAuth cannot be combined with an Authorization header" });
  });
const exactIdentity = z.string().min(1)
  .refine((value) => !value.includes("*"), "Wildcards are not supported");
const toolIdentity = z
  .object({
    server: exactIdentity,
    tool: exactIdentity,
  })
  .strict();
export const policyChangesSchema = z.object({
  allow: z.array(toolIdentity),
  paused: z.array(exactIdentity),
}).strict();
const policy = policyChangesSchema.partial().extend({
  allow: z.array(toolIdentity).default([]),
  revision: z.uuid().optional(),
}).strict();
export const configSchema = z
  .object({
    servers: z
      .record(
        z.string().min(1),
        z.discriminatedUnion("transport", [stdio, http]),
      )
      .default({}),
    policy: policy.default({ allow: [] }),
  })
  .strict();
export type Config = z.infer<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;
export function parseConfig(text: string): Config {
  return configSchema.parse(parseYaml(text));
}
export async function loadConfig(path: string): Promise<Config> {
  return parseConfig(await readFile(path, "utf8"));
}
