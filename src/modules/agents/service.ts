import { z } from "zod";
import type { PoolClient } from "pg";
import { config } from "../../config/index.js";
import { query, transaction } from "../../database/index.js";
import { AppError, notFound } from "../../shared/errors.js";

export const agentInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(""),
  systemPrompt: z.string().trim().min(1).max(100_000),
  modelId: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
  allowDirectChat: z.boolean().default(true),
  subagentIds: z
    .array(z.string().uuid())
    .max(50)
    .default([])
    .refine((ids) => new Set(ids).size === ids.length, "Duplicate subagent"),
  skillIds: z.array(z.string().uuid()).max(20).default([]),
  toolKeys: z.array(z.string().min(1).max(100)).max(50).default([]),
});

type AgentRow = {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  modelId: string;
  enabled: boolean;
  allowDirectChat: boolean;
  subagentIds: string[] | null;
  skillIds: string[] | null;
  toolKeys: string[] | null;
};

const listAdminSql = `
  SELECT a.id, a.name, a.description, a.system_prompt AS "systemPrompt",
         a.model_id AS "modelId", a.enabled, a.allow_direct_chat AS "allowDirectChat",
         coalesce((SELECT array_agg(b.subagent_id ORDER BY b.position) FROM agent_subagents b WHERE b.agent_id = a.id), '{}') AS "subagentIds",
         coalesce((SELECT array_agg(s.skill_id ORDER BY s.position) FROM agent_skills s WHERE s.agent_id = a.id), '{}') AS "skillIds",
         coalesce((SELECT array_agg(t.tool_key ORDER BY t.position) FROM agent_tools t WHERE t.agent_id = a.id), '{}') AS "toolKeys"
    FROM agent_definitions a`;

/** 统一空关系数组，避免管理端丢失已有绑定。 */
function mapAgent(row: AgentRow) {
  return {
    ...row,
    subagentIds: row.subagentIds ?? [],
    skillIds: row.skillIds ?? [],
    toolKeys: row.toolKeys ?? [],
  };
}

/** 后台仅列出未删除定义，返回当前配置与全部绑定。 */
export async function listAdminAgents() {
  const result = await query<AgentRow>(
    `${listAdminSql} WHERE a.deleted_at IS NULL ORDER BY a.name`,
  );
  return result.rows.map(mapAgent);
}

// 创建一个 Agent
export async function createAgent(raw: unknown) {
  const input = agentInputSchema.parse(raw);
  return transaction(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO agent_definitions(name, description, system_prompt, model_id, enabled, allow_direct_chat)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        input.name,
        input.description,
        input.systemPrompt,
        input.modelId,
        input.enabled,
        input.allowDirectChat,
      ],
    );
    await replaceBindings(
      client,
      inserted.rows[0].id,
      input.skillIds,
      input.toolKeys,
      input.subagentIds,
    );
    const result = await client.query<AgentRow>(
      `${listAdminSql} WHERE a.id = $1`,
      [inserted.rows[0].id],
    );
    return mapAgent(result.rows[0]);
  });
}

