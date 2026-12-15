-- Issue #192 slice 2: normalise the JSON stored in files.metadata and
-- files.cultural_restrictions. Changes data only; the column types stay jsonb.
--
-- The V1 file service pre-encoded both values with JSON.stringify() before
-- the insert. On SQLite that is simply the TEXT the column holds. Here the
-- column is jsonb, so the string was stored as a jsonb STRING scalar
-- (jsonb_typeof() = 'string') carrying the JSON text instead of the jsonb
-- value, and every reader parsed it again. Writers now pass objects
-- (src/services/file.service.ts, src/repositories/media-writes.repository.ts)
-- and reads stay tolerant of a stored string (parseJsonColumn), so this
-- migration only normalises rows that already exist:
--
--   * a string scalar whose text encodes a JSON OBJECT becomes that object.
--     The encoding is unwrapped layer by layer, so a converted row can never
--     match again and a second run changes nothing;
--   * SQL NULL and every other jsonb value are left exactly as stored;
--   * a string that cannot be converted is left UNCHANGED and reported with
--     a WARNING naming only the column and the row id (never the stored
--     text): text that is not valid JSON (including an escape jsonb cannot
--     store, such as U+0000, and a number beyond the numeric range), and
--     text that encodes something other than an object (null, a number, a
--     boolean, an array). The application keeps reading such a value as a
--     string, so a cultural restriction it cannot decode stays held. List
--     what is left with
--
--       SELECT id, metadata, cultural_restrictions FROM files
--        WHERE jsonb_typeof(metadata) = 'string'
--           OR jsonb_typeof(cultural_restrictions) = 'string';
--
-- Run it after every V1 writer has stopped: a V1 process that still
-- pre-encodes writes a new string scalar that only a re-run would convert.
--
-- Locking: one UPDATE per converted value (row lock, held until this
-- migration commits). updated_at is not touched and rows that need no
-- conversion are never rewritten.
DO $files_jsonb_normalise$
DECLARE
  legacy_value record;
  normalised jsonb;
  converted bigint := 0;
  left_unchanged bigint := 0;
BEGIN
  FOR legacy_value IN
    SELECT files.id, candidate.column_name, candidate.value
    FROM files
    CROSS JOIN LATERAL (
      VALUES ('metadata', files.metadata),
             ('cultural_restrictions', files.cultural_restrictions)
    ) AS candidate(column_name, value)
    WHERE jsonb_typeof(candidate.value) = 'string'
    ORDER BY files.id, candidate.column_name
  LOOP
    BEGIN
      normalised := legacy_value.value;
      -- Every pass removes one layer of encoding, so the loop always ends.
      WHILE jsonb_typeof(normalised) = 'string' LOOP
        normalised := (normalised #>> '{}')::jsonb;
      END LOOP;

      IF jsonb_typeof(normalised) = 'object' THEN
        UPDATE files
        SET metadata = CASE
            WHEN legacy_value.column_name = 'metadata' THEN normalised
            ELSE files.metadata
          END,
            cultural_restrictions = CASE
            WHEN legacy_value.column_name = 'cultural_restrictions' THEN normalised
            ELSE files.cultural_restrictions
          END
        WHERE files.id = legacy_value.id;
        converted := converted + 1;
      ELSE
        RAISE WARNING
          'files.% for row % keeps its stored string: it does not encode a JSON object',
          legacy_value.column_name, legacy_value.id;
        left_unchanged := left_unchanged + 1;
      END IF;
    EXCEPTION
      -- The data exceptions a text -> jsonb conversion raises (PostgreSQL
      -- 13, verified): malformed JSON (22P02), an escape jsonb cannot store
      -- such as \u0000 (22P05), and a number beyond numeric (22003). Any
      -- other error is a real failure and aborts the migration.
      WHEN invalid_text_representation
        OR untranslatable_character
        OR numeric_value_out_of_range THEN
        RAISE WARNING
          'files.% for row % keeps its stored string: it is not valid JSON',
          legacy_value.column_name, legacy_value.id;
        left_unchanged := left_unchanged + 1;
    END;
  END LOOP;

  RAISE NOTICE
    'files.metadata / files.cultural_restrictions normalised: % value(s) converted, % string(s) left unchanged',
    converted, left_unchanged;
END
$files_jsonb_normalise$;
