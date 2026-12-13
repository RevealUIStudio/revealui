-- One checksum line per ordinary table outside system schemas.
-- The rehearsal compares this text between the source database and the restore.

CREATE TEMP TABLE rehearsal_fp (
  table_key text PRIMARY KEY,
  row_count bigint NOT NULL,
  row_checksum text NOT NULL
);

DO $$
DECLARE
  rec record;
  cnt bigint;
  chk text;
BEGIN
  FOR rec IN
    SELECT n.nspname AS nsp, c.relname AS rel
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND left(n.nspname, 3) <> 'pg_'
      AND n.nspname <> 'information_schema'
    ORDER BY 1, 2
  LOOP
    EXECUTE format(
      $q$SELECT count(*)::bigint,
                coalesce(md5(string_agg(md5((t)::text), '' ORDER BY md5((t)::text))), md5(''))
         FROM %I.%I AS t$q$,
      rec.nsp,
      rec.rel
    ) INTO cnt, chk;
    INSERT INTO rehearsal_fp VALUES (rec.nsp || '.' || rec.rel, cnt, chk);
  END LOOP;
END $$;

COPY (
  SELECT table_key || ' ' || row_count::text || ' ' || row_checksum
  FROM rehearsal_fp
  ORDER BY table_key
) TO STDOUT;
