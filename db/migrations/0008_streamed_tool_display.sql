ALTER TABLE tool_call_audits
  DROP CONSTRAINT tool_call_audits_status_check,
  ADD CONSTRAINT tool_call_audits_status_check
    CHECK (status IN ('requested', 'running', 'completed', 'failed', 'cancelled')),
  ADD COLUMN display_name text,
  ADD COLUMN display_result jsonb;
