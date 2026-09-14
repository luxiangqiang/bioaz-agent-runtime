import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000), // HTTP 服务端口
  HOST: z.string().default("http://localhost"), // HTTP 服务主机地址
  DATABASE_URL: z.string().url(), // 数据库连接 URL
  WEB_BASE_URL: z.string().url().default("http://localhost:3001"), // Web 服务主机地址
  MCP_URL: z.string().url().default("http://localhost:3001/api/mcp"), // MCP 服务地址
  OPENAI_BASE_URL: z.string().url(), // OpenAI API 基础地址
  OPENAI_API_KEY: z.string().min(1), // OpenAI API 密钥
  ALLOWED_MODELS: z.string().min(1), // 允许使用的模型列表，逗号分隔
  RUN_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000), // 运行超时时间，单位毫秒
  RUN_MAX_CONCURRENCY: z.coerce.number().int().positive().default(10), // 根任务全局运行名额
  USER_RUN_MAX_CONCURRENCY: z.coerce.number().int().positive().default(2), // 单用户运行名额
  RUN_MAX_QUEUED: z.coerce.number().int().nonnegative().default(20), // 根任务全局等待容量
  USER_RUN_MAX_QUEUED: z.coerce.number().int().nonnegative().default(2), // 单用户等待容量
  MODEL_MAX_CONCURRENCY: z.coerce.number().int().positive().default(10), // 所有模型 HTTP 请求共用名额
  RUN_QUEUE_TIMEOUT_MS: z.coerce.number().int().positive().default(1_800_000), // 排队时限独立于执行时限
  SUBAGENT_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(3), // 子 Agent 最大并发数
  SUBAGENT_RUN_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000), // 子 Agent 运行超时时间，单位毫秒
  TOOL_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000), // 工具调用超时时间，单位毫秒
  MAX_AGENT_STEPS: z.coerce.number().int().min(1).max(64).default(8), // 最大 Agent 执行步骤数
});

export type RuntimeConfig = z.infer<typeof schema> & {
  allowedModels: string[];
};
let cached: RuntimeConfig | undefined;

export function config(): RuntimeConfig {
  if (!cached) {
    const parsed = schema.parse(process.env);
    cached = {
      ...parsed,
      allowedModels: parsed.ALLOWED_MODELS.split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    };
  }
  return cached;
}
