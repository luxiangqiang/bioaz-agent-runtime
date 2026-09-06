DROP POLICY threads_user_isolation ON threads;
DROP POLICY messages_user_isolation ON messages;
DROP POLICY runs_user_isolation ON runs;
DROP POLICY tool_audits_user_isolation ON tool_call_audits;

CREATE POLICY threads_user_isolation ON threads
  USING (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''));
CREATE POLICY messages_user_isolation ON messages
  USING (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''));
CREATE POLICY runs_user_isolation ON runs
  USING (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''));
CREATE POLICY tool_audits_user_isolation ON tool_call_audits
  USING (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (current_setting('app.maintenance', true) = 'on' OR user_id::text = nullif(current_setting('app.user_id', true), ''));

CREATE OR REPLACE FUNCTION purge_expired_threads()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE deleted_count integer;
BEGIN
  PERFORM set_config('app.maintenance', 'on', true);
  DELETE FROM threads WHERE purge_after IS NOT NULL AND purge_after <= now();
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

CREATE OR REPLACE FUNCTION reject_published_version_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('app.maintenance', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'published versions are immutable' USING ERRCODE = '55000';
END;
$$;

CREATE OR REPLACE FUNCTION reject_thread_agent_repin()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('app.maintenance', true) IS DISTINCT FROM 'on'
     AND (NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.agent_version_id IS DISTINCT FROM OLD.agent_version_id) THEN
    RAISE EXCEPTION 'Thread AgentVersion is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM bioaz_runtime_app;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM bioaz_runtime_app;
REVOKE ALL PRIVILEGES ON SCHEMA public FROM bioaz_runtime_app;
REVOKE EXECUTE ON FUNCTION purge_expired_threads() FROM bioaz_runtime_app;
REVOKE CONNECT ON DATABASE runtime_db FROM bioaz_runtime_app;

ALTER DEFAULT PRIVILEGES FOR ROLE bioaz_runtime_owner IN SCHEMA public
  REVOKE ALL PRIVILEGES ON TABLES FROM bioaz_runtime_app;
ALTER DEFAULT PRIVILEGES FOR ROLE bioaz_runtime_owner IN SCHEMA public
  REVOKE ALL PRIVILEGES ON SEQUENCES FROM bioaz_runtime_app;
