import { createHash } from "node:crypto";
import { z } from "zod";
import { query, transaction } from "../../database/index.js";
import { AppError, notFound } from "../../shared/errors.js";

export const skillInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(""),
  content: z.string().trim().min(1).max(100_000),
  enabled: z.boolean().default(true),
});

export async function listSkills() {
  const result = await query(
    `SELECT s.id, s.name, s.description, s.draft_content AS "content", s.enabled,
            s.latest_published_version_id AS "latestPublishedVersionId", s.created_at AS "createdAt", s.updated_at AS "updatedAt",
            v.version AS "latestVersion"
       FROM skill_definitions s
       LEFT JOIN skill_versions v ON v.id = s.latest_published_version_id
      ORDER BY s.name`,
  );
  return result.rows;
}

export async function createSkill(raw: unknown) {
  const input = skillInputSchema.parse(raw);
  const result = await query(
    `INSERT INTO skill_definitions(name, description, draft_content, enabled)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, description, draft_content AS content, enabled`,
    [input.name, input.description, input.content, input.enabled],
  );
  return result.rows[0];
}

export async function updateSkill(id: string, raw: unknown) {
  const input = skillInputSchema.parse(raw);
  const result = await query(
    `UPDATE skill_definitions SET name = $2, description = $3, draft_content = $4, enabled = $5, updated_at = now()
      WHERE id = $1 RETURNING id, name, description, draft_content AS content, enabled`,
    [id, input.name, input.description, input.content, input.enabled],
  );
  if (!result.rowCount) notFound();
  return result.rows[0];
}

export async function publishSkill(id: string) {
  return transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`skill:${id}`]);
    const skillResult = await client.query<{
      id: string; name: string; description: string; content: string; enabled: boolean;
    }>(
      `SELECT id, name, description, draft_content AS content, enabled
         FROM skill_definitions WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const skill = skillResult.rows[0];
    if (!skill) notFound();
    if (!skill.enabled) throw new AppError(409, "SKILL_DISABLED");
    const versionResult = await client.query<{ version: number }>(
      "SELECT coalesce(max(version), 0) + 1 AS version FROM skill_versions WHERE skill_id = $1",
      [id],
    );
    const version = versionResult.rows[0].version;
    const contentHash = createHash("sha256").update(skill.content).digest("hex");
    const inserted = await client.query(
      `INSERT INTO skill_versions(skill_id, version, name, description, content, content_hash)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, version, name, description, content, content_hash AS "contentHash", published_at AS "publishedAt"`,
      [id, version, skill.name, skill.description, skill.content, contentHash],
    );
    await client.query("UPDATE skill_definitions SET latest_published_version_id = $2, updated_at = now() WHERE id = $1", [id, inserted.rows[0].id]);
    return inserted.rows[0];
  });
}
