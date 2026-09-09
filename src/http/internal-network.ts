import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { config } from "../config/index.js";

export const internalHeader = {
  userId: "x-bioaz-user-id",
  role: "x-bioaz-role",
  sessionVersion: "x-bioaz-session-version",
  runId: "x-bioaz-run-id",
  agentId: "x-bioaz-agent-id",
  toolScope: "x-bioaz-tool-scope",
} as const;

const identitySchema = z.object({
  userId: z.string().uuid(),
  role: z.enum(["user", "admin"]),
  sessionVersion: z.coerce.number().int().positive(),
});

export type Identity = z.infer<typeof identitySchema>;


declare global {
  // Express exposes Request through this global namespace for application augmentation.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { identity?: Identity }
  }
}

function runtimeOrigin(): string {
  const settings = config();
  return `http://${settings.HOST}:${settings.PORT}`;
}

export function internalRuntimeHeaders(): Record<string, string> {
  return { origin: runtimeOrigin() };
}

/** 编码本次 Run 固定的工具 key；不携带版本或 Schema Hash。 */
export function encodeToolScope(toolKeys: string[]): string {
  return Buffer.from(JSON.stringify(toolKeys), "utf8").toString("base64url");
}

/** 重建可信 Run 上下文，工具授权范围只来自 Runtime 已读取的 Agent 关系。 */
export function internalMcpHeaders(input: {
  userId: string;
  runId: string;
  agentId: string;
  toolKeys: string[];
}): Record<string, string> {
  return {
    ...internalRuntimeHeaders(),
    [internalHeader.userId]: input.userId,
    [internalHeader.runId]: input.runId,
    [internalHeader.agentId]: input.agentId,
    [internalHeader.toolScope]: encodeToolScope(input.toolKeys),
  };
}

// 中间件：验证请求来源 + 解析请求身份 
export function internalIdentityMiddleware(req: Request, res: Response, next: NextFunction) {
  if (req.header("origin") !== new URL(config().WEB_BASE_URL).origin) {
    return res.status(403).json({ error: "INTERNAL_NETWORK_DENIED" });
  }
  const parsed = identitySchema.safeParse({
    userId: req.header(internalHeader.userId),
    role: req.header(internalHeader.role),
    sessionVersion: req.header(internalHeader.sessionVersion),
  });
  if (!parsed.success) return res.status(401).json({ error: "INVALID_INTERNAL_IDENTITY" });
  req.identity = parsed.data;
  next();
}

// 查询角色
export function adminOnly(req: Request, res: Response, next: NextFunction) {
  if (req.identity?.role !== "admin") return res.status(403).json({ error: "ADMIN_REQUIRED" });
  next();
}
