#!/usr/bin/env bash
# Synthetic restore rehearsal.
# Applies the real migrations to an empty source database, seeds synthetic rows,
# dumps with scripts/db-backup/dump.sh, encrypts with a throwaway age key,
# decrypts, and restores into a second empty database.
#
# Restore sections, in order:
#   pg_restore --section=pre-data
#   pg_restore --section=data
#   pg_restore --section=post-data
# Foreign keys, including pages.parent_id -> pages.id, are restored in post-data.
# Parent and child rows are loaded before that self-referencing foreign key exists,
# so copy order inside the table cannot break the link. Each section uses
# --single-transaction and --exit-on-error.
#
# No production data and no repository secrets. REHEARSAL_ADMIN_URL must be local.

set -euo pipefail
set -E

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
EDGE_COUNT=32
FAILURES=0
SOURCE_DB=rehearsal_source
RESTORE_DB=rehearsal_restore

pass_case() {
  printf 'CASE %s PASS %s\n' "$1" "$2"
}

fail_case() {
  printf 'CASE %s FAIL %s\n' "$1" "$2"
  FAILURES=$((FAILURES + 1))
}

step() {
  printf 'STEP %s %s\n' "$1" "$2"
}

on_err() {
  printf 'CASE script FAIL command failed at line %s\n' "$1"
  printf 'RESULT FAIL\n'
}

trap 'on_err $LINENO' ERR

if [ -z "${REHEARSAL_ADMIN_URL:-}" ]; then
  echo "REHEARSAL_ADMIN_URL is required" >&2
  exit 1
fi

for tool in psql pg_dump pg_restore age age-keygen node pnpm; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "required tool is not installed: ${tool}" >&2
    exit 1
  fi
done

db_host=$(node --input-type=module -e '
  const target = new URL(process.env.REHEARSAL_ADMIN_URL);
  process.stdout.write(target.hostname);
')
case "$db_host" in
  "" | localhost | 127.0.0.1 | ::1) ;;
  *)
    echo "refusing non-local rehearsal database" >&2
    exit 1
    ;;
esac

database_url() {
  local name="$1"
  REHEARSAL_DB_NAME="$name" node --input-type=module -e '
    const target = new URL(process.env.REHEARSAL_ADMIN_URL);
    target.pathname = "/" + process.env.REHEARSAL_DB_NAME;
    process.stdout.write(target.toString());
  '
}

SOURCE_URL=$(database_url "$SOURCE_DB")
RESTORE_URL=$(database_url "$RESTORE_DB")

psql_at() {
  local url="$1"
  shift
  psql "$url" -v ON_ERROR_STOP=1 -Atq -c "$*"
}

psql_exec() {
  local url="$1"
  shift
  psql "$url" -v ON_ERROR_STOP=1 -q "$@"
}

workdir=$(mktemp -d)
chmod 700 "$workdir"
cleanup() {
  rm -rf "$workdir"
}
trap 'cleanup' EXIT
trap 'on_err $LINENO' ERR

psql_exec "$REHEARSAL_ADMIN_URL" <<SQL
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname IN ('${SOURCE_DB}', '${RESTORE_DB}')
  AND pid <> pg_backend_pid();
DROP DATABASE IF EXISTS ${SOURCE_DB};
DROP DATABASE IF EXISTS ${RESTORE_DB};
CREATE DATABASE ${SOURCE_DB};
CREATE DATABASE ${RESTORE_DB};
SQL

if [ ! -f "${ROOT}/packages/db/dist/schema/index.js" ] || [ "${REHEARSAL_REBUILD:-1}" = "1" ]; then
  SKIP_ENV_VALIDATION=true pnpm --dir "$ROOT" --filter '@revealui/db...' --filter '@revealui/core...' build
fi

POSTGRES_URL="$SOURCE_URL" DATABASE_URL="$SOURCE_URL" SKIP_ENV_VALIDATION=true \
  pnpm --dir "$ROOT" --filter @revealui/db db:migrate
step migrate PASS

psql_exec "$SOURCE_URL" -v edge_count="$EDGE_COUNT" -f "${ROOT}/scripts/db-backup/seed.sql"
step seed PASS

dump_path="${workdir}/dump.custom"
encrypted_path="${workdir}/dump.custom.age"
decrypted_path="${workdir}/dump.restored.custom"
key_path="${workdir}/throwaway.key"

POSTGRES_URL="$SOURCE_URL" DUMP_PATH="$dump_path" bash "${ROOT}/scripts/db-backup/dump.sh"
step dump PASS

