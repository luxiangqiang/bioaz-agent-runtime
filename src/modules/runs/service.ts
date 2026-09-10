import { randomUUID } from "node:crypto";
import { config } from "../../config/index.js";
import { withUser } from "../../database/index.js";
import { runRequestSchema } from "../../shared/contracts.js";
import { AppError, notFound } from "../../shared/errors.js";
import { loadAgentConfiguration, type AgentRuntimeConfig } from "../agents/service.js";
import { executeDeepAgent } from "../execution/deep-agent-runner.js";
import type { ToolDisplayResult } from "../execution/tool-display.js";
import { loadThreadForRun } from "../threads/service.js";

export type RunEvent =
  | { type: "run.started"; runId: string }
  | { type: "message.delta"; delta: string }
  | { type: "tool.requested"; toolCallId: string; tool: string }
  | { type: "tool.started"; toolCallId: string; tool: string }
  | {
      type: "tool.completed";
      toolCallId: string;
      tool: string;
      displayName?: string;
      result?: ToolDisplayResult;
    }
  | { type: "tool.failed"; toolCallId: string; tool: string }
  | { type: "run.completed"; runId: string }
  | { type: "run.failed"; runId: string; error: string }
  | { type: "run.cancelled"; runId: string };

const activeRuns = new Map<
  string,
  { userId: string; controller: AbortController }
>();

function jsonValue(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return { value: String(value) };
  }
}

/**
 * 运行一次 run 任务方法
 * @param userId  用户ID
 * @param threadId  线程ID
 * @param raw  原始请求数据
 * @param emit  事件发射器
 * @param connectionSignal  连接信号
 */
