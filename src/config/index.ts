import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().default("http://localhost"),
  DATABASE_URL: z.string().url(),
  WEB_BASE_URL: z.string().url().default("http://localhost:3001"),
  MCP_URL: z.string().url().default("http://localhost:3001/api/mcp"),
  OPENAI_BASE_URL: z.string().url(),
  OPENAI_API_KEY: z.string().min(1),
  ALLOWED_MODELS: z.string().min(1),
  RUN_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  TOOL_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  MAX_AGENT_STEPS: z.coerce.number().int().min(1).max(64).default(8),
});

export type RuntimeConfig = z.infer<typeof schema> & { allowedModels: string[] };
let cached: RuntimeConfig | undefined;

export function config(): RuntimeConfig {
  if (!cached) {
    const parsed = schema.parse(process.env);
    cached = { ...parsed, allowedModels: parsed.ALLOWED_MODELS.split(",").map((item) => item.trim()).filter(Boolean) };
  }
  return cached;
}
