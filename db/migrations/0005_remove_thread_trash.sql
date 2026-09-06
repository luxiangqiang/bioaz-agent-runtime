SELECT set_config('app.maintenance', 'on', true);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM threads WHERE deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot remove Thread trash schema while trashed Threads still exist';
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS purge_expired_threads();

ALTER TABLE threads
  DROP COLUMN deleted_at,
  DROP COLUMN purge_after;
