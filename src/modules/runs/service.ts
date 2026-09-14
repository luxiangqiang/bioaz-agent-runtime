import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { config } from "../../config/index.js";
import { withUser, transaction, runtimePool } from "../../database/index.js";
import { runRequestSchema } from "../../shared/contracts.js";
import { AppError } from "../../shared/errors.js";
import { loadAgentConfiguration } from "../agents/service.js";
import { appendEvent, getRunSnapshot } from "./events.js";
import { executePreparedRun, settleRun, type PreparedRun } from "./executor.js";
import { RunScheduler } from "./scheduler.js";

export type { RunEvent } from "./events.js";
let scheduler: RunScheduler | undefined;
let lease: Client | undefined;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let healthy = false;
let onFatal: (error: unknown) => void = () => undefined;
runtimePool.on("error", failRuntime);

/** 持久化或租约失效后停止所有新工作；进程入口负责有界退出。 */
function failRuntime(error: unknown) {
  if (!healthy) return;
  healthy = false;
  scheduler?.halt("RUN_PERSISTENCE_FAILED");
  onFatal(error);
}

/** 启动前取得数据库级单实例锁，并清理上次进程遗留的全部活动任务。 */
export async function startBackgroundRuntime(fatal: (error: unknown) => void) {
  if (lease) throw new Error("RUNTIME_ALREADY_INITIALIZED");
  onFatal = fatal;
  const settings = config();
  const client = new Client({
    connectionString: settings.DATABASE_URL,
    connectionTimeoutMillis: 5000,
    query_timeout: 5000,
  });
  client.on("error", failRuntime);
  await client.connect();
  try {
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(1112097114, 1) AS locked",
    );
    if (!lock.rows[0].locked)
      throw new Error("RUNTIME_INSTANCE_ALREADY_RUNNING");
    lease = client;
    await interruptPreviousRuns();
    scheduler = new RunScheduler(
      {
        running: settings.RUN_MAX_CONCURRENCY,
        perUserRunning: settings.USER_RUN_MAX_CONCURRENCY,
        queued: settings.RUN_MAX_QUEUED,
        perUserQueued: settings.USER_RUN_MAX_QUEUED,
        queueTimeout: settings.RUN_QUEUE_TIMEOUT_MS,
      },
      failRuntime,
    );
    await client.query("SELECT 1");
    healthy = true;
    let checking = false;
    heartbeat = setInterval(() => {
      if (checking) return;
      checking = true;
      void client
        .query("SELECT 1")
        .catch(failRuntime)
        .finally(() => {
          checking = false;
        });
    }, 2000);
    heartbeat.unref();
  } catch (error) {
    lease = undefined;
    await client.end();
    throw error;
  }
}

/** 仅启动维护可跨用户收敛状态；事务内的维护开关不会泄漏到连接池。 */
async function interruptPreviousRuns() {
  await transaction(async (client) => {
    await client.query("SELECT set_config('app.maintenance','on',true)");
    const active = await client.query<{ id: string; user_id: string }>(
      "SELECT id,user_id FROM runs WHERE status IN ('queued','running') FOR UPDATE",
    );
    for (const run of active.rows) {
      await client.query(
        "UPDATE subtasks SET status='cancelled',error_code='RUNTIME_INTERRUPTED',finished_at=now() WHERE run_id=$1 AND status IN ('queued','running')",
        [run.id],
      );
      await client.query(
        "UPDATE tool_call_audits SET status='cancelled',error_code='RUNTIME_INTERRUPTED',finished_at=now() WHERE run_id=$1 AND status IN ('requested','running')",
        [run.id],
      );
      await client.query(
        "UPDATE runs SET status='failed',error_code='RUNTIME_INTERRUPTED',finished_at=now() WHERE id=$1",
        [run.id],
      );
      await appendEvent(client, run.user_id, run.id, {
        type: "run.failed",
        runId: run.id,
        error: "RUNTIME_INTERRUPTED",
      });
    }
  });
}

/** 就绪状态包含单实例租约和调度器健康，不再只表示数据库可连接。 */
export function backgroundReady() {
  return healthy && !!scheduler?.stats().accepting;
}

