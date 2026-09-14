const publicErrors = new Set([
  "AGENT_SKILL_BINDING_INVALID",
  "AGENT_TOOL_BINDING_INVALID",
  "AGENT_SUBAGENT_BINDING_INVALID",
  "AGENT_DIRECT_CHAT_DISABLED",
  "AGENT_TOOL_PERMISSION_DENIED",
  "AGENT_DISABLED",
  "MODEL_NOT_ALLOWED",
  "TOOL_INPUT_INVALID",
  "RUN_TIMEOUT",
  "RUN_QUEUE_TIMEOUT",
  "RUN_CANCELLED",
  "RUNTIME_INTERRUPTED",
  "RUN_PERSISTENCE_FAILED",
  "RUN_FAILED",
]);

/** 只有明确允许的错误码进入历史和 SSE，供应商响应及内部异常留在服务端。 */
export function publicRunError(code: string): string {
  return publicErrors.has(code) ? code : "RUN_FAILED";
}

/** 浏览器和调度查询共用活动状态语义；终态不能回到队列。 */
export function isActiveRun(status: string): boolean {
  return status === "queued" || status === "running";
}
