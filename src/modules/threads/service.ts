import { z } from "zod";
import { withUser } from "../../database/index.js";
import { AppError, notFound } from "../../shared/errors.js";

const createThreadSchema = z.object({ agentId: z.string().uuid() });

// 创建新会话时锁定可用 Agent，固定 Agent 身份，避免与删除事务交错。
export async function createThread(userId: string, raw: unknown) {
  const { agentId } = createThreadSchema.parse(raw);
  return withUser(userId, async (client) => {
    const agent = await client.query<{ id: string }>(
      `SELECT id
         FROM agent_definitions WHERE id = $1 AND deleted_at IS NULL AND enabled FOR SHARE`,
      [agentId],
    );
    if (!agent.rowCount) throw new AppError(409, "AGENT_NOT_AVAILABLE");
    const result = await client.query(
      `INSERT INTO threads(user_id, agent_id)
       VALUES ($1, $2)
       RETURNING id, agent_id AS "agentId", title,
                 created_at AS "createdAt", updated_at AS "updatedAt"`,
      [userId, agentId],
    );
    return result.rows[0];
  });
}

// 会话列表
export async function listThreads(userId: string) {
  return withUser(userId, async (client) => {
    const result = await client.query(
      `SELECT t.id, t.agent_id AS "agentId", t.title,
              t.created_at AS "createdAt", t.updated_at AS "updatedAt",
              a.name AS "agentName"
         FROM threads t JOIN agent_definitions a ON a.id = t.agent_id
        ORDER BY t.updated_at DESC`,
    );
    return result.rows;
  });
}

// 获取当前会话详细内容
export async function getThread(userId: string, threadId: string) {
  return withUser(userId, async (client) => {
    const threadResult = await client.query(
      `SELECT t.id, t.agent_id AS "agentId", t.title,
              t.created_at AS "createdAt", t.updated_at AS "updatedAt",
              a.name AS "agentName"
         FROM threads t JOIN agent_definitions a ON a.id = t.agent_id
        WHERE t.id = $1`,
      [threadId],
    );
    if (!threadResult.rowCount) notFound();
    const messages = await client.query(
      `SELECT id, run_id AS "runId", role, content, created_at AS "createdAt"
         FROM messages WHERE thread_id = $1 ORDER BY created_at, id`,
      [threadId],
    );
    return { ...threadResult.rows[0], messages: messages.rows };
  });
}

// 删除当前会话
export async function deleteThread(userId: string, threadId: string) {
  return withUser(userId, async (client) => {
    const result = await client.query("DELETE FROM threads WHERE id = $1 RETURNING id", [threadId]);
    if (!result.rowCount) notFound();
    return result.rows[0];
  });
}

/** 读取当前用户的固定 Agent 身份与最近消息，历史读取不受 Agent 停用影响。 */
export async function loadThreadForRun(userId: string, threadId: string) {
  return withUser(userId, async (client) => {
    const thread = await client.query<{
      id: string; agent_id: string;
    }>(
      `SELECT id, agent_id FROM threads WHERE id = $1`,
      [threadId],
    );
    const row = thread.rows[0];
    if (!row) notFound();
    const messages = await client.query<{ role: "user" | "assistant" | "tool"; content: { text?: string } }>(
      `SELECT role, content FROM messages WHERE thread_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50`,
      [threadId],
    );
    return { ...row, messages: messages.rows.reverse() };
  });
}
