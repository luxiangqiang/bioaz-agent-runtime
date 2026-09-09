-- 维护窗口执行：用户授权清空配置与会话数据，Web Tool 主数据不在此数据库中。
-- 显式列出全部目标表，避免 CASCADE 意外扩大清理范围；迁移账本保留。
TRUNCATE tool_call_audits, messages, runs, threads, agent_version_tools,
  agent_version_skills, agent_versions, skill_versions, agent_draft_tools,
  agent_draft_skills, agent_definitions, skill_definitions, tool_catalog_projection;

DROP TRIGGER threads_agent_version_pinned ON threads;
DROP FUNCTION reject_thread_agent_repin();
ALTER TABLE threads DROP COLUMN agent_version_id;
ALTER TABLE runs DROP COLUMN agent_version_id;
ALTER TABLE agent_definitions DROP COLUMN latest_published_version_id;
ALTER TABLE skill_definitions DROP COLUMN latest_published_version_id;
ALTER TABLE agent_draft_tools DROP CONSTRAINT agent_draft_tools_tool_key_fkey;
DROP TABLE agent_version_tools, agent_version_skills;
DROP TABLE agent_versions, skill_versions, tool_catalog_projection;
DROP FUNCTION reject_published_version_mutation();

ALTER TABLE agent_definitions RENAME COLUMN draft_system_prompt TO system_prompt;
ALTER TABLE agent_definitions RENAME COLUMN draft_model_id TO model_id;
ALTER TABLE skill_definitions RENAME COLUMN draft_content TO content;
ALTER TABLE agent_draft_skills RENAME TO agent_skills;
ALTER TABLE agent_draft_tools RENAME TO agent_tools;

-- 会话固定 Agent 身份，普通数据库更新也不能改绑；不再锁定配置版本。
CREATE FUNCTION reject_thread_agent_repin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.maintenance', true) IS DISTINCT FROM 'on'
     AND NEW.agent_id IS DISTINCT FROM OLD.agent_id THEN
    RAISE EXCEPTION 'Thread Agent identity is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER threads_agent_pinned BEFORE UPDATE OF agent_id ON threads
FOR EACH ROW EXECUTE FUNCTION reject_thread_agent_repin();
