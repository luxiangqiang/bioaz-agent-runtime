import { recordSubtask } from "../subtasks/repository.js";
import type { SubtaskEvent } from "../subtasks/delegation.js";
import type { DeepAgentExecutionEvent } from "../execution/deep-agent-runner.js";
import { randomUUID } from "node:crypto";
import { config } from "../../config/index.js";
import { withUser } from "../../database/index.js";
import { runRequestSchema } from "../../shared/contracts.js";
import { AppError, notFound } from "../../shared/errors.js";
import {
  loadAgentConfiguration,
  type AgentRuntimeConfig,
} from "../agents/service.js";
import { executeDeepAgent } from "../execution/deep-agent-runner.js";
import type { ToolDisplayResult } from "../execution/tool-display.js";
import { loadThreadForRun } from "../threads/service.js";

export type RunEvent = (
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
  | { type: "run.cancelled"; runId: string }
  | SubtaskEvent
) & { subtaskId?: string };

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
        [runId, userId, threadId, parsed.client_message_id],
      );
      // 查询当前运行 Agent 的相关关联关系以及子Agent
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
    agent?.subagents?.length
      ? config().SUBAGENT_RUN_TIMEOUT_MS
      : config().RUN_TIMEOUT_MS,
  );

  const toolAudits = new Map<string, { auditId: string; tool: string }>();
  let eventChain = Promise.resolve();
  let persistenceFailure: unknown;
  try {
    await emit({ type: "run.started", runId });
    if (configurationError) throw configurationError;
    if (!agent) throw new Error("AGENT_CONFIGURATION_UNAVAILABLE");
    const history = await loadThreadForRun(userId, threadId);
    let answer = "";
    /** 主子执行共用一个串行持久化出口，写入成功后才向浏览器推送。 */
    async function handle(event: DeepAgentExecutionEvent) {
      controller.signal.throwIfAborted();

      if ("subtask" in event) {
        await recordSubtask(userId, threadId, runId, event);
        await emit(event);
        return;
      }
      if (event.type === "message.delta") {
        await emit(event);
        return;
      }
      if (event.type === "execution.completed") {
        answer = event.text;
        return;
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
                `INSERT INTO tool_call_audits(id, user_id, thread_id, run_id, tool_key, status, arguments, subtask_id)
             VALUES ($1, $2, $3, $4, $5, 'requested', $6::jsonb, $7)`,
                [
                  auditId,
                  userId,
                  threadId,
                  runId,
                  event.name,
                  JSON.stringify(jsonValue(event.input)),
                  event.subtaskId ?? null,
                ],
              )
              .then(() => undefined),
          );
        }
        await emit({
          type: "tool.requested",
          toolCallId: audit.auditId,
          tool: audit.tool,
          ...(event.subtaskId ? { subtaskId: event.subtaskId } : {}),
        });
        return;
      }

      let audit = toolAudits.get(event.callId);
      if (!audit) {
        const auditId = randomUUID();
        audit = { auditId, tool: event.name };
        toolAudits.set(event.callId, audit);
        await withUser(userId, (client) =>
          client
            .query(
              `INSERT INTO tool_call_audits(id, user_id, thread_id, run_id, tool_key, status, arguments, subtask_id)
               VALUES ($1, $2, $3, $4, $5, 'running', $6::jsonb, $7)`,
              [
                auditId,
                userId,
                threadId,
                runId,
                event.name,
                JSON.stringify(
                  jsonValue("input" in event ? event.input : null),
                ),
                event.subtaskId ?? null,
              ],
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
        await emit({
          type: "tool.started",
          toolCallId: audit.auditId,
          tool: audit.tool,
          ...(event.subtaskId ? { subtaskId: event.subtaskId } : {}),
        });
        return;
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
          ...(event.subtaskId ? { subtaskId: event.subtaskId } : {}),
          ...(event.displayName ? { displayName: event.displayName } : {}),
          ...(event.result ? { result: event.result } : {}),
        });
        return;
      }
      await withUser(userId, (client) =>
        client
          .query(
            `UPDATE tool_call_audits SET status = 'failed', error_code = $2, finished_at = now() WHERE id = $1`,
            [
              audit.auditId,
              event.error instanceof Error
                ? event.error.message.slice(0, 200)
                : "TOOL_FAILED",
            ],
          )
          .then(() => undefined),
      );
      // 工具失败可能被 Agent 恢复处理，必须单独通知页面；内部错误仅保留在审计中。
      await emit({
        type: "tool.failed",
        toolCallId: audit.auditId,
        tool: audit.tool,
        ...(event.subtaskId ? { subtaskId: event.subtaskId } : {}),
      });
    }
    const dispatch = (event: DeepAgentExecutionEvent): Promise<void> => {
      const pending = eventChain.then(() => handle(event));
      eventChain = pending.catch((error: unknown) => {
        if (!controller.signal.aborted) {
          persistenceFailure = error;
          controller.abort(new Error("RUN_PERSISTENCE_FAILED"));
        }
      });
      return pending;
    };
    // 开始执行主 Agent 任务，子 Agent 任务在主 Agent 内部被调度
    const execution = executeDeepAgent({
      agent, // 主 Agent 配置，包含直接子 Agent 的信息
      userId, // 用户 ID，用于内部网络鉴权
      runId, // 当前运行的唯一标识
      messages: history.messages, // 历史消息记录
      signal: controller.signal, // 运行中断信号
      onSubtaskEvent: dispatch, // 子任务事件处理器
    });
    for await (const event of execution) await dispatch(event);
    await eventChain;
    if (persistenceFailure) throw persistenceFailure;
    controller.signal.throwIfAborted();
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
    await eventChain;
    const cancelled = controller.signal.aborted && !persistenceFailure;
    const status = cancelled ? "cancelled" : "failed";
    if (!controller.signal.aborted)
      controller.abort(new Error("RUN_TERMINATED"));
    const code = cancelled
      ? controller.signal.reason instanceof Error
        ? controller.signal.reason.message
        : "RUN_CANCELLED"
      : persistenceFailure
        ? "RUN_PERSISTENCE_FAILED"
        : error instanceof Error
          ? error.message.slice(0, 200)
          : "RUN_FAILED";
    const cancelledTasks = await withUser(userId, async (client) => {
      await client.query(
        "UPDATE runs SET status = $2, error_code = $3, finished_at = now() WHERE id = $1",
        [runId, status, code],
      );
      const tasks = await client.query(
        "UPDATE subtasks SET status='cancelled', finished_at=now(), error_code=$2 WHERE run_id=$1 AND status IN ('queued','running') RETURNING id, agent_id AS \"agentId\", agent_name AS \"agentName\", task",
        [runId, code],
      );
      await client.query(
        "UPDATE tool_call_audits SET status = 'cancelled', error_code = $2, finished_at = now() WHERE run_id = $1 AND status IN ('requested', 'running')",
        [runId, code],
      );
      return tasks.rows;
    });
    for (const task of cancelledTasks)
      await emit({
        type: "subtask.cancelled",
        subtask: { ...task, status: "cancelled" },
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