if ! age-keygen --output "$key_path" >/dev/null 2>"${workdir}/age-keygen.err"; then
  cat "${workdir}/age-keygen.err" >&2
  exit 1
fi
recipient=$(age-keygen -y "$key_path")
age --recipient "$recipient" --output "$encrypted_path" "$dump_path"
rm -f "$dump_path"
if [ -e "$dump_path" ]; then
  echo "plaintext dump was not removed" >&2
  exit 1
fi
step plaintext_removed PASS

header=$(head -n 1 "$encrypted_path")
if [ "$header" != "age-encryption.org/v1" ]; then
  echo "encrypted output is not an age file" >&2
  exit 1
fi
step encrypt PASS

age --decrypt --identity "$key_path" --output "$decrypted_path" "$encrypted_path"
rm -f "$key_path"
step decrypt PASS

# The archive creates the drizzle schema and the vector extension inside public.
# It does not create public, so the empty database's public schema stays.
PG_RESTORE=/usr/lib/postgresql/16/bin/pg_restore
if [ ! -x "$PG_RESTORE" ]; then
  echo "PostgreSQL 16 pg_restore is not installed" >&2
  exit 1
fi
restore_major=""
for token in $("$PG_RESTORE" --version); do
  case "$token" in
    [0-9]*)
      restore_major="${token%%.*}"
      break
      ;;
  esac
done
if [ "$restore_major" != "16" ]; then
  echo "pg_restore major version is ${restore_major:-unknown}, expected 16" >&2
  exit 1
fi
restore_section() {
  local section="$1"
  "$PG_RESTORE" \
    --no-owner \
    --no-acl \
    --exit-on-error \
    --single-transaction \
    --section="$section" \
    --dbname="$RESTORE_URL" \
    "$decrypted_path"
}

restore_section pre-data
step restore_pre_data PASS
restore_section data
step restore_data PASS

