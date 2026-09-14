-- Run 展示状态与可重放事件共用事务；不改变历史消息和配置数据。
ALTER TABLE runs ADD COLUMN draft_text text NOT NULL DEFAULT '',
                 ADD COLUMN event_seq integer NOT NULL DEFAULT 0;
CREATE TABLE run_events (
  user_id uuid NOT NULL,
  run_id uuid NOT NULL,
  seq integer NOT NULL,
  event jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq),
  FOREIGN KEY (user_id, run_id) REFERENCES runs(user_id, id) ON DELETE CASCADE
);
ALTER TABLE run_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_events FORCE ROW LEVEL SECURITY;
CREATE POLICY run_events_user_isolation ON run_events
  USING (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''));

-- 旧的成功 Run 从最终消息补齐展示快照；维护上下文限于迁移事务。
SELECT set_config('app.maintenance','on',true);
UPDATE runs r SET draft_text=m.content->>'text'
  FROM messages m WHERE m.run_id=r.id AND m.role='assistant'
  AND r.status='completed' AND m.content->>'text' IS NOT NULL;
