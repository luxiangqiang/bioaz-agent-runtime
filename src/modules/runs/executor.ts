import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { config } from "../../config/index.js";
import { withUser } from "../../database/index.js";
import { AppError } from "../../shared/errors.js";
import { publicRunError } from "../../shared/run-status.js";
import type { AgentRuntimeConfig } from "../agents/service.js";
import {
  executeDeepAgent,
  type DeepAgentExecutionEvent,
} from "../execution/deep-agent-runner.js";
import { loadThreadForRun } from "../threads/service.js";
import { recordSubtaskWithClient } from "../subtasks/repository.js";
import { appendEvent, type RunEvent } from "./events.js";

export type PreparedRun = {
  userId: string;
  threadId: string;
  runId: string;
  agent?: AgentRuntimeConfig;
  configurationError?: AppError;
};

/** 终止未结束任务，保留草稿；所有子任务、工具和根终态与事件原子提交。 */
export async function settleRun(userId: string, runId: string, reason: string) {
  return withUser(userId, async (client) => {
    const row = await client.query(
      "SELECT status FROM runs WHERE id=$1 FOR UPDATE",
      [runId],
    );
    if (!row.rowCount || !["queued", "running"].includes(row.rows[0].status))
      return;
    const cancelled = reason === "RUN_CANCELLED";
    const status = cancelled ? "cancelled" : "failed";
    await client.query(
      "UPDATE runs SET status=$2,error_code=$3,finished_at=now() WHERE id=$1",
      [runId, status, reason],
    );
    const tasks = await client.query(
      `UPDATE subtasks SET status='cancelled',finished_at=now(),error_code=$2
      WHERE run_id=$1 AND status IN ('queued','running')
      RETURNING id,agent_id AS "agentId",agent_name AS "agentName",task`,
      [runId, reason],
    );
    await client.query(
      `UPDATE tool_call_audits SET status='cancelled',error_code=$2,finished_at=now()
      WHERE run_id=$1 AND status IN ('requested','running')`,
      [runId, reason],
    );
    for (const task of tasks.rows)
      await appendEvent(client, userId, runId, {
        type: "subtask.cancelled",
        subtask: { ...task, status: "cancelled" },
      });
    await appendEvent(
      client,
      userId,
      runId,
      cancelled
        ? { type: "run.cancelled", runId }
        : { type: "run.failed", runId, error: publicRunError(reason) },
    );
    await client.query(
      "UPDATE threads SET updated_at=now() WHERE id=(SELECT thread_id FROM runs WHERE id=$1)",
      [runId],
    );
  });
}

/** 仅检查快照内 Agent 的启停状态，不重新装配或替换提交时固定的配置。 */
async function startRun(run: PreparedRun, signal: AbortSignal) {
  await withUser(run.userId, async (client) => {
    signal.throwIfAborted();
    if (run.configurationError) throw run.configurationError;
    if (!run.agent) throw new AppError(409, "AGENT_DISABLED");
    const ids = [
      ...new Set([
        run.agent.agentId,
        ...(run.agent.subagents ?? []).map((child) => child.agentId),
      ]),
    ];
    const agents = await client.query(
      "SELECT id FROM agent_definitions WHERE id=ANY($1::uuid[]) AND enabled AND deleted_at IS NULL",
      [ids],
    );
    if (agents.rowCount !== ids.length)
      throw new AppError(409, "AGENT_DISABLED");
    const row = await client.query(
      "UPDATE runs SET status='running',started_at=now() WHERE id=$1 AND status='queued' RETURNING id",
      [run.runId],
    );
    if (!row.rowCount) throw new Error("RUN_NOT_QUEUED");
    await appendEvent(client, run.userId, run.runId, {
      type: "run.started",
      runId: run.runId,
    });
  });
}

/** JSON 审计不允许无法序列化的 SDK 值中断普通工具结果处理。 */
function jsonValue(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return { value: String(value) };
  }
}

