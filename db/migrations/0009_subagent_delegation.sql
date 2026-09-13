-- 追加委派配置和执行记录，不清理已有业务数据。
ALTER TABLE agent_definitions ADD COLUMN allow_direct_chat boolean NOT NULL DEFAULT true;
CREATE TABLE agent_subagents (
  agent_id uuid NOT NULL REFERENCES agent_definitions(id) ON DELETE CASCADE,
  subagent_id uuid NOT NULL REFERENCES agent_definitions(id) ON DELETE CASCADE,
  position integer NOT NULL,
  PRIMARY KEY (agent_id, subagent_id),
  CHECK (agent_id <> subagent_id)
);
CREATE INDEX agent_subagents_reverse_idx ON agent_subagents(subagent_id);
ALTER TABLE runs ADD CONSTRAINT runs_user_thread_id_unique UNIQUE(user_id, thread_id, id);
CREATE TABLE subtasks (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  run_id uuid NOT NULL,
  agent_id uuid NOT NULL REFERENCES agent_definitions(id) ON DELETE RESTRICT,
  agent_name text NOT NULL,
  task text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
  result text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (user_id, thread_id, run_id, id),
  FOREIGN KEY (user_id, thread_id, run_id) REFERENCES runs(user_id, thread_id, id) ON DELETE CASCADE
);
CREATE INDEX subtasks_run_idx ON subtasks(user_id, run_id, created_at, id);
ALTER TABLE subtasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE subtasks FORCE ROW LEVEL SECURITY;
CREATE POLICY subtasks_user_isolation ON subtasks
  USING (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''));
ALTER TABLE tool_call_audits ADD COLUMN subtask_id uuid,
  ADD CONSTRAINT tool_audits_subtask_fk FOREIGN KEY (user_id, thread_id, run_id, subtask_id)
    REFERENCES subtasks(user_id, thread_id, run_id, id) ON DELETE CASCADE;
CREATE INDEX tool_audits_subtask_idx ON tool_call_audits(subtask_id);
