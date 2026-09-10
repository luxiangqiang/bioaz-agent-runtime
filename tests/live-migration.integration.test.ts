import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

const url = process.env.RUNTIME_MIGRATION_TEST_URL;
const suite = url ? describe : describe.skip;

suite("实时配置破坏性迁移", () => {
  it("从完整旧关系升级，清空授权数据并删除版本对象，保留新约束", async () => {
    // 只允许显式命名的临时数据库，避免破坏性测试指向业务库。
    if (new URL(url!).pathname !== "/runtime_migration_test") throw new Error("Dedicated migration test database required");
    const pool = new Pool({ connectionString: url });
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
      for (const name of (await readdir("db/migrations")).filter((name) => name.endsWith(".sql") && name < "0007").sort()) {
        await client.query(await readFile(`db/migrations/${name}`, "utf8"));
      }
      await client.query("BEGIN; SELECT set_config('app.maintenance', 'on', true)");
      const agent = (await client.query("INSERT INTO agent_definitions(name,draft_system_prompt,draft_model_id) VALUES ('old','draft','test-model') RETURNING id")).rows[0].id;
      const skill = (await client.query("INSERT INTO skill_definitions(name,draft_content) VALUES ('old','draft') RETURNING id")).rows[0].id;
      const sv = (await client.query("INSERT INTO skill_versions(skill_id,version,name,description,content,content_hash) VALUES ($1,1,'old','','published','hash') RETURNING id", [skill])).rows[0].id;
      const av = (await client.query("INSERT INTO agent_versions(agent_id,version,name,description,system_prompt,model_id) VALUES ($1,1,'old','','published','test-model') RETURNING id", [agent])).rows[0].id;
      await client.query("UPDATE agent_definitions SET latest_published_version_id=$2 WHERE id=$1", [agent,av]);
      await client.query("UPDATE skill_definitions SET latest_published_version_id=$2 WHERE id=$1", [skill,sv]);
      await client.query("INSERT INTO tool_catalog_projection VALUES ('time','Time','','{}','hash',true,'revision',now())");
      await client.query("INSERT INTO agent_draft_tools VALUES ($1,'time',0)", [agent]);
      await client.query("INSERT INTO agent_draft_skills VALUES ($1,$2,0)", [agent,skill]);
      await client.query("INSERT INTO agent_version_skills VALUES ($1,$2,'old','','published','hash',0)", [av,sv]);
      await client.query("INSERT INTO agent_version_tools VALUES ($1,'time','Time','','{}','hash',0)", [av]);
      const user = "86d27f36-af77-4a52-9857-0142404c87ee";
      const thread = (await client.query("INSERT INTO threads(user_id,agent_id,agent_version_id) VALUES ($1,$2,$3) RETURNING id",[user,agent,av])).rows[0].id;
      const run = (await client.query("INSERT INTO runs(user_id,thread_id,agent_version_id,client_message_id,status) VALUES ($1,$2,$3,gen_random_uuid(),'completed') RETURNING id",[user,thread,av])).rows[0].id;
      await client.query("INSERT INTO messages(user_id,thread_id,run_id,role,content) VALUES ($1,$2,$3,'user','{}')",[user,thread,run]);
      await client.query("INSERT INTO tool_call_audits(user_id,thread_id,run_id,tool_key,status) VALUES ($1,$2,$3,'time','completed')",[user,thread,run]);
      await client.query("COMMIT; BEGIN");
      await client.query(await readFile("db/migrations/0007_live_agent_configuration.sql", "utf8"));
      await client.query(await readFile("db/migrations/0008_streamed_tool_display.sql", "utf8"));
      await client.query("COMMIT; BEGIN; SELECT set_config('app.maintenance', 'on', true)");
      for (const table of ["agent_definitions","skill_definitions","agent_skills","agent_tools","threads","messages","runs","tool_call_audits"]) {
        expect(Number((await client.query(`SELECT count(*) FROM ${table}`)).rows[0].count)).toBe(0);
      }
      for (const table of ["agent_versions","skill_versions","agent_version_skills","agent_version_tools","tool_catalog_projection","agent_draft_skills","agent_draft_tools"]) {
        expect((await client.query("SELECT to_regclass($1) AS name", [table])).rows[0].name).toBeNull();
      }
      const columns = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND (column_name LIKE 'draft_%' OR column_name IN ('agent_version_id','latest_published_version_id'))");
      expect(columns.rows).toEqual([]);
      const trigger = await client.query("SELECT 1 FROM pg_trigger WHERE tgname = 'threads_agent_pinned'");
      expect(trigger.rowCount).toBe(1);
      const toolAuditColumns = await client.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='tool_call_audits' AND column_name IN ('display_name','display_result') ORDER BY column_name",
      );
      expect(toolAuditColumns.rows).toEqual([
        { column_name: "display_name" },
        { column_name: "display_result" },
      ]);
      const toolAuditStatus = await client.query(
        "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname='tool_call_audits_status_check'",
      );
      expect(toolAuditStatus.rows[0].definition).toContain("requested");
      expect((await client.query("SELECT to_regprocedure('reject_published_version_mutation()') AS name")).rows[0].name).toBeNull();
      await client.query("ROLLBACK");
    } finally { await client.query("ROLLBACK"); client.release(); await pool.end(); }
  });
});
