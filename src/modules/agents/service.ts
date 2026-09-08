import { z } from "zod";
import { config } from "../../config/index.js";
import { query, transaction } from "../../database/index.js";
import { AppError, notFound } from "../../shared/errors.js";
import { refreshToolCatalog } from "../tools/catalog-service.js";

export const agentInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(""),
  systemPrompt: z.string().trim().min(1).max(100_000),
  modelId: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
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
  latestPublishedVersionId: string | null;
  latestVersion: number | null;
  skillIds: string[] | null;
  toolKeys: string[] | null;
};

const listAdminSql = `
  SELECT a.id, a.name, a.description, a.draft_system_prompt AS "systemPrompt",
         a.draft_model_id AS "modelId", a.enabled,
         a.latest_published_version_id AS "latestPublishedVersionId", av.version AS "latestVersion",
         coalesce((SELECT array_agg(s.skill_id ORDER BY s.position) FROM agent_draft_skills s WHERE s.agent_id = a.id), '{}') AS "skillIds",
         coalesce((SELECT array_agg(t.tool_key ORDER BY t.position) FROM agent_draft_tools t WHERE t.agent_id = a.id), '{}') AS "toolKeys"
    FROM agent_definitions a
    LEFT JOIN agent_versions av ON av.id = a.latest_published_version_id`;

function mapAgent(row: AgentRow) {
  return { ...row, skillIds: row.skillIds ?? [], toolKeys: row.toolKeys ?? [] };
}

/** 后台仅列出未删除定义，历史版本仍保留在独立版本表。 */
export async function listAdminAgents() {
  const result = await query<AgentRow>(`${listAdminSql} WHERE a.deleted_at IS NULL ORDER BY a.name`);
  return result.rows.map(mapAgent);
}

// 创建一个 Agent
export async function createAgent(raw: unknown) {
  const input = agentInputSchema.parse(raw);
  ensureModelAllowed(input.modelId);
  return transaction(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO agent_definitions(name, description, draft_system_prompt, draft_model_id, enabled)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [input.name, input.description, input.systemPrompt, input.modelId, input.enabled],
    );
    await replaceBindings(client, inserted.rows[0].id, input.skillIds, input.toolKeys);
    const result = await client.query<AgentRow>(`${listAdminSql} WHERE a.id = $1`, [inserted.rows[0].id]);
    return mapAgent(result.rows[0]);
  });
}