export async function runThread(
  userId: string,
  threadId: string,
  raw: unknown,
  emit: (event: RunEvent) => void | Promise<void>,
  connectionSignal?: AbortSignal,
) {
  const parsed = runRequestSchema.parse(raw);
  const thread = await loadThreadForRun(userId, threadId);
  const runId = randomUUID();
  let agent: AgentRuntimeConfig | undefined;
  let configurationError: AppError | undefined;

  try {
    await withUser(userId, async (client) => {
      await client.query(
        `INSERT INTO runs(id, user_id, thread_id, client_message_id, status, started_at)
         VALUES ($1, $2, $3, $4, 'running', now())`,
        [
          runId,
          userId,
          threadId,
          parsed.client_message_id,
        ],
      );
      // 占用会话后，在一次查询快照内解析配置。业务失败仍提交 Run 和用户消息，统一收尾。
      try {
        agent = await loadAgentConfiguration(thread.agent_id, client);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        configurationError = error;
      }
      await client.query(
        `INSERT INTO messages(user_id, thread_id, run_id, role, content)
         VALUES ($1, $2, $3, 'user', jsonb_build_object('text', $4::text))`,
        [userId, threadId, runId, parsed.message],
      );
      await client.query(
        `UPDATE threads SET title = CASE WHEN title = 'New conversation' THEN left($2, 80) ELSE title END,
                            updated_at = now()
          WHERE id = $1`,
        [threadId, parsed.message],
      );
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error &&
      "code" in error &&
      error.code === "23505"
    ) {
      throw new AppError(409, "RUN_ALREADY_EXISTS");
    }
    throw error;
  }

  const controller = new AbortController();
  activeRuns.set(runId, { userId, controller });
  const onDisconnect = () => controller.abort(new Error("CLIENT_DISCONNECTED"));
  connectionSignal?.addEventListener("abort", onDisconnect, { once: true });
  if (connectionSignal?.aborted) onDisconnect();
  const timeout = setTimeout(
    () => controller.abort(new Error("RUN_TIMEOUT")),
    config().RUN_TIMEOUT_MS,
  );

  const toolAudits = new Map<string, { auditId: string; tool: string }>();
  try {
    await emit({ type: "run.started", runId });
    if (configurationError) throw configurationError;
    if (!agent) throw new Error("AGENT_CONFIGURATION_UNAVAILABLE");
    const history = await loadThreadForRun(userId, threadId);
    let answer = "";
    const execution = executeDeepAgent({
      agent,
      userId,
      runId,
      messages: history.messages,
      signal: controller.signal,
    });
    for await (const event of execution) {
      if (event.type === "message.delta") {
        await emit(event);
        continue;
      }
      if (event.type === "execution.completed") {
        answer = event.text;
        continue;
      }
      if (event.type === "tool.requested") {
        let audit = toolAudits.get(event.callId);
        if (!audit) {
          const auditId = randomUUID();
          audit = { auditId, tool: event.name };
          toolAudits.set(event.callId, audit);
          await withUser(userId, (client) =>
            client
              .query(
                `INSERT INTO tool_call_audits(id, user_id, thread_id, run_id, tool_key, status, arguments)
             VALUES ($1, $2, $3, $4, $5, 'requested', $6::jsonb)`,
                [
                  auditId,
                  userId,
                  threadId,
                  runId,
                  event.name,
                  JSON.stringify(jsonValue(event.input)),
                ],
              )
              .then(() => undefined),
          );
        }
        await emit({ type: "tool.requested", toolCallId: audit.auditId, tool: audit.tool });
        continue;
      }

      let audit = toolAudits.get(event.callId);
      if (!audit) {
        const auditId = randomUUID();
        audit = { auditId, tool: event.name };
        toolAudits.set(event.callId, audit);
        await withUser(userId, (client) =>
          client
            .query(
              `INSERT INTO tool_call_audits(id, user_id, thread_id, run_id, tool_key, status, arguments)
               VALUES ($1, $2, $3, $4, $5, 'running', $6::jsonb)`,
              [auditId, userId, threadId, runId, event.name, JSON.stringify(jsonValue("input" in event ? event.input : null))],
            )
            .then(() => undefined),
        );
      }
      if (event.type === "tool.started") {
        await withUser(userId, (client) =>
          client
            .query(
              `UPDATE tool_call_audits SET status = 'running', arguments = $2::jsonb WHERE id = $1`,
              [audit.auditId, JSON.stringify(jsonValue(event.input))],
            )
            .then(() => undefined),
        );
        await emit({ type: "tool.started", toolCallId: audit.auditId, tool: audit.tool });
        continue;
      }
      if (event.type === "tool.completed") {
        await withUser(userId, (client) =>
          client
            .query(
              `UPDATE tool_call_audits
                  SET status = 'completed', result = $2::jsonb, display_name = $3,
                      display_result = $4::jsonb, finished_at = now()
                WHERE id = $1`,
              [
                audit.auditId,
                JSON.stringify(jsonValue(event.output)),
                event.displayName ?? null,
                event.result ? JSON.stringify(event.result) : null,
              ],
            )
            .then(() => undefined),
        );
        await emit({
          type: "tool.completed",
          toolCallId: audit.auditId,
          tool: audit.tool,
          ...(event.displayName ? { displayName: event.displayName } : {}),
          ...(event.result ? { result: event.result } : {}),
        });
        continue;
      }
      await withUser(userId, (client) =>
        client
          .query(
            `UPDATE tool_call_audits SET status = 'failed', error_code = $2, finished_at = now() WHERE id = $1`,
            [
              audit.auditId,
              event.error instanceof Error ? event.error.message.slice(0, 200) : "TOOL_FAILED",
            ],
          )
          .then(() => undefined),
      );
      // 工具失败可能被 Agent 恢复处理，必须单独通知页面；内部错误仅保留在审计中。
      await emit({ type: "tool.failed", toolCallId: audit.auditId, tool: audit.tool });
    }
    if (!answer) throw new Error("EMPTY_AGENT_RESPONSE");
    await withUser(userId, async (client) => {
      await client.query(
        `INSERT INTO messages(user_id, thread_id, run_id, role, content)
         VALUES ($1, $2, $3, 'assistant', jsonb_build_object('text', $4::text))`,
        [userId, threadId, runId, answer],
      );
      await client.query(
        "UPDATE runs SET status = 'completed', finished_at = now() WHERE id = $1",
        [runId],
      );
      await client.query(
        "UPDATE threads SET updated_at = now() WHERE id = $1",
        [threadId],
      );
    });
    await emit({ type: "run.completed", runId });
  } catch (error) {
    const cancelled = controller.signal.aborted;
    const status = cancelled ? "cancelled" : "failed";
    const code = cancelled
      ? controller.signal.reason instanceof Error
        ? controller.signal.reason.message
        : "RUN_CANCELLED"
      : error instanceof Error
        ? error.message.slice(0, 200)
        : "RUN_FAILED";
    await withUser(userId, async (client) => {
      await client.query(
        "UPDATE runs SET status = $2, error_code = $3, finished_at = now() WHERE id = $1",
        [runId, status, code],
      );
      await client.query(
        "UPDATE tool_call_audits SET status = 'cancelled', error_code = $2, finished_at = now() WHERE run_id = $1 AND status IN ('requested', 'running')",
        [runId, code],
      );
    });
    if (cancelled) await emit({ type: "run.cancelled", runId });
    else await emit({ type: "run.failed", runId, error: code });
  } finally {
    clearTimeout(timeout);
    connectionSignal?.removeEventListener("abort", onDisconnect);
    activeRuns.delete(runId);
  }
}

// 取消当前正在运行的 Agent
export async function cancelRun(userId: string, runId: string) {
  const active = activeRuns.get(runId);
  if (active?.userId === userId) {
    active.controller.abort(new Error("RUN_CANCELLED"));
    return { id: runId, status: "cancelling" };
  }
  return withUser(userId, async (client) => {
    const result = await client.query<{ status: string }>(
      "SELECT status FROM runs WHERE id = $1",
      [runId],
    );
    if (!result.rowCount) notFound();
    if (["completed", "failed", "cancelled"].includes(result.rows[0].status))
      return { id: runId, status: result.rows[0].status };
    throw new AppError(409, "RUN_NOT_ACTIVE_IN_THIS_PROCESS");
  });
}