self_fk_before=$(psql_at "$RESTORE_URL" "
  SELECT count(*)
  FROM pg_constraint
  WHERE conrelid = 'public.pages'::regclass
    AND confrelid = 'public.pages'::regclass
    AND contype = 'f'
")
child_before=$(psql_at "$RESTORE_URL" "
  SELECT parent_id FROM pages WHERE id = 'rehearsal-page-child'
")

restore_section post-data
step restore_post_data PASS
rm -f "$decrypted_path"

if [ "$self_fk_before" = "0" ] && [ "$child_before" = "rehearsal-page-parent" ]; then
  self_fk_deferred=1
else
  self_fk_deferred=0
fi

source_fp="${workdir}/source.fp"
restore_fp="${workdir}/restore.fp"
psql_exec "$SOURCE_URL" -f "${ROOT}/scripts/db-backup/fingerprint.sql" >"$source_fp"
psql_exec "$RESTORE_URL" -f "${ROOT}/scripts/db-backup/fingerprint.sql" >"$restore_fp"
if [ ! -s "$source_fp" ]; then
  fail_case row_counts_and_checksums "fingerprint was empty"
elif diff -u "$source_fp" "$restore_fp" >"${workdir}/fp.diff"; then
  read -r fingerprint_lines < <(wc -l <"$source_fp")
  pass_case row_counts_and_checksums "${fingerprint_lines} tables matched"
else
  fail_case row_counts_and_checksums "see rehearsal diff"
  cat "${workdir}/fp.diff"
fi

link_count=$(psql_at "$RESTORE_URL" "
  SELECT count(*)
  FROM pages child
  JOIN pages parent ON parent.id = child.parent_id
  WHERE child.id = 'rehearsal-page-child'
    AND parent.id = 'rehearsal-page-parent'
")
self_fk_after=$(psql_at "$RESTORE_URL" "
  SELECT count(*)
  FROM pg_constraint
  WHERE conrelid = 'public.pages'::regclass
    AND confrelid = 'public.pages'::regclass
    AND contype = 'f'
    AND convalidated
")
if [ "$self_fk_deferred" = "1" ] && [ "$link_count" = "1" ] && [ "$self_fk_after" = "1" ]; then
  pass_case parent_child_links "pages.parent_id resolved after post-data foreign keys"
else
  fail_case parent_child_links "deferred=${self_fk_deferred} links=${link_count} validated_fks=${self_fk_after}"
fi

expected_file="${workdir}/expected-sequences.txt"
discovered_file="${workdir}/discovered-sequences.txt"
cat >"$expected_file" <<'EOF'
audit_log seq
coordination_events id
coordination_queue_items id
edit_session_events id
kg_outbox seq
yjs_document_patches id
EOF
psql_exec "$RESTORE_URL" -c "
  COPY (
    SELECT c.relname || ' ' || a.attname
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL
    ORDER BY 1
  ) TO STDOUT
" >"$discovered_file"

identity_count=$(psql_at "$RESTORE_URL" "
  SELECT count(*)
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND a.attidentity IN ('a', 'd')
")

sequence_ok=1
sequence_detail=""
if ! diff -q "$expected_file" "$discovered_file" >/dev/null; then
  sequence_ok=0
  sequence_detail="serial or identity columns differ from the rehearsal insert list"
else
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    table="${line%% *}"
    column="${line#* }"
    seq_name=$(psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -Atq \
      -v table="$table" -v column="$column" <<'SQL'
SELECT pg_get_serial_sequence(format('%I.%I', 'public', :'table'), :'column');
SQL
)
    next_value=$(psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -Atq \
      -v seq_name="$seq_name" <<'SQL'
SELECT (xpath('//row/c/text()', query_to_xml(
  format(
    'SELECT (CASE WHEN is_called THEN last_value + 1 ELSE last_value END)::text AS c FROM %I.%I',
    split_part(:'seq_name', '.', 1),
    split_part(:'seq_name', '.', 2)
  ),
  false, true, ''
)))[1]::text;
SQL
)
    max_id=$(psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -Atq \
      -v table="$table" -v column="$column" <<'SQL'
SELECT (xpath('//row/c/text()', query_to_xml(
  format('SELECT COALESCE(MAX(%I), 0)::text AS c FROM public.%I', :'column', :'table'),
  false, true, ''
)))[1]::text;
SQL
)
    if [ "$next_value" -le "$max_id" ]; then
      sequence_ok=0
      sequence_detail="${table}.${column} next ${next_value} is not above max ${max_id}"
      break
    fi
  done <"$discovered_file"
fi

insert_ok=1
if [ "$sequence_ok" = "1" ]; then
  declare -a insert_sql
  insert_sql=(
    "INSERT INTO audit_log (id, event_type, severity, agent_id) VALUES ('rehearsal-audit-after', 'rehearsal:after', 'info', 'rehearsal-agent') RETURNING seq"
    "INSERT INTO coordination_events (agent_id, type) VALUES ('rehearsal-agent', 'rehearsal-after') RETURNING id"
    "INSERT INTO coordination_queue_items (target_agent, from_agent, message) VALUES ('rehearsal-agent', 'rehearsal-agent', 'after restore') RETURNING id"
    "INSERT INTO edit_session_events (session_id, actor_kind, type) VALUES ('rehearsal-session', 'agent', 'commented') RETURNING id"
    "INSERT INTO kg_outbox (site_id, op) VALUES ('rehearsal-site', '{\"op\":\"after\"}'::jsonb) RETURNING seq"
    "INSERT INTO yjs_document_patches (document_id, agent_id, patch_type, path, content) VALUES ('rehearsal-doc', 'rehearsal-agent', 'append_item', 'body', 'after restore') RETURNING id"
  )
  declare -a insert_tables
  insert_tables=(
    audit_log
    coordination_events
    coordination_queue_items
    edit_session_events
    kg_outbox
    yjs_document_patches
  )
  declare -a insert_columns
  insert_columns=(seq id id id seq id)
  index=0
  while [ "$index" -lt "${#insert_sql[@]}" ]; do
    table="${insert_tables[$index]}"
    column="${insert_columns[$index]}"
    max_before=$(psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -Atq \
      -v table="$table" -v column="$column" <<'SQL'
SELECT (xpath('//row/c/text()', query_to_xml(
  format('SELECT COALESCE(MAX(%I), 0)::text AS c FROM public.%I', :'column', :'table'),
  false, true, ''
)))[1]::text;
SQL
)
    if ! new_id=$(psql_at "$RESTORE_URL" "${insert_sql[$index]}"); then
      insert_ok=0
      sequence_detail="${table} insert failed"
      break
    fi
    collision=$(psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -Atq \
      -v table="$table" -v column="$column" -v new_id="$new_id" <<'SQL'
SELECT (xpath('//row/c/text()', query_to_xml(
  format('SELECT count(*)::text AS c FROM public.%I WHERE %I = %L', :'table', :'column', :'new_id'),
  false, true, ''
)))[1]::text;
SQL
)
    if [ "$new_id" -le "$max_before" ] || [ "$collision" != "1" ]; then
      insert_ok=0
      sequence_detail="${table}.${column} new id ${new_id} collided with max ${max_before}"
      break
    fi
    index=$((index + 1))
  done
fi

if [ "$sequence_ok" = "1" ] && [ "$insert_ok" = "1" ]; then
  pass_case sequences_and_identity "6 sequences advanced past existing ids and accepted a new row; generated identity columns: ${identity_count}"
else
  fail_case sequences_and_identity "${sequence_detail:-sequence proof failed}; generated identity columns: ${identity_count}"
  echo "expected sequences:"
  cat "$expected_file"
  echo "discovered sequences:"
  cat "$discovered_file"
fi

trigger_names=$(psql_at "$RESTORE_URL" "
  SELECT tgname
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'audit_log'
    AND NOT t.tgisinternal
  ORDER BY tgname
")
update_log="${workdir}/audit-update.txt"
delete_log="${workdir}/audit-delete.txt"
if psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -c "UPDATE audit_log SET event_type = 'mutated' WHERE id = 'rehearsal-audit'" >"$update_log" 2>&1; then
  update_blocked=0
else
  update_blocked=1
fi
if psql "$RESTORE_URL" -v ON_ERROR_STOP=1 -c "DELETE FROM audit_log WHERE id = 'rehearsal-audit'" >"$delete_log" 2>&1; then
  delete_blocked=0
else
  delete_blocked=1
fi
audit_row=$(psql_at "$RESTORE_URL" "
  SELECT count(*) FROM audit_log WHERE id = 'rehearsal-audit' AND event_type = 'rehearsal:seed'
")
update_text=$(cat "$update_log")
delete_text=$(cat "$delete_log")
case "$trigger_names" in
  *audit_log_append_only*) has_append=1 ;;
  *) has_append=0 ;;
esac
case "$trigger_names" in
  *audit_log_immutable*) has_immutable=1 ;;
  *) has_immutable=0 ;;
esac
case "$update_text" in
  *append-only*) update_message=1 ;;
  *) update_message=0 ;;
esac
case "$delete_text" in
  *append-only*) delete_message=1 ;;
  *) delete_message=0 ;;