// 更新 Agent 的草稿信息
export async function updateAgent(id: string, raw: unknown) {
  const input = agentInputSchema.parse(raw);
  ensureModelAllowed(input.modelId);
  return transaction(async (client) => {
    const updated = await client.query(
      `UPDATE agent_definitions SET name = $2, description = $3, draft_system_prompt = $4,
              draft_model_id = $5, enabled = $6, updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
      [id, input.name, input.description, input.systemPrompt, input.modelId, input.enabled],
    );
    if (!updated.rowCount) notFound();
    await replaceBindings(client, id, input.skillIds, input.toolKeys);
    const result = await client.query<AgentRow>(`${listAdminSql} WHERE a.id = $1`, [id]);
    return mapAgent(result.rows[0]);
  });
}

// 替换 Agent 的绑定
async function replaceBindings(client: import("pg").PoolClient, agentId: string, skillIds: string[], toolKeys: string[]) {
  // 与 Skill 删除共用行锁；先校验再替换，避免绑定已删除项或并发留下悬空绑定。
  if (skillIds.length) {
    const skills = await client.query(
      "SELECT id FROM skill_definitions WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY id FOR SHARE",
      [skillIds],
    );
    if (skills.rowCount !== new Set(skillIds).size) throw new AppError(409, "SKILL_NOT_AVAILABLE");
  }
  await client.query("DELETE FROM agent_draft_skills WHERE agent_id = $1", [agentId]);
  await client.query("DELETE FROM agent_draft_tools WHERE agent_id = $1", [agentId]);
  for (const [position, skillId] of skillIds.entries()) {
    await client.query("INSERT INTO agent_draft_skills(agent_id, skill_id, position) VALUES ($1, $2, $3)", [agentId, skillId, position]);
  }
  for (const [position, toolKey] of toolKeys.entries()) {
    await client.query("INSERT INTO agent_draft_tools(agent_id, tool_key, position) VALUES ($1, $2, $3)", [agentId, toolKey, position]);
  }
}

function ensureModelAllowed(modelId: string) {
  if (!config().allowedModels.includes(modelId)) throw new AppError(400, "MODEL_NOT_ALLOWED");
}

// 发布 Agent
export async function publishAgent(id: string) {
  await refreshToolCatalog();
  return transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`agent:${id}`]);
    const agentResult = await client.query<{
      id: string; name: string; description: string; system_prompt: string; model_id: string; enabled: boolean;
    }>(
      `SELECT id, name, description, draft_system_prompt AS system_prompt,
              draft_model_id AS model_id, enabled
         FROM agent_definitions WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [id],
    );
    const agent = agentResult.rows[0];
    if (!agent) notFound();
    if (!agent.enabled) throw new AppError(409, "AGENT_DISABLED");
    ensureModelAllowed(agent.model_id);

    const skills = await client.query<{
      id: string; name: string; description: string; content: string; content_hash: string; position: number;
    }>(
      `SELECT v.id, v.name, v.description, v.content, v.content_hash, d.position
         FROM agent_draft_skills d
         JOIN skill_definitions s ON s.id = d.skill_id
         LEFT JOIN skill_versions v ON v.id = s.latest_published_version_id
        WHERE d.agent_id = $1 AND s.enabled
        ORDER BY d.position`,
      [id],
    );
    const boundSkillCount = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM agent_draft_skills WHERE agent_id = $1", [id]);
    if (skills.rowCount !== Number(boundSkillCount.rows[0].count)) throw new AppError(409, "SKILL_NOT_PUBLISHED_OR_DISABLED");

    const tools = await client.query<{
      tool_key: string; display_name: string; description: string; input_schema: unknown; schema_hash: string; position: number;
    }>(
      `SELECT t.tool_key, t.display_name, t.description, t.input_schema, t.schema_hash, d.position
         FROM agent_draft_tools d
         JOIN tool_catalog_projection t ON t.tool_key = d.tool_key
        WHERE d.agent_id = $1 AND t.enabled
        ORDER BY d.position`,
      [id],
    );
    const boundToolCount = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM agent_draft_tools WHERE agent_id = $1", [id]);
    if (tools.rowCount !== Number(boundToolCount.rows[0].count)) throw new AppError(409, "TOOL_UNKNOWN_OR_DISABLED");

    const versionResult = await client.query<{ version: number }>(
      "SELECT coalesce(max(version), 0) + 1 AS version FROM agent_versions WHERE agent_id = $1",
      [id],
    );
    const version = versionResult.rows[0].version;
    const inserted = await client.query<{ id: string; publishedAt: string }>(
      `INSERT INTO agent_versions(agent_id, version, name, description, system_prompt, model_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, published_at AS "publishedAt"`,
      [id, version, agent.name, agent.description, agent.system_prompt, agent.model_id],
    );
    const agentVersionId = inserted.rows[0].id;
    for (const skill of skills.rows) {
      await client.query(
        `INSERT INTO agent_version_skills(
           agent_version_id, skill_version_id, name, description, content, content_hash, position
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [agentVersionId, skill.id, skill.name, skill.description, skill.content, skill.content_hash, skill.position],
      );
    }
    for (const tool of tools.rows) {
      await client.query(
        `INSERT INTO agent_version_tools(
           agent_version_id, tool_key, display_name, description, input_schema, schema_hash, position
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
        [agentVersionId, tool.tool_key, tool.display_name, tool.description, JSON.stringify(tool.input_schema), tool.schema_hash, tool.position],
      );
    }
    await client.query("UPDATE agent_definitions SET latest_published_version_id = $2, updated_at = now() WHERE id = $1", [id, agentVersionId]);
    return { id: agentVersionId, agentId: id, version, publishedAt: inserted.rows[0].publishedAt };
  });
}

// 查询已经发布的 Agent
export async function listPublishedAgents() {
  const result = await query(
    `SELECT a.id, v.id AS "versionId", v.version, v.name, v.description, v.model_id AS "modelId"
       FROM agent_definitions a
       JOIN agent_versions v ON v.id = a.latest_published_version_id
      WHERE a.enabled AND a.deleted_at IS NULL
      ORDER BY v.name`,
  );
  return result.rows;
}

export type AgentRuntimeConfig = {
  agentId: string;
  agentVersionId: string;
  name: string;
  systemPrompt: string;
  modelId: string;
  skills: Array<{ name: string; description: string; content: string; contentHash: string }>;
  tools: Array<{ key: string; description: string; schemaHash: string }>;
};

const runtimeCache = new Map<string, AgentRuntimeConfig>();

export async function loadAgentVersion(agentVersionId: string): Promise<AgentRuntimeConfig> {
  const cached = runtimeCache.get(agentVersionId);
  if (cached) return cached;
  const version = await query<{
    agent_id: string; id: string; name: string; system_prompt: string; model_id: string;
  }>(
    `SELECT agent_id, id, name, system_prompt, model_id FROM agent_versions WHERE id = $1`,
    [agentVersionId],
  );
  if (!version.rowCount) notFound();
  const skills = await query<{ name: string; description: string; content: string; content_hash: string }>(
    `SELECT name, description, content, content_hash FROM agent_version_skills WHERE agent_version_id = $1 ORDER BY position`,
    [agentVersionId],
  );
  const tools = await query<{ tool_key: string; description: string; schema_hash: string }>(
    `SELECT tool_key, description, schema_hash FROM agent_version_tools WHERE agent_version_id = $1 ORDER BY position`,
    [agentVersionId],
  );
  const row = version.rows[0];
  const assembled: AgentRuntimeConfig = {
    agentId: row.agent_id,
    agentVersionId: row.id,
    name: row.name,
    systemPrompt: row.system_prompt,
    modelId: row.model_id,
    skills: skills.rows.map((item) => ({ name: item.name, description: item.description, content: item.content, contentHash: item.content_hash })),
    tools: tools.rows.map((item) => ({ key: item.tool_key, description: item.description, schemaHash: item.schema_hash })),
  };
  runtimeCache.set(agentVersionId, assembled);
  return assembled;
}

/** 每次新运行都复查定义状态，避免版本缓存绕过停用或删除。 */
export async function assertAgentRunnable(agentId: string, agentVersionId: string) {
  const result = await query<{ enabled: boolean }>(
    `SELECT enabled FROM agent_definitions WHERE id = $1 AND deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM agent_versions WHERE id = $2 AND agent_id = $1)`,
    [agentId, agentVersionId],
  );
  if (!result.rows[0]?.enabled) throw new AppError(409, "AGENT_DISABLED");
}

/** 删除配置入口并停用后续运行；历史版本、会话与正在执行的 Run 保留。 */
export async function deleteAgent(id: string) {
  z.string().uuid().parse(id);
  return transaction(async (client) => {
    const result = await client.query<{ id: string }>(
      `UPDATE agent_definitions SET deleted_at = now(), enabled = false, updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [id],
    );
    if (!result.rowCount) notFound();
    await client.query("DELETE FROM agent_draft_skills WHERE agent_id = $1", [id]);
    await client.query("DELETE FROM agent_draft_tools WHERE agent_id = $1", [id]);
    return result.rows[0];
  });
}