/** 先停止接收和执行，全部收尾后才释放单实例锁，避免两个进程重叠执行。 */
export async function stopBackgroundRuntime() {
  healthy = false;
  scheduler?.halt();
  await scheduler?.drain();
  clearInterval(heartbeat);
  const client = lease;
  lease = undefined;
  await client?.end();
}

/** 接收任务与浏览器信号无关；只有提交事务成功后才进入后台调度。 */
export async function submitRun(
  userId: string,
  threadId: string,
  raw: unknown,
) {
  const parsed = runRequestSchema.parse(raw);
  if (!backgroundReady() || !scheduler)
    throw new AppError(503, "RUNTIME_UNAVAILABLE");
  const owner = scheduler;
  return owner.exclusive(async () => {
    let prepared: PreparedRun | undefined;
    try {
      const accepted = await withUser(userId, async (client) => {
        const existing = await client.query(
          `SELECT r.id,r.status,m.content->>'text' AS message FROM runs r
          JOIN messages m ON m.run_id=r.id AND m.role='user'
          WHERE r.thread_id=$1 AND r.client_message_id=$2`,
          [threadId, parsed.client_message_id],
        );
        if (existing.rowCount) {
          if (existing.rows[0].message !== parsed.message)
            throw new AppError(409, "RUN_IDEMPOTENCY_CONFLICT");
          return {
            id: existing.rows[0].id as string,
            status: existing.rows[0].status as string,
          };
        }
        // 与删除会话共用行锁，防止容量检查后会话被删除而产生悬空任务。
        const thread = await client.query<{ agent_id: string }>(
          "SELECT agent_id FROM threads WHERE id=$1 FOR UPDATE",
          [threadId],
        );
        if (!thread.rowCount) throw new AppError(404, "NOT_FOUND");
        const active = await client.query(
          "SELECT id FROM runs WHERE thread_id=$1 AND status IN ('queued','running')",
          [threadId],
        );
        if (active.rowCount) throw new AppError(409, "RUN_ALREADY_EXISTS");
        owner.assertCapacity(userId);
        prepared = { userId, threadId, runId: randomUUID() };
        try {
          prepared.agent = await loadAgentConfiguration(
            thread.rows[0].agent_id,
            client,
          );
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          prepared.configurationError = error;
        }
        await client.query(
          "INSERT INTO runs(id,user_id,thread_id,client_message_id,status) VALUES($1,$2,$3,$4,'queued')",
          [prepared.runId, userId, threadId, parsed.client_message_id],
        );
        await client.query(
          `INSERT INTO messages(user_id,thread_id,run_id,role,content)
          VALUES($1,$2,$3,'user',jsonb_build_object('text',$4::text))`,
          [userId, threadId, prepared.runId, parsed.message],
        );
        await client.query(
          "UPDATE threads SET title=CASE WHEN title='New conversation' THEN left($2,80) ELSE title END,updated_at=now() WHERE id=$1",
          [threadId, parsed.message],
        );
        await appendEvent(client, userId, prepared.runId, {
          type: "run.queued",
          runId: prepared.runId,
        });
        return { id: prepared.runId, status: "queued" };
      });
      if (prepared) {
        const run = prepared;
        owner.enqueue({
          id: run.runId,
          userId,
          execute: (signal) => executePreparedRun(run, signal, failRuntime),
          settle: (reason) => settleRun(userId, run.runId, reason),
        });
      }
      return accepted;
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (
        typeof error === "object" &&
        error &&
        "code" in error &&
        error.code === "23505"
      )
        throw new AppError(409, "RUN_ALREADY_EXISTS");
      failRuntime(error);
      throw error;
    }
  });
}

/** 排队和运行任务均可取消，重复请求返回当前持久化终态；归属始终由 RLS 校验。 */
export async function cancelRun(userId: string, runId: string) {
  const run = await getRunSnapshot(userId, runId);
  if (!["queued", "running"].includes(run.status))
    return { id: runId, status: run.status };
  if (scheduler?.cancel(userId, runId))
    return { id: runId, status: "cancelling" };
  throw new AppError(503, "RUNTIME_UNAVAILABLE");
}
