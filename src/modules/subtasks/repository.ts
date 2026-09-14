import type { PoolClient } from "pg";
import { publicRunError } from "../../shared/run-status.js";
import { withUser } from "../../database/index.js";
import type { SubtaskEvent } from "./delegation.js";

/** 先持久化生命周期再发送 SSE；终态记录不能被迟到事件覆盖。 */
export async function recordSubtask(
  userId: string,
  threadId: string,
  runId: string,
  event: SubtaskEvent,
) {
  return withUser(userId, (client) =>
    recordSubtaskWithClient(client, userId, threadId, runId, event),
  );
}

/** 子任务投影与事件必须写入同一个事务，避免恢复快照落后于游标。 */
export async function recordSubtaskWithClient(
  client: PoolClient,
  userId: string,
  threadId: string,
  runId: string,
  event: SubtaskEvent,
) {
  const task = event.subtask;
  if (event.type === "subtask.queued") {
    await client.query(
      `INSERT INTO subtasks(id,user_id,thread_id,run_id,agent_id,agent_name,task,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'queued')`,
      [
        task.id,
        userId,
        threadId,
        runId,
        task.agentId,
        task.agentName,
        task.task,
      ],
    );
  } else {
    await client.query(
      `UPDATE subtasks SET status=$2, result=$3, error_code=$4,
        started_at=CASE WHEN $2='running' THEN now() ELSE started_at END,
        finished_at=CASE WHEN $2 IN ('completed','failed','cancelled') THEN now() ELSE NULL END
        WHERE id=$1 AND run_id=$5 AND status IN ('queued','running')`,
      [task.id, task.status, task.result ?? null, task.error ?? null, runId],
    );
  }
}

/** 返回当前用户的 Run 和子任务安全展示数据，包括没有最终助手消息的失败 Run。 */
export async function loadRunHistory(client: PoolClient, threadId: string) {
  const result = await client.query(
    `SELECT r.id, r.status, r.error_code AS "error", r.created_at AS "createdAt", r.draft_text AS text, r.event_seq AS cursor,
    coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'id',a.id,'name',a.tool_key,'displayName',coalesce(a.display_name,a.tool_key),
      'status',CASE WHEN a.status IN ('requested','running') AND r.status NOT IN ('queued','running') THEN 'interrupted' ELSE a.status END,
      'result',a.display_result)) ORDER BY a.started_at,a.id)
      FROM tool_call_audits a WHERE a.run_id=r.id AND a.subtask_id IS NULL),'[]'::jsonb) AS "toolCalls",
    coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'id',s.id,'agentId',s.agent_id,'agentName',s.agent_name,'task',s.task,
      'status',CASE WHEN s.status IN ('queued','running') AND r.status NOT IN ('queued','running') THEN 'cancelled' ELSE s.status END,
      'result',s.result,'error',CASE WHEN s.status='failed' THEN 'SUBTASK_EXECUTION_FAILED' END,
      'toolCalls',coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id',t.id,'name',t.tool_key,'displayName',coalesce(t.display_name,t.tool_key),
        'status',CASE WHEN t.status IN ('requested','running') AND r.status NOT IN ('queued','running') THEN 'interrupted' ELSE t.status END,
        'result',t.display_result)) ORDER BY t.started_at,t.id)
        FROM tool_call_audits t WHERE t.subtask_id=s.id), '[]'::jsonb)
    )) ORDER BY s.created_at,s.id) FROM subtasks s WHERE s.run_id=r.id),'[]'::jsonb) AS subtasks
    FROM runs r WHERE r.thread_id=$1 ORDER BY r.created_at,r.id`,
    [threadId],
  );
  // 内部错误详情不能经历史接口泄露。
  return result.rows.map((row) => ({
    ...row,
    error: row.error ? publicRunError(row.error) : undefined,
  }));
}
