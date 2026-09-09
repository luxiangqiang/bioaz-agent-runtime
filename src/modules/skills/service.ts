import { z } from "zod";
import { query } from "../../database/index.js";
import { notFound } from "../../shared/errors.js";

export const skillInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(""),
  content: z.string().trim().min(1).max(100_000),
  enabled: z.boolean().default(true),
});

/** 管理列表排除已删除 Skill，返回当前可管理内容。 */
export async function listSkills() {
  const result = await query(
    `SELECT s.id, s.name, s.description, s.content AS "content", s.enabled,
            s.created_at AS "createdAt", s.updated_at AS "updatedAt"
       FROM skill_definitions s
      WHERE s.deleted_at IS NULL
      ORDER BY s.name`,
  );
  return result.rows;
}

/** 创建 Skill 当前内容，启用后立即可用于新 Run。 */
export async function createSkill(raw: unknown) {
  const input = skillInputSchema.parse(raw);
  const result = await query(
    `INSERT INTO skill_definitions(name, description, content, enabled)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, description, content AS content, enabled`,
    [input.name, input.description, input.content, input.enabled],
  );
  return result.rows[0];
}

/** 只允许更新未删除的当前内容，不能通过编辑恢复删除项。 */
export async function updateSkill(id: string, raw: unknown) {
  z.string().uuid().parse(id);
  const input = skillInputSchema.parse(raw);
  const result = await query(
    `UPDATE skill_definitions SET name = $2, description = $3, content = $4, enabled = $5, updated_at = now()
      WHERE id = $1 AND deleted_at IS NULL RETURNING id, name, description, content AS content, enabled`,
    [id, input.name, input.description, input.content, input.enabled],
  );
  if (!result.rowCount) notFound();
  return result.rows[0];
}

/** 软删除保留已有绑定，下一次 Run 必须明确失败。 */
export async function deleteSkill(id: string) {
  z.string().uuid().parse(id);
  const result = await query<{ id: string }>(
    `UPDATE skill_definitions SET deleted_at = now(), enabled = false, updated_at = now()
     WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [id]);
  if (!result.rowCount) notFound();
  return result.rows[0];
}
