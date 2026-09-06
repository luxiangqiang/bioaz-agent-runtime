CREATE OR REPLACE FUNCTION reject_thread_agent_repin()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user <> 'bioaz_runtime_owner'
     AND (NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.agent_version_id IS DISTINCT FROM OLD.agent_version_id) THEN
    RAISE EXCEPTION 'Thread AgentVersion is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER threads_agent_version_pinned
BEFORE UPDATE OF agent_id, agent_version_id ON threads
FOR EACH ROW EXECUTE FUNCTION reject_thread_agent_repin();
