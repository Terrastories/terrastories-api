-- The fixtures insert explicit ids. Move every id sequence past its maximum, or
-- the first create in V1 fails on a duplicate key.
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT table_name, pg_get_serial_sequence(format('%I', table_name), 'id') AS sequence
    FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'id'
  LOOP
    IF target.sequence IS NOT NULL THEN
      EXECUTE format(
        'SELECT setval(%L, COALESCE(max(id), 0) + 1, false) FROM %I',
        target.sequence, target.table_name
      );
    END IF;
  END LOOP;
END $$;
