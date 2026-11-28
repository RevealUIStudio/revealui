# Encrypted database backup and restore rehearsal

Manual backup of the primary Postgres database. The dump is encrypted before it leaves the runner, then stored in private S3-compatible object storage. A separate rehearsal proves that a dump of this shape can be restored.

The manual workflow file stays `db-backup.yml` and stays dispatch-only. This change does not enable it.

## Flow

1. Require a database connection string, an age public recipient, and the object-storage settings. Missing values stop the job before a dump is created.
2. Run `pg_dump` in custom format through `scripts/db-backup/dump.sh`. The same command is what the rehearsal runs. Ownership and privileges are omitted so a restore does not depend on source roles.
3. Encrypt the dump with age to the public recipient only.
4. Delete the plaintext dump and continue only if that file is gone and the output is an age file.
5. Upload the ciphertext. The object name is a UTC timestamp, with an optional prefix. Object metadata carries the retention note below. The job does not call a lifecycle API and does not delete older objects.

The decryption key is not stored in the repository, not passed to the job, and not written to the log.

## Settings

Names only. Values stay with the owner.

| Name | Kind | Required | Purpose |
| --- | --- | --- | --- |
| `POSTGRES_URL` | repository secret | one of the two connection secrets | Primary connection string. Same name the previous backup command read first. |
| `DATABASE_URL` | repository secret | one of the two connection secrets | Fallback connection string. Same name the previous backup job also set. |
| `BACKUP_AGE_RECIPIENT` | repository secret or repository variable | yes | Age public recipient. A secret key value is rejected. |
| `BACKUP_S3_ENDPOINT` | repository secret | yes | Endpoint URL for S3-compatible object storage. |
| `BACKUP_S3_BUCKET` | repository secret | yes | Private bucket name. |
| `BACKUP_S3_ACCESS_KEY_ID` | repository secret | yes | Access key id for that bucket. |
| `BACKUP_S3_SECRET_ACCESS_KEY` | repository secret | yes | Secret key for that bucket. |
| `BACKUP_S3_PREFIX` | repository secret | no | Object key prefix. Empty means the bucket root. |
| `BACKUP_S3_REGION` | repository secret | no | Region string some endpoints require. Defaults to `us-east-1` when unset. |

The upload client is `aws s3 cp` with `--endpoint-url` and path-style addressing, so the endpoint is the authority.

## Retention

Objects are named `postgres-YYYYMMDDTHHMMSSZ.dump.age`, under the optional prefix. The object metadata key `retention-note` says the workflow does not expire or delete objects.

Suggested window, as an owner decision: keep 30 daily objects. Apply that on the bucket. This repository does not call a lifecycle API.

## Restore runbook

The owner keeps the age decryption key outside the repository and outside the workflow.

1. Download the timestamped object with the same endpoint, bucket, and credentials.
2. Decrypt:

```bash
age --decrypt --identity /path/to/decryption-key --output backup.dump backup.dump.age
```

3. Create an empty database and restore into it. A new database already has a `public` schema. Leave that schema in place. The archive creates the vector extension inside `public` and does not recreate `public`.

Use three sections so same-table parent and child rows load before foreign keys exist. `pages.parent_id` references `pages.id`. That constraint is in the post-data section, so copy order inside `pages` cannot break the link. Each section is one transaction and stops on error:

```bash
pg_restore --no-owner --no-acl --exit-on-error --single-transaction \
  --section=pre-data --dbname "$TARGET" backup.dump
pg_restore --no-owner --no-acl --exit-on-error --single-transaction \
  --section=data --dbname "$TARGET" backup.dump
pg_restore --no-owner --no-acl --exit-on-error --single-transaction \
  --section=post-data --dbname "$TARGET" backup.dump
```

`--no-owner` and `--no-acl` match the dump, which does not record source roles. The target database needs the vector extension files installed. The extension itself is created by the archive.

## Rehearsal

`scripts/db-backup/rehearse.sh` is synthetic and local. It refuses a non-local admin URL. The pull-request workflow `.github/workflows/db-backup-rehearsal.yml` starts an empty Postgres 16 service with the vector extension, applies `pnpm --filter @revealui/db db:migrate`, seeds synthetic rows, and runs the checks below.

Cases:

- Row counts and checksums match per table.
- `pages` parent and child links resolve, and the self-referencing foreign key is absent until post-data.
- Every `serial` and `bigserial` sequence's next value is above the max existing id. A new row is inserted for each of those columns and must not collide. The schema has no generated identity columns. The rehearsal records that count and fails if one appears without an insert proof.
- `audit_log_append_only` and `audit_log_immutable` exist and still block update and delete.
- `kg_edges.search` is a stored generated `tsvector`, matches `to_tsvector('english', fact)`, and `kg_edges_search_idx` is used by a sample query. Sequential scans are disabled for that one statement so a small synthetic table cannot hide the index.

The rehearsal encrypts with a throwaway age key created in the job, then deletes that key after decrypt. It is not the owner key.

## Owner decisions

- Which private bucket and endpoint to use.
- Who generates the age key, and where the decryption key is stored. It must not be committed or added to the workflow.
- Whether `BACKUP_AGE_RECIPIENT` is a repository secret or a repository variable. The value is the public recipient only.
- The optional prefix and region.
- The bucket retention window. The suggestion is 30 daily objects.
- When to dispatch the first real backup, after the settings above exist. Enabling the workflow is a separate owner action. This change does not enable it.
