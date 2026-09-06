CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE agent_definitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  draft_system_prompt text NOT NULL DEFAULT '',
  draft_model_id text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  latest_published_version_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE skill_definitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  draft_content text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT true,
  latest_published_version_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE skill_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id uuid NOT NULL REFERENCES skill_definitions(id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version > 0),
  name text NOT NULL,
  description text NOT NULL,
  content text NOT NULL,
  content_hash text NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (skill_id, version),
  UNIQUE (skill_id, id)
);

ALTER TABLE skill_definitions
  ADD CONSTRAINT skill_latest_version_fk
  FOREIGN KEY (id, latest_published_version_id) REFERENCES skill_versions(skill_id, id);

CREATE TABLE tool_catalog_projection (
  tool_key text PRIMARY KEY,
  display_name text NOT NULL,
  description text NOT NULL,
  input_schema jsonb NOT NULL,
  schema_hash text NOT NULL,
  enabled boolean NOT NULL,
  catalog_revision text NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agent_draft_skills (
  agent_id uuid NOT NULL REFERENCES agent_definitions(id) ON DELETE CASCADE,
  skill_id uuid NOT NULL REFERENCES skill_definitions(id) ON DELETE RESTRICT,
  position integer NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, skill_id)
);

CREATE TABLE agent_draft_tools (
  agent_id uuid NOT NULL REFERENCES agent_definitions(id) ON DELETE CASCADE,
  tool_key text NOT NULL REFERENCES tool_catalog_projection(tool_key) ON DELETE RESTRICT,
  position integer NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, tool_key)
);

CREATE TABLE agent_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid NOT NULL REFERENCES agent_definitions(id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version > 0),
  name text NOT NULL,
  description text NOT NULL,
  system_prompt text NOT NULL,
  model_id text NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version),
  UNIQUE (agent_id, id)
);

ALTER TABLE agent_definitions
  ADD CONSTRAINT agent_latest_version_fk
  FOREIGN KEY (id, latest_published_version_id) REFERENCES agent_versions(agent_id, id);

CREATE TABLE agent_version_skills (
  agent_version_id uuid NOT NULL REFERENCES agent_versions(id) ON DELETE CASCADE,
  skill_version_id uuid NOT NULL REFERENCES skill_versions(id) ON DELETE RESTRICT,
  name text NOT NULL,
  description text NOT NULL,
  content text NOT NULL,
  content_hash text NOT NULL,
  position integer NOT NULL,
  PRIMARY KEY (agent_version_id, skill_version_id)
);

CREATE TABLE agent_version_tools (
  agent_version_id uuid NOT NULL REFERENCES agent_versions(id) ON DELETE CASCADE,
  tool_key text NOT NULL,
  display_name text NOT NULL,
  description text NOT NULL,
  input_schema jsonb NOT NULL,
  schema_hash text NOT NULL,
  position integer NOT NULL,
  PRIMARY KEY (agent_version_id, tool_key)
);

CREATE TABLE threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  agent_id uuid NOT NULL REFERENCES agent_definitions(id) ON DELETE RESTRICT,
  agent_version_id uuid NOT NULL REFERENCES agent_versions(id) ON DELETE RESTRICT,
  title text NOT NULL DEFAULT 'New conversation',
  deleted_at timestamptz,
  purge_after timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, id),
  FOREIGN KEY (agent_id, agent_version_id) REFERENCES agent_versions(agent_id, id) ON DELETE RESTRICT
);

CREATE TABLE runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  agent_version_id uuid NOT NULL REFERENCES agent_versions(id) ON DELETE RESTRICT,
  client_message_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  error_code text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, thread_id, client_message_id),
  UNIQUE (user_id, id),
  FOREIGN KEY (user_id, thread_id) REFERENCES threads(user_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX one_active_run_per_thread
  ON runs(user_id, thread_id)
  WHERE status IN ('queued', 'running');

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  run_id uuid,
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  content jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, id),
  FOREIGN KEY (user_id, thread_id) REFERENCES threads(user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, run_id) REFERENCES runs(user_id, id) ON DELETE CASCADE
);

CREATE INDEX messages_thread_created_idx ON messages(user_id, thread_id, created_at, id);

CREATE TABLE tool_call_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  run_id uuid NOT NULL,
  tool_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  arguments jsonb,
  result jsonb,
  error_code text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  FOREIGN KEY (user_id, thread_id) REFERENCES threads(user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, run_id) REFERENCES runs(user_id, id) ON DELETE CASCADE
);

CREATE INDEX tool_audits_run_idx ON tool_call_audits(user_id, run_id, started_at);

ALTER TABLE threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE threads FORCE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;
ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE runs FORCE ROW LEVEL SECURITY;
ALTER TABLE tool_call_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_call_audits FORCE ROW LEVEL SECURITY;

CREATE POLICY threads_user_isolation ON threads
  USING (current_user = 'bioaz_runtime_owner' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_user = 'bioaz_runtime_owner' OR user_id::text = nullif(current_setting('app.user_id', true), ''));
CREATE POLICY messages_user_isolation ON messages
  USING (current_user = 'bioaz_runtime_owner' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_user = 'bioaz_runtime_owner' OR user_id::text = nullif(current_setting('app.user_id', true), ''));
CREATE POLICY runs_user_isolation ON runs
  USING (current_user = 'bioaz_runtime_owner' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_user = 'bioaz_runtime_owner' OR user_id::text = nullif(current_setting('app.user_id', true), ''));
CREATE POLICY tool_audits_user_isolation ON tool_call_audits
  USING (current_user = 'bioaz_runtime_owner' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_user = 'bioaz_runtime_owner' OR user_id::text = nullif(current_setting('app.user_id', true), ''));

CREATE OR REPLACE FUNCTION purge_expired_threads()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE deleted_count integer;
BEGIN
  DELETE FROM threads WHERE purge_after IS NOT NULL AND purge_after <= now();
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION purge_expired_threads() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_expired_threads() TO bioaz_runtime_app;

GRANT USAGE ON SCHEMA public TO bioaz_runtime_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO bioaz_runtime_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO bioaz_runtime_app;
ALTER DEFAULT PRIVILEGES FOR ROLE bioaz_runtime_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bioaz_runtime_app;
ALTER DEFAULT PRIVILEGES FOR ROLE bioaz_runtime_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO bioaz_runtime_app;
