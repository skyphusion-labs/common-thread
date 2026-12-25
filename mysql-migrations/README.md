# MySQL incremental migrations

Migrations **0001 through 0006** are folded into the base schema at
[`mysql-schema.sql`](../mysql-schema.sql). Fresh installs via
`npm run db:migrate` or the docker-entrypoint init hook already include
everything through schema version **0028**.

`npm run db:migrate` applies the squashed schema, then runs any pending
incremental scripts (same pattern as vivijure's `wrangler d1 migrations apply`:
idempotent, only versions ahead of `schema_metadata.schema_version` execute).

Incremental scripts in this directory begin at **0007** for upgrading
databases that were created before those columns landed:

| Migration | Purpose |
|-----------|---------|
| `0007_control_and_confidence.sql` | Control accounts (`is_control`) + per-feature `confidence_flag` |
| `0008_investigation_access_token.sql` | Investigation capability tokens (`access_token_hash`) |
| `0009_attribution_jobs.sql` | Async attribution job queue (`attribution_jobs`, #69) |
| `0010_attribution_reproducibility.sql` | `prompt_sha256` + `randomization_seed` on `attribution_runs` (#125) |
| `0011_same_identifier_cross_platform_pairs.sql` | Tuple CHECK so same-handle cross-platform pairs insert (#153) |
| `0012_widen_feature_value_columns.sql` | Increase feature-value column capacity |
| `0013_investigation_encryption.sql` | Store the encryption scheme and key check |
| `0014_platformed_event_signal_lookup.sql` | Index for bounded event reads by platform and account (§7.4.1) |
| `0015_unique_active_seed_accounts.sql` | Retire duplicate active seed rows and enforce one active row per platform and account (§5.1) |
| `0016_superseded_feature_rows.sql` | Retain replaced features for historical citations (§8.1) |
| `0017_job_heartbeats.sql` | Track executor heartbeats and index job recovery |
| `0018_extractor_run_ingest_jobs.sql` | Link extractor runs to ingest jobs (§3.4) |
| `0019_investigation_archive_generation.sql` | Store the archive generation for each new investigation (§3.1.1, §3.1.2) |
| `0020_retired_archive_generations.sql` | Keep retired archive generations available for cleanup (§3.1) |
| `0021_investigation_purging_status.sql` | Add the `purging` status so an interrupted purge cannot be sealed or written (§3.1) |
| `0022_workflow_key_handoffs.sql` | Per-job salt that makes the Workflow key handoff dead after job end, seal and purge (#379) |
| `0023_attribution_run_idempotency.sql` | `job_id`, `pair_key` and a unique key so a replayed Workflow pair writes nothing (#379) |
| `0024_extractor_run_step_key.sql` | `step_key` and a unique key so a replayed ingest Workflow step finds its extractor run (#379) |
| `0025_investigation_sealed_manifest_hash.sql` | `sealed_manifest_sha256`: the manifest hash at seal, kept in MySQL so the Worker never signs a changed manifest (#511) |
| `0026_attribution_job_plan.sql` | `plan_sha256`: digest of the pair plan of an attribution Workflow job, so a changed account set or manifest stops the job (#528) |
| `0027_extractor_run_attempts.sql` | `attempt` in the unique key, so each try of a replayed ingest Workflow step keeps its own extractor run (#543) |
| `0028_pair_feature_input_state.sql` | `input_state` on `pair_features`: the run state of the input rows when a pair value was written (#546) |

Pause seed writes before applying migration 0015 so new duplicate rows
cannot arrive between cleanup and index creation. Apply it before deploying
the version that uses the new active seed constraint.

Apply migration 0016 before updating the Worker and the optional ingest
executor. Pause ingest and attribution during this update. Resume after
all feature writers and readers use the new version.

Apply migration 0017 before deploying workers and containers that write job
heartbeats. Apply migration 0018 before updating the Worker and ingest
container to link extractor runs. Enable the recovery trigger after updating
the executors.

Apply migration 0019 before updating the Worker that creates investigations.
The new column allows NULL for investigations created before this update.
Apply migration 0020 before deploying the Worker that records archive
generations during purge.

Apply migration 0022 before deploying the Worker that creates Workflow key
handoffs. It adds a table only; the previous Worker ignores it. Purge deletes
from the table, so deploy the Worker that knows it after the migration, never before.

Apply migration 0026 before deploying the Worker that binds attribution jobs to
their pair plan. The previous Worker ignores the column.

Apply migration 0027 before deploying the Worker that writes one extractor run
for each attempt. The previous Worker runs on the new schema; its rows get
attempt 1.

Apply migration 0028 before deploying the Worker that records the input state of
pair values. The previous Worker runs on the new schema; its pair rows have no
record.

For an existing database, run `node scripts/apply-mysql-migrations.mjs`
with `MYSQL_URL` set, or apply the pending migrations in order:

```bash
mysql -h HOST -u USER -p common_thread < mysql-migrations/0007_control_and_confidence.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0008_investigation_access_token.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0009_attribution_jobs.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0010_attribution_reproducibility.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0011_same_identifier_cross_platform_pairs.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0012_widen_feature_value_columns.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0013_investigation_encryption.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0014_platformed_event_signal_lookup.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0015_unique_active_seed_accounts.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0016_superseded_feature_rows.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0017_job_heartbeats.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0018_extractor_run_ingest_jobs.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0019_investigation_archive_generation.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0020_retired_archive_generations.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0021_investigation_purging_status.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0022_workflow_key_handoffs.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0023_attribution_run_idempotency.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0024_extractor_run_step_key.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0025_investigation_sealed_manifest_hash.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0026_attribution_job_plan.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0027_extractor_run_attempts.sql
mysql -h HOST -u USER -p common_thread < mysql-migrations/0028_pair_feature_input_state.sql
```

Verify:

```bash
mysql -h HOST -u USER -p common_thread -e "SELECT value FROM schema_metadata WHERE \`key\` = 'schema_version';"
```
