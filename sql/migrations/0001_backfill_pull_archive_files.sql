-- Migration 0001: backfill inline gate_pull_archive bytea columns into gate_pull_archive_files and drop them.
DO $$
DECLARE
  has_names BOOLEAN;
  has_phone BOOLEAN;
  has_cards BOOLEAN;
  missing_count INTEGER;
BEGIN
  IF to_regclass(format('%I.gate_pull_archive', current_schema())) IS NULL THEN
    RETURN;
  END IF;

  CREATE TABLE IF NOT EXISTS gate_pull_archive_files (
    pull_id BIGINT NOT NULL REFERENCES gate_pull_archive(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    data BYTEA NOT NULL,
    PRIMARY KEY (pull_id, name)
  );

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'gate_pull_archive' AND column_name = 'names_bin'
  ) INTO has_names;
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'gate_pull_archive' AND column_name = 'phone_bin'
  ) INTO has_phone;
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'gate_pull_archive' AND column_name = 'cards_bin'
  ) INTO has_cards;

  IF has_names THEN
    EXECUTE $sql$
      INSERT INTO gate_pull_archive_files (pull_id, name, data)
      SELECT id, 'names.bin', names_bin FROM gate_pull_archive WHERE names_bin IS NOT NULL
      ON CONFLICT (pull_id, name) DO NOTHING
    $sql$;
  END IF;
  IF has_phone THEN
    EXECUTE $sql$
      INSERT INTO gate_pull_archive_files (pull_id, name, data)
      SELECT id, 'phone.bin', phone_bin FROM gate_pull_archive WHERE phone_bin IS NOT NULL
      ON CONFLICT (pull_id, name) DO NOTHING
    $sql$;
  END IF;
  IF has_cards THEN
    EXECUTE $sql$
      INSERT INTO gate_pull_archive_files (pull_id, name, data)
      SELECT id, 'cards.bin', cards_bin FROM gate_pull_archive WHERE cards_bin IS NOT NULL
      ON CONFLICT (pull_id, name) DO NOTHING
    $sql$;
  END IF;

  IF has_names AND has_phone AND has_cards THEN
    EXECUTE $sql$
      SELECT COUNT(*) FROM gate_pull_archive p
      WHERE p.names_bin IS NOT NULL AND p.phone_bin IS NOT NULL AND p.cards_bin IS NOT NULL
        AND (
          SELECT COUNT(*) FROM gate_pull_archive_files f
          WHERE f.pull_id = p.id AND f.name IN ('names.bin', 'phone.bin', 'cards.bin')
        ) < 3
    $sql$ INTO missing_count;
    IF missing_count > 0 THEN
      RAISE EXCEPTION 'Migration 0001 parity check failed: % pull archive row(s) missing child files', missing_count;
    END IF;
  END IF;

  ALTER TABLE gate_pull_archive
    DROP COLUMN IF EXISTS names_bin,
    DROP COLUMN IF EXISTS phone_bin,
    DROP COLUMN IF EXISTS cards_bin;
END $$;