// 更新 Agent 当前配置；字段与关系在同一事务中提交
export async function updateAgent(id: string, raw: unknown) {
  z.string().uuid().parse(id);
  const input = agentInputSchema.parse(raw);
  return transaction(async (client) => {
    const updated = await client.query(
      `UPDATE agent_definitions SET name = $2, description = $3, system_prompt = $4,
              model_id = $5, enabled = $6, allow_direct_chat = $7, updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
      [
        id,
        input.name,
        input.description,
        input.systemPrompt,
        input.modelId,
        input.enabled,
        input.allowDirectChat,
      ],
    );
    if (!updated.rowCount) notFound();
    await replaceBindings(
      client,
      id,
      input.skillIds,
      input.toolKeys,
      input.subagentIds,
    );
    const result = await client.query<AgentRow>(
      `${listAdminSql} WHERE a.id = $1`,
      [id],
    );
    return mapAgent(result.rows[0]);
  });
}

// 替换实时绑定，仅依赖主键和本地外键；不检查 Tool 或 Skill 的业务可用性。
async function replaceBindings(
  client: import("pg").PoolClient,
  agentId: string,
  skillIds: string[],
  toolKeys: string[],
  subagentIds: string[],
) {
  if (subagentIds.includes(agentId))
    throw new AppError(400, "AGENT_SELF_DELEGATION");
  await client.query("DELETE FROM agent_subagents WHERE agent_id = $1", [
    agentId,
  ]);
  for (const [position, id] of subagentIds.entries()) {
    await client.query(
      "INSERT INTO agent_subagents(agent_id, subagent_id, position) VALUES ($1, $2, $3)",
      [agentId, id, position],
    );
  }
  await client.query("DELETE FROM agent_skills WHERE agent_id = $1", [agentId]);
  await client.query("DELETE FROM agent_tools WHERE agent_id = $1", [agentId]);
  for (const [position, skillId] of skillIds.entries()) {
    await client.query(
      "INSERT INTO agent_skills(agent_id, skill_id, position) VALUES ($1, $2, $3)",
      [agentId, skillId, position],
    );
  }
  for (const [position, toolKey] of toolKeys.entries()) {
    await client.query(
      "INSERT INTO agent_tools(agent_id, tool_key, position) VALUES ($1, $2, $3)",
      [agentId, toolKey, position],
    );
  }
}

/** 返回启用且未删除的当前定义，保存后即可创建会话。 */
export async function listAvailableAgents() {
  return (
    await query(`SELECT id, name, description, model_id AS "modelId"
    FROM agent_definitions WHERE enabled AND allow_direct_chat AND deleted_at IS NULL ORDER BY name`)
  ).rows;
}

export type AgentRuntimeConfig = {
  agentId: string;
  name: string;
  description?: string;
  subagents?: AgentRuntimeConfig[];
  systemPrompt: string;
  modelId: string;
  skills: Array<{
    id: string;
    name: string;
    description: string;
    content: string;
  }>;
  toolKeys: string[];
};

type ConfigurationRow = Omit<AgentRuntimeConfig, "skills" | "subagents"> & {
  enabled: boolean;
  allowDirectChat: boolean;
  deletedAt: string | null;
  position: number;
  skills: Array<
    AgentRuntimeConfig["skills"][number] & {
      enabled: boolean;
      deletedAt: string | null;
    }
  >;
};

/**
 * 单条 SQL 固定主 Agent 和直接子 Agent 的配置快照；不展开子 Agent 的下级关联
 * @param agentId
 * @param client
 * @returns {
 *   agentId,
 *   name,
 *   systemPrompt,
 *   modelId,
 *   skills: [],
 *   toolKeys: [],
 *   subagents: [
 *     {
 *       agentId,
 *       name,
 *       systemPrompt,
 *       modelId,
 *       skills: [],
 *       toolKeys: []
 *     }
 *   ]
 * }
 */
export async function loadAgentConfiguration(
  agentId: string,
  client?: PoolClient,
): Promise<AgentRuntimeConfig> {
  const sql = `
    WITH selected AS (
      SELECT $1::uuid AS id, -1 AS position
      UNION ALL SELECT subagent_id, position FROM agent_subagents WHERE agent_id = $1
    )
    SELECT a.id AS "agentId", a.name, a.description, a.system_prompt AS "systemPrompt", a.model_id AS "modelId",
      a.enabled, a.allow_direct_chat AS "allowDirectChat", a.deleted_at AS "deletedAt", selected.position,
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', b.skill_id, 'name', s.name, 'description', s.description, 'content', s.content,
        'enabled', s.enabled, 'deletedAt', s.deleted_at) ORDER BY b.position)
        FROM agent_skills b LEFT JOIN skill_definitions s ON s.id = b.skill_id
        WHERE b.agent_id = a.id), '[]'::jsonb) AS skills,
      coalesce((SELECT jsonb_agg(t.tool_key ORDER BY t.position)
        FROM agent_tools t WHERE t.agent_id = a.id), '[]'::jsonb) AS "toolKeys"
    FROM selected LEFT JOIN agent_definitions a ON a.id = selected.id ORDER BY selected.position`;
  const result = client
    ? await client.query<ConfigurationRow>(sql, [agentId])
    : await query<ConfigurationRow>(sql, [agentId]);
  const [root, ...children] = result.rows;
  if (!root?.enabled || root.deletedAt)
    throw new AppError(409, "AGENT_DISABLED");
  if (root.allowDirectChat === false)
    throw new AppError(409, "AGENT_DIRECT_CHAT_DISABLED");
  /** 校验所有直接能力，即使模型本次可能用不到也不能悄悄忽略失效关联。 */
  function resolve(row: ConfigurationRow, child = false): AgentRuntimeConfig {
    if (!row.enabled || row.deletedAt)
      throw new AppError(409, "AGENT_SUBAGENT_BINDING_INVALID");
    if (row.skills.some((skill) => !skill.enabled || skill.deletedAt)) {
      throw new AppError(
        409,
        child
          ? "AGENT_SUBAGENT_BINDING_INVALID"
          : "AGENT_SKILL_BINDING_INVALID",
      );
    }
    if (!config().allowedModels.includes(row.modelId))
      throw new AppError(
        409,
        child ? "AGENT_SUBAGENT_BINDING_INVALID" : "MODEL_NOT_ALLOWED",
      );
    return {
      agentId: row.agentId,
      name: row.name,
      description: row.description,
      systemPrompt: row.systemPrompt,
      modelId: row.modelId,
      skills: row.skills.map(({ id, name, description, content }) => ({
        id,
        name,
        description,
        content,
      })),
      toolKeys: row.toolKeys,
    };
  }
  return {
    ...resolve(root),
    subagents: children.map((row) => resolve(row, true)),
  };
}

/** 软删除 Agent 并停用后续运行，保留会话和关系供查看；已开始的 Run 使用内存配置。 */
export async function deleteAgent(id: string) {
  z.string().uuid().parse(id);
  const result = await query<{ id: string }>(
    `UPDATE agent_definitions SET deleted_at = now(), enabled = false, updated_at = now()
     WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
    [id],
  );
  if (!result.rowCount) notFound();
  return result.rows[0];
}
