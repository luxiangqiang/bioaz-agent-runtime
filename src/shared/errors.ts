import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message = code,
  ) {
    super(message);
  }
}

export function notFound(): never {
  throw new AppError(404, "NOT_FOUND");
}

/** 将业务、请求格式和本地数据库约束映射为稳定错误，避免暴露 SQL 细节。 */
export function errorMiddleware(error: unknown, _req: Request, res: Response, next: NextFunction) {
  void next;
  if (error instanceof AppError) return res.status(error.status).json({ error: error.code, message: error.message });
  if (error instanceof ZodError) return res.status(400).json({ error: "VALIDATION_ERROR", issues: error.issues });
  if (typeof error === "object" && error && "code" in error && error.code === "23505") {
    return res.status(409).json({ error: "CONFLICT" });
  }
  if (typeof error === "object" && error && "code" in error && error.code === "23503") {
    return res.status(409).json({ error: "REFERENCE_NOT_FOUND" });
  }
  console.error("Unhandled request error", error);
  return res.status(500).json({ error: "INTERNAL_ERROR" });
}
