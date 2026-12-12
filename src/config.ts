import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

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
    ...timeoutFields,
  })
  .strict();
const toolIdentity = z
  .object({
    server: z
      .string()
      .min(1)
      .refine((value) => !value.includes("*"), "Wildcards are not supported"),
    tool: z
      .string()
      .min(1)
      .refine((value) => !value.includes("*"), "Wildcards are not supported"),
  })
  .strict();
const policy = z
  .object({
    allow: z.array(toolIdentity).default([]),
  })
  .strict();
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
export async function loadConfig(path: string): Promise<Config> {
  return configSchema.parse(parseYaml(await readFile(path, "utf8")));
}
