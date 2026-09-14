import type { PoolClient } from "pg";
import { withUser } from "../../database/index.js";
import { notFound, AppError } from "../../shared/errors.js";
import type { SubtaskEvent } from "../subtasks/delegation.js";
import type { ToolDisplayResult } from "../execution/tool-display.js";
import { loadRunHistory } from "../subtasks/repository.js";
import { publicRunError } from "../../shared/run-status.js";

export type RunEvent = (
  | { type: "run.queued"; runId: string }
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
  | { type: "run.completed"; runId: string; text: string }
  | { type: "run.failed"; runId: string; error: string }
  | { type: "run.cancelled"; runId: string }
  | SubtaskEvent
) & { subtaskId?: string };

export type StoredRunEvent = RunEvent & { seq: number };

/** 与展示投影共用调用方事务，序号只在提交成功后对订阅者可见。 */
export async function appendEvent(
  client: PoolClient,
  userId: string,
  runId: string,
  event: RunEvent,
) {
  const result = await client.query<{ seq: number }>(
    `UPDATE runs SET event_seq=event_seq+1,
      draft_text=CASE WHEN $3='message.delta' THEN draft_text || $4
                      WHEN $3='run.completed' THEN $4 ELSE draft_text END
     WHERE id=$1 AND user_id=$2 RETURNING event_seq AS seq`,
    [
      runId,
      userId,
      event.type,
      event.type === "message.delta"
        ? event.delta
        : event.type === "run.completed"
          ? event.text
          : "",
    ],
  );
  if (!result.rowCount) throw new Error("RUN_PERSISTENCE_FAILED");
  const seq = result.rows[0].seq;
  await client.query(
    "INSERT INTO run_events(user_id,run_id,seq,event) VALUES($1,$2,$3,$4::jsonb)",
    [userId, runId, seq, JSON.stringify(event)],
  );
  return seq;
}

/** 读取一致快照和同一时刻的游标，后续订阅只需补齐更大的序号。 */
export async function getRunSnapshot(userId: string, runId: string) {
  return withUser(
    userId,
    async (client) => {
      const result = await client.query(
        `SELECT id,thread_id AS "threadId",status,draft_text AS text,
      event_seq AS cursor,error_code AS error FROM runs WHERE id=$1`,
        [runId],
      );
      if (!result.rowCount) notFound();
      const run = result.rows[0];
      const history = await loadRunHistory(client, run.threadId);
      const detail = history.find((entry) => entry.id === runId);
      return {
        ...run,
        error: run.error ? publicRunError(run.error) : undefined,
        subtasks: detail?.subtasks ?? [],
        toolCalls: detail?.toolCalls ?? [],
      };
    },
    "REPEATABLE READ",
  );
}

/** 每批重放重新做用户归属校验；读库订阅不依赖请求最初命中的内存监听器。 */
export async function readRunEvents(
  userId: string,
  runId: string,
  after: number,
) {
  return withUser(
    userId,
    async (client) => {
      const run = await client.query<{ status: string; event_seq: number }>(
        "SELECT status,event_seq FROM runs WHERE id=$1",
        [runId],
      );
      if (!run.rowCount) notFound();
      if (after > run.rows[0].event_seq)
        throw new AppError(400, "INVALID_EVENT_CURSOR");
      const rows = await client.query<{ seq: number; event: RunEvent }>(
        "SELECT seq,event FROM run_events WHERE run_id=$1 AND seq>$2 ORDER BY seq LIMIT 200",
        [runId, after],
      );
      return {
        status: run.rows[0].status,
        cursor: run.rows[0].event_seq,
        events: rows.rows.map(
          (row): StoredRunEvent => ({ ...row.event, seq: row.seq }),
        ),
      };
    },
    "REPEATABLE READ",
  );
}
