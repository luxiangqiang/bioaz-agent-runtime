CREATE OR REPLACE FUNCTION reject_published_version_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user = 'bioaz_runtime_owner' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'published versions are immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER skill_versions_immutable
BEFORE UPDATE OR DELETE ON skill_versions
FOR EACH ROW EXECUTE FUNCTION reject_published_version_mutation();

CREATE TRIGGER agent_versions_immutable
BEFORE UPDATE OR DELETE ON agent_versions
FOR EACH ROW EXECUTE FUNCTION reject_published_version_mutation();

CREATE TRIGGER agent_version_skills_immutable
BEFORE UPDATE OR DELETE ON agent_version_skills
FOR EACH ROW EXECUTE FUNCTION reject_published_version_mutation();

CREATE TRIGGER agent_version_tools_immutable
BEFORE UPDATE OR DELETE ON agent_version_tools
FOR EACH ROW EXECUTE FUNCTION reject_published_version_mutation();