esac
if [ "$has_append" = "1" ] && [ "$has_immutable" = "1" ] \
  && [ "$update_blocked" = "1" ] && [ "$delete_blocked" = "1" ] \
  && [ "$update_message" = "1" ] && [ "$delete_message" = "1" ] \
  && [ "$audit_row" = "1" ]; then
  pass_case audit_log_triggers "append-only triggers blocked update and delete"
else
  fail_case audit_log_triggers "append=${has_append} immutable=${has_immutable} update_blocked=${update_blocked} delete_blocked=${delete_blocked} row=${audit_row}"
  cat "$update_log" "$delete_log"
fi

null_search=$(psql_at "$RESTORE_URL" "SELECT count(*) FROM kg_edges WHERE search IS NULL")
mismatch=$(psql_at "$RESTORE_URL" "
  SELECT count(*) FROM kg_edges
  WHERE search IS DISTINCT FROM to_tsvector('english', coalesce(fact, ''))
")
generated=$(psql_at "$RESTORE_URL" "
  SELECT attgenerated FROM pg_attribute
  WHERE attrelid = 'public.kg_edges'::regclass AND attname = 'search'
")
index_count=$(psql_at "$RESTORE_URL" "
  SELECT count(*)
  FROM pg_index i
  JOIN pg_class idx ON idx.oid = i.indexrelid
  JOIN pg_class tbl ON tbl.oid = i.indrelid
  WHERE tbl.relname = 'kg_edges' AND idx.relname = 'kg_edges_search_idx'
")
plan=$(psql "$RESTORE_URL" -v ON_ERROR_STOP=1 <<'SQL'
ANALYZE kg_edges;
SET enable_seqscan = off;
EXPLAIN SELECT id FROM kg_edges WHERE search @@ plainto_tsquery('english', 'rehearsal');
SQL
)
case "$plan" in
  *kg_edges_search_idx*) index_used=1 ;;
  *) index_used=0 ;;
esac
if [ "$null_search" = "0" ] && [ "$mismatch" = "0" ] && [ "$generated" = "s" ] \
  && [ "$index_count" = "1" ] && [ "$index_used" = "1" ]; then
  pass_case kg_edges_search "stored generated tsvector matches fact and kg_edges_search_idx is used"
else
  fail_case kg_edges_search "nulls=${null_search} mismatches=${mismatch} generated=${generated} index=${index_count} used=${index_used}"
  printf '%s\n' "$plan"
fi

if [ "$FAILURES" -eq 0 ]; then
  printf 'RESULT PASS\n'
else
  printf 'RESULT FAIL\n'
  exit 1
fi
