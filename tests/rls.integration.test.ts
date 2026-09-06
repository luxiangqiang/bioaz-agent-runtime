import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.RUNTIME_DATABASE_TEST_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("runtime RLS isolation", () => {
  const database = new pg.Pool({ connectionString: databaseUrl });
  const userA = randomUUID();
  const userB = randomUUID();
  let agentId: string;
  let versionId: string;
  let threadA: string;
  let threadB: string;

  beforeAll(async () => {
    const agent = await database.query<{ id: string }>(
      `INSERT INTO agent_definitions(name, description, draft_system_prompt, draft_model_id)
       VALUES ($1, '', 'test', 'test-model') RETURNING id`, [`rls-test-${randomUUID()}`],
    );
    agentId = agent.rows[0].id;
    const version = await database.query<{ id: string }>(
      `INSERT INTO agent_versions(agent_id, version, name, description, system_prompt, model_id)
       VALUES ($1, 1, 'RLS test', '', 'test', 'test-model') RETURNING id`, [agentId],
    );
    versionId = version.rows[0].id;
    await database.query("UPDATE agent_definitions SET latest_published_version_id = $2 WHERE id = $1", [agentId, versionId]);
    threadA = (await asUser(userA, (client) => client.query<{ id: string }>(
      "INSERT INTO threads(user_id, agent_id, agent_version_id) VALUES ($1,$2,$3) RETURNING id",
      [userA, agentId, versionId],
    ), true)).rows[0].id;
    threadB = (await asUser(userB, (client) => client.query<{ id: string }>(
      "INSERT INTO threads(user_id, agent_id, agent_version_id) VALUES ($1,$2,$3) RETURNING id",
      [userB, agentId, versionId],
    ), true)).rows[0].id;
  });

  afterAll(async () => {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.maintenance', 'on', true)");
      if (agentId) await client.query("DELETE FROM threads WHERE agent_id = $1", [agentId]);
      if (agentId) await client.query("UPDATE agent_definitions SET latest_published_version_id = NULL WHERE id = $1", [agentId]);
      if (versionId) await client.query("DELETE FROM agent_versions WHERE id = $1", [versionId]);
      if (agentId) await client.query("DELETE FROM agent_definitions WHERE id = $1", [agentId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
      await database.end();
    }
  });

  async function asUser<T>(userId: string, fn: (client: pg.PoolClient) => Promise<T>, commit = false) {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
      const result = await fn(client);
      await client.query(commit ? "COMMIT" : "ROLLBACK");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  it("shows only the current user's rows and hides guessed IDs", async () => {
    const visible = await asUser(userA, (client) => client.query<{ id: string }>("SELECT id FROM threads ORDER BY id"));
    expect(visible.rows.map((row) => row.id)).toEqual([threadA]);
    const guessed = await asUser(userA, (client) => client.query("SELECT id FROM threads WHERE id = $1", [threadB]));
    expect(guessed.rowCount).toBe(0);
  });

  it("blocks a write carrying another user_id", async () => {
    await expect(asUser(userA, (client) => client.query(
      "INSERT INTO messages(user_id, thread_id, role, content) VALUES ($1,$2,'user','{\"text\":\"attack\"}')",
      [userB, threadB],
    ))).rejects.toMatchObject({ code: "42501" });
  });

  it("blocks normal application mutation of published AgentVersion rows", async () => {
    await expect(database.query("UPDATE agent_versions SET name = 'tampered' WHERE id = $1", [versionId]))
      .rejects.toMatchObject({ code: "55000" });
  });

  it("prevents application code from repinning an existing Thread", async () => {
    await expect(asUser(userA, (client) => client.query(
      "UPDATE threads SET agent_version_id = $2 WHERE id = $1",
      [threadA, randomUUID()],
    ))).rejects.toMatchObject({ code: "55000" });
  });

  it("lets a user permanently delete only their own Thread", async () => {
    const disposable = await asUser(userA, (client) => client.query<{ id: string }>(
      "INSERT INTO threads(user_id, agent_id, agent_version_id) VALUES ($1,$2,$3) RETURNING id",
      [userA, agentId, versionId],
    ), true);
    const guessed = await asUser(userA, (client) => client.query("DELETE FROM threads WHERE id = $1", [threadB]), true);
    expect(guessed.rowCount).toBe(0);
    const deleted = await asUser(userA, (client) => client.query("DELETE FROM threads WHERE id = $1", [disposable.rows[0].id]), true);
    expect(deleted.rowCount).toBe(1);
  });

  it("does not expose recycle-bin columns or cleanup function", async () => {
    const columns = await database.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'threads'
          AND column_name IN ('deleted_at', 'purge_after')`,
    );
    expect(columns.rows).toEqual([]);
    const cleanup = await database.query<{ cleanup: string | null }>(
      "SELECT to_regprocedure('purge_expired_threads()')::text AS cleanup",
    );
    expect(cleanup.rows[0].cleanup).toBeNull();
  });
});