/** 后台执行一次已接收 Run；不持有浏览器连接，所有进度从事务事件日志派发。 */
export async function executePreparedRun(
  run: PreparedRun,
  ownerSignal: AbortSignal,
  fatal: (error: unknown) => void,
) {
  const { userId, threadId, runId, agent } = run;
  const controller = new AbortController();
  const abort = () => controller.abort(ownerSignal.reason);
  ownerSignal.addEventListener("abort", abort, { once: true });
  if (ownerSignal.aborted) abort();
  const timeout = setTimeout(
    () => controller.abort(new Error("RUN_TIMEOUT")),
    agent?.subagents?.length
      ? config().SUBAGENT_RUN_TIMEOUT_MS
      : config().RUN_TIMEOUT_MS,
  );
  const toolAudits = new Map<string, { auditId: string; tool: string }>();
  let eventChain = Promise.resolve();
  let persistenceFailure: unknown;
  let answer = "";
  let textBuffer = "";
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  /** 单次事件的审计、展示投影与序号在相同事务中推进。 */
  async function handle(event: DeepAgentExecutionEvent) {
    controller.signal.throwIfAborted();
    if (event.type === "execution.completed") {
      answer = event.text;
      return;
    }
    await withUser(userId, async (client) => {
      const locked = await client.query(
        "SELECT status FROM runs WHERE id=$1 FOR UPDATE",
        [runId],
      );
      if (!locked.rowCount || locked.rows[0].status !== "running") return;
      controller.signal.throwIfAborted();
      const emit = (item: RunEvent) => appendEvent(client, userId, runId, item);
      const write = <T>(work: (client: PoolClient) => Promise<T>) =>
        work(client);
      if ("subtask" in event) {
        await recordSubtaskWithClient(client, userId, threadId, runId, event);
        await emit(event);
        return;
      }
      if (event.type === "message.delta") {
        await emit(event);
        return;
      }
      if (event.type === "tool.requested") {
        let audit = toolAudits.get(event.callId);
        if (!audit) {
          const auditId = randomUUID();
          audit = { auditId, tool: event.name };
          toolAudits.set(event.callId, audit);
          await write((client) =>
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
        await write((client) =>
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
        await write((client) =>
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
        await write((client) =>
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
      await write((client) =>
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
    });
  }

  /** 将主子事件串行写入；持久化失败立即通知调度器停止其它任务。 */
  function enqueue(event: DeepAgentExecutionEvent) {
    const pending = eventChain.then(() => handle(event));
    eventChain = pending.catch((error: unknown) => {
      if (!controller.signal.aborted) {
        persistenceFailure = error;
        controller.abort(new Error("RUN_PERSISTENCE_FAILED"));
        fatal(error);
      }
    });
    return pending;
  }

  /** 文本最多缓冲 100ms 或 8192 字符；非文本事件先刷出之前的片段，保持顺序。 */
  function flushText() {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (!textBuffer) return eventChain;
    const delta = textBuffer;
    textBuffer = "";
    return enqueue({ type: "message.delta", delta });
  }

  async function dispatch(event: DeepAgentExecutionEvent) {
    if (event.type === "message.delta") {
      textBuffer += event.delta;
      if (textBuffer.length >= 8192) await flushText();
      else
        flushTimer ??= setTimeout(() => {
          void flushText().catch(() => undefined);
        }, 100);
      return;
    }
    await flushText();
    await enqueue(event);
  }

  try {
    try {
      await startRun(run, controller.signal);
    } catch (error) {
      if (!(error instanceof AppError) && !controller.signal.aborted) {
        persistenceFailure = error;
        fatal(error);
      }
      throw error;
    }
    if (!agent) throw new Error("AGENT_CONFIGURATION_UNAVAILABLE");
    const history = await loadThreadForRun(userId, threadId).catch(
      (error: unknown) => {
        persistenceFailure = error;
        fatal(error);
        throw error;
      },
    );
    const execution = executeDeepAgent({
      agent,
      userId,
      runId,
      messages: history.messages,
      signal: controller.signal,
      onSubtaskEvent: dispatch,
    });
    for await (const event of execution) await dispatch(event);
    await flushText();
    await eventChain;
    if (persistenceFailure) throw persistenceFailure;
    controller.signal.throwIfAborted();
    if (!answer) throw new Error("EMPTY_AGENT_RESPONSE");
    await withUser(userId, async (client) => {
      const locked = await client.query(
        "SELECT status FROM runs WHERE id=$1 FOR UPDATE",
        [runId],
      );
      controller.signal.throwIfAborted();
      if (!locked.rowCount || locked.rows[0].status !== "running") return;
      await client.query(
        `INSERT INTO messages(user_id,thread_id,run_id,role,content)
        VALUES($1,$2,$3,'assistant',jsonb_build_object('text',$4::text))`,
        [userId, threadId, runId, answer],
      );
      await client.query(
        "UPDATE runs SET status='completed',finished_at=now() WHERE id=$1",
        [runId],
      );
      await client.query("UPDATE threads SET updated_at=now() WHERE id=$1", [
        threadId,
      ]);
      await appendEvent(client, userId, runId, {
        type: "run.completed",
        runId,
        text: answer,
      });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        persistenceFailure = error;
        fatal(error);
      }
      throw error;
    });
  } catch (error) {
    clearTimeout(flushTimer);
    await eventChain;
    const reason = persistenceFailure
      ? "RUN_PERSISTENCE_FAILED"
      : controller.signal.aborted
        ? controller.signal.reason instanceof Error
          ? controller.signal.reason.message
          : "RUN_CANCELLED"
        : error instanceof Error
          ? error.message.slice(0, 200)
          : "RUN_FAILED";
    controller.abort(new Error(reason));
    await settleRun(userId, runId, reason);
    // SQL 故障不能被当成普通模型/工具失败后继续调度。
    if (
      persistenceFailure ||
      (typeof error === "object" && error && "severity" in error)
    )
      fatal(error);
  } finally {
    clearTimeout(timeout);
    clearTimeout(flushTimer);
    ownerSignal.removeEventListener("abort", abort);
  }
}
