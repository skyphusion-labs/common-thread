# Encryption at rest (§3.5)

How Common Thread encrypts the sensitive analytic payload of an investigation in
the database, and the exact boundary of what that protects. This is the
implementation contract for paper §3.5; read them together.

## Threat model

- **Protects against:** exfiltration of data at rest (a dump of the MySQL
  database, or a copy of the R2 archive). The encrypted columns and the
  archive objects yield ciphertext. The store has no key to decrypt them.
- **Does NOT protect against:** a compromise of the running Worker/container
  while a request holds the derived key in memory; the structural metadata that
  stays plaintext by design (which public accounts were examined, the coarse
  confidence band, timestamps). The object key still contains the plaintext
  SHA-256, so a host can test whether a known artifact was stored. The stored
  bytes cannot be read without the token.
- **No recovery.** The investigation access token is the only key material.
  Losing it makes an encrypted investigation permanently unreadable. There is no
  operator escrow. An operator who needs recovery must escrow the token out of
  band (and thereby weakens the "only the secret decrypts" property).

## The single secret, two derivations

Every investigation is created with one unguessable capability token
(`ct_...`, 256 bits), returned once and never stored. It is used two ways under
domain-separated derivations:

| Purpose | Derivation | Stored |
|---------|-----------|--------|
| Authorization | `SHA-256(token)` -> `investigations.access_token_hash` | yes (one-way hash) |
| Encryption | `HKDF-SHA256(ikm=token, salt=investigation_id, info="ct/inv-enc/v1")` -> AES-256-GCM key | no (in-memory, per request; a sealed copy rides a Workflow job, see below) |

Because the encryption key is derived, never stored, the store holds only
ciphertext plus the authorization hash. Neither reveals the token.

Code: `implementation/crypto/investigation-key.ts`.

## Cell format

An encrypted cell is a self-describing string:

```
enc:1:<base64url( nonce[12] || AES-256-GCM ciphertext || tag[16] )>
```

- Fresh random 96-bit nonce per cell (so identical plaintext differs).
- **AAD binds a cell to its logical location** (`"<investigation_id>|<column>"`),
  so a dumped cell cannot be relocated to another column or investigation and
  still decrypt.
- `isEncryptedCell()` distinguishes an encrypted cell from legacy plaintext by
  the `enc:1:` prefix, so readers are tolerant of mixed-vintage rows.

## Archive objects

Artifact bytes are encrypted with the same investigation key before the R2
put. Code: `implementation/archive/encryption.ts` and `ArchiveStore`.

- The content address is still the SHA-256 of the plaintext (§3.1). `put`
  still uses a conditional `onlyIf` write. A failed put does not leave a
  partial object as the artifact.
- The stored key is `investigations/{id}/artifacts/sha256/...`. Two
  investigations do not share one object, because their keys differ.
- The envelope is `ctae1 || nonce[12] || AES-256-GCM`. AAD binds the
  investigation id, the plaintext hash, and the extension.
- A legacy plaintext object at the old `sha256/` path still reads. New writes
  for an investigation that presents the key are ciphertext.
- A read without the key does not return the ciphertext. It reports the
  object as absent on the legacy path.
- A read that finds an encrypted object and cannot decrypt it throws. It
  does not treat that object as missing.
- Manifest lines are `enc:1:` cells under the same key. `manifestHash()` and
  the signature cover the stored bytes, which are the ciphertext lines. Only a
  party that can read the stored bytes can check that hash. `GET /manifest`
  returns decrypted entries, so it is not enough alone; tying the signature to
  the content needs the access token.
- Delete removes `investigations/{id}/artifacts/` when the bucket can list
  that prefix. Legacy `sha256/` blobs stay, because an older investigation
  may still reference them.
- The replica bucket, when dual-write is on, receives the same ciphertext.
  Delete lists the primary and removes each key from both buckets.

## What is encrypted (this release)

- **Attribution conclusion:** `attribution_runs.output_json` and
  `attribution_runs.output_summary` (#227).
- **Evidence table + basis (#228):** `account_features` / `pair_features` value
  columns (via typed envelope in `feature_value_text`),
  `event_features.event_data_json`, `seed_accounts.basis_statement` and
  `removed_reason`, `investigations.metadata_json`.

A database dump no longer yields reconstructable reasoning inputs or the written
conclusion without the investigation access token.

Structural columns stay plaintext by design and remain indexed/queryable:
account identifiers (public handles), platforms, `confidence_band`, timestamps,
counts, model/extractor names, manifest hashes.

Pack/read seam: `implementation/crypto/feature-cells.ts`.

## Lifecycle

- **Creation** (`POST /investigations`): every new investigation is encrypted.
  The create path derives the key, stamps `crypto_version='v1'`, and stores a
  `key_check` (a fixed sentinel encrypted under the key) for fail-fast
  verification that a presented token derives the right key.
- **Request handling:** on any authorized route, once the token is validated
  against the auth hash, the Worker re-derives the in-memory key
  (`resolveEncKey` in `workers/index.ts`) and threads it to the compute path.
- **Attribution write:** `runAttribution({..., encKey})` encrypts the output
  before the `attribution_runs` INSERT.
- **Reads:** `getAttributionRun` / `listAttributionRuns` and the evidence-packet
  builders decrypt with the key; the PDF path renders already-decrypted HTML in
  the container, so the key never leaves the Worker.
- **Key handoff to a background job (#246, replaced in #379):** an encrypted
  investigation's background work (ingest and server-key attribution) runs as a
  Cloudflare Workflow. The key does not go to a container any more. It goes into
  the instance params as a sealed blob that dies with the job: see "Workflow key
  handoff" below. The earlier VPC key-on-dispatch (`inv-enc-handoff:v1`, wrapped
  under `INGEST_SECRET`) and the ingest container were removed in PR B2. The
  request-scoped `CryptoKey` in the Worker stays **non-extractable**; only a
  temporary extractable derivation exists inside the export helper. **Fail
  closed:** `crypto_version` set with no sealed material refuses the job. BYOK AI
  credentials still never leave the Worker. Encrypted-cell reads throw on
  missing/wrong key (never return `enc:1:` ciphertext to callers or the LLM).

## Workflow key handoff (#379)

A Cloudflare Workflow instance keeps its params after the job ends, for a
retention period set by the platform. So the key cannot go into Workflow state
under a static Worker secret: the blob would stay openable for as long as the
state is retained. The Workflow handoff (`implementation/crypto/workflow-handoff.ts`)
makes the blob die with the job:

- Wrapping key: `HKDF-SHA256(ikm=WORKFLOW_HANDOFF_SECRET, salt=<per-job random
  32 bytes>, info="ct/workflow-handoff-wrap/v1|<kind>")`. A dedicated secret and
  a new HKDF label, separate from the retired VPC handoff label. The secret
  must be at least 32 characters.
- Blob: `wf-key-handoff:v1:<base64url(nonce || AES-GCM(key))>`. The AAD is
  `["ct/workflow-handoff/v1", investigationId, jobId, kind]`, where `kind` is
  `ingest` or `attribution`. A blob from job A does not open in job B of the same
  investigation, and an ingest blob does not open as attribution.
- Per-job salt: the random salt is stored only in `workflow_key_handoffs`
  (MySQL, migration 0022). The row holds a salt, never the key or a token. The
  blob goes into Workflow params.
- Death of the blob: the row is deleted when the job completes or fails, when the
  investigation is sealed (same transaction as the seal), when it is purged, and
  by the recovery sweep for a job that ended on another path. After the delete,
  the blob plus every Worker secret cannot give the key. Before the delete, an
  open is still refused unless the row exists, the job of that kind is queued or
  running, and the investigation is active. This check reads the origin: the
  open runs its SELECT inside a transaction (Hyperdrive never caches a query in
  an explicit transaction), and `openWorkflowKeyHandoff` accepts only a client
  that can open one. A plain SELECT could be served from the Hyperdrive query
  cache for its TTL after the job ended, so "dead even before the delete lands"
  holds only because of this transactional read. The same is true of any other
  read path: if one ever returned `job_salt` through a plain SELECT, a cached
  salt could stay in Hyperdrive for the cache TTL after the delete. No other
  path reads `job_salt` today. Keep it so.
- Create gate: `createWorkflowKeyHandoff` inserts only if the investigation is
  active and the job (of that kind) is queued or running, and the SELECT takes a
  shared lock on the investigation row
  (`FOR SHARE`). Seal holds that row `FOR UPDATE`, so a create waits for a seal
  and then sees `sealed`, at `REPEATABLE READ` and at `READ COMMITTED`. The gate
  does not depend on the server isolation level.
- Seed writes: the seed insert and the seed soft delete read the investigation
  row with `FOR SHARE`. A seed write waits for a seal, a purge or an attribution
  step that holds the row, and then reads the current status, at
  `REPEATABLE READ` and at `READ COMMITTED`.
- Lock order of the seed writes: the insert locks the investigation row and then
  the seed index. MySQL chooses the order for the soft delete. On MySQL 8.4.13
  it locks the investigation row first and holds no seed lock while it waits
  (read from `performance_schema.data_locks`). The statement does not force that
  order. If a soft delete locks the seed row first, it can deadlock with a purge,
  and with an ingest that registers a new handle at `REPEATABLE READ`. This is
  possible and not shown: two sessions against such an ingest did not deadlock,
  and MySQL 8.0 was not measured. Seal does not lock seed rows. MySQL ends one
  of two deadlocked transactions, and it is safe to send either request again.
  The seed routes answer `503` `busy_retry` in that case. The purge route does
  not yet.
- Isolation level: run the server at `REPEATABLE READ` (the MySQL default). It
  is the level that Common Thread is tested at.

- Liveness: an open refuses a salt row older than 72 hours and a running job
  whose heartbeat is missing or older than 15 minutes. Each step also checks
  the heartbeat in its running-job UPDATE, before it writes the new one, so a
  job that stopped reporting is not brought back by a retry or a restart. The
  recovery sweep deletes the salt of any job that is not queued, of a running
  job with no heartbeat, and of any row older than 72 hours, whatever the job
  says.

What this does not do: while a job runs, a holder of the blob, the Worker
secrets and read access to MySQL can open the key. The seal and purge deletes do
not reach a copy of the database that an attacker took earlier together with the
blob and the secrets. That includes operator backups and binary logs: a backup
or binlog taken while the job ran holds its salt for the backup's retention
period, and the blob in retained Workflow state plus the Worker secrets then
opens the key. Apply the same retention thinking to those copies as to Workflow
state.

## Ingest Workflow (#379, PR B2)

Ingest of an Apify export runs as an instance of `IngestWorkflow`
(`implementation/ingest/workflow.ts`) when `INGEST_WORKFLOW` is bound. Without the
binding it runs inline (local dev). The step module is
`implementation/ingest/workflow-steps.ts`; the operations are in
`workflow-ops.ts`.

Steps: `claim`, `plan`, then per platform `archive <n>:<platform>` and
`extract <n>:<platform>`, then `finish`. A step that fails for good records the
failure and deletes the key salt.

What an ingest instance holds:

| Where | Holds | Never holds |
|---|---|---|
| Params | job id, investigation id, the sealed key blob (encrypted investigations only) | access token, raw key, the export, the export hash, account names |
| Step outputs | platform names, counts, image-decode counters | account names, post text, feature values, manifest lines |
| Step errors | one of a fixed list of constant messages | SQL text, driver errors, values |
| Logs | error codes | the event, params, blob |

Each output is `sensitive: "output"`. The export itself stays in R2 (encrypted
for an encrypted investigation); each step reads it by the hash stored in
`ingest_jobs`, never from the params.

Idempotency (a retried or replayed step writes nothing twice):

- **Manifest:** every append carries a key `<job>:<step>:<SHA-256 of the entry
  identity>`, where the identity is the tool, the source and the image type: the
  key names the entry, not its position. A step may make a different list of
  appends on a later attempt (an image fetch that failed once and then worked),
  so a position would point at another entry. The `ManifestCoordinator` Durable
  Object applies a key once and keeps the artifact hash with it. The dedupe is on
  the key, never on the line bytes, because every encrypted line has a fresh
  nonce. Before it puts an artifact, a replay asks the coordinator whether its
  entry was applied, and if so reuses that artifact: no second object, and the
  hash the job records (`ingest_jobs.manifest_hashes`) is read back from the
  coordinator, so it names the lines the log holds. When two attempts see
  different network answers the first line of an entry stays (its bytes may be
  older than the retry's); an entry only a later attempt could build is added.
  Equality with a clean run holds for the lines that exist, not for what a
  better attempt would have fetched. An object that an attempt put and whose
  append then failed stays in R2 unreferenced. An append that was in flight when
  it failed is settled by comparing the manifest size with the size recorded
  before it. Keys are cleared on seal and
  on purge, so a key is no licence after either, and a later use of the id
  starts clean. Without a coordinator binding the job refuses.
- **MySQL:** seeds are keyed by identity. An extractor run is keyed by
  (job, step, extractor, attempt) (migrations 0024 and 0027): a replay skips a
  completed run. For an unfinished run it marks that attempt `failed` and starts
  a new attempt with its own run row, manifest hash and start time. That start
  changes no feature row. Each row the new attempt writes supersedes the earlier
  row of the same feature, and the transaction that ends the attempt as
  `completed` or `partial` supersedes what is left of the earlier attempts. So
  after a completed run the active rows equal a clean run. A `partial` run keeps
  the rows that are left for each account with an artifact it could not read, and
  its message states how many. If the job stops first, that last step does not
  occur, and active rows of more than one attempt can stay. Each row names the
  attempt that wrote it. A write through an attempt that ended is refused.
  Superseded rows stay as history (paper §8.1: a replay
  supersedes rows and does not delete them). Purging an investigation deletes its
  rows.
- **R2:** artifacts are content-addressed, so a replayed put writes the same key.

The job's clock is its creation time, fixed at claim, so a replay stamps the
same values. Order at the request and in each step is the same as for
attribution (above): token, seal check, job row, key handoff, then the instance;
each step re-checks the seal, the running job and the heartbeat under the
investigation lock, and each write checks them again in its own transaction.

Instance state: the retention, early-deletion and visibility notes under
"Workflow instance state" below apply unchanged. An ingest instance holds the
same kind of params as an attribution instance, and its blob is dead after the job.

## Attribution Workflow (#379, PR B1)

Server-key attribution (credential source `environment`) runs as an instance of
`AttributionWorkflow` (`implementation/attribution/workflow.ts`), not in a
container. BYOK attribution never creates an instance; it stays inline in the
request, so a visitor's AI key never reaches Workflow params, outputs or logs.

What an instance holds (`implementation/attribution/workflow-steps.ts`):

| Where | Holds | Never holds |
|---|---|---|
| Params | job id, investigation id, the sealed key blob (encrypted investigations only) | access token, raw key, AI key, run options, feature values |
| Step outputs | counts, the manifest hash | account names, feature values, basis text, model output, the plan value (below) |
| Step errors | one of a fixed list of constant messages | SQL text, driver errors, values, ids from errors |
| Logs | error codes | the event, params, blob |

Each output is also marked `sensitive: "output"`, so the platform redacts it in
the dashboard and API. Run options (account filter, seed) stay in
`attribution_jobs.options_json`, as before.

Order at the request: authenticate the token, check the seal, insert the job row
(gated on an active investigation), seal the key for the job (gated again),
and only then create the instance, with the job id as the instance id (server
random). If no key can be sealed for an encrypted investigation, the request is
refused and nothing is created.

Order in each step: lock the investigation row (the seal check), update the job
row (running check and heartbeat), open the key handoff, and write rows, all in
the same transaction as the lock for each write. A refusal (seal, purge, ended
job, dead handoff, missing blob) is not retried and writes nothing. A replayed
pair writes nothing: `attribution_runs` has a unique key on (job, pair, manifest
hash) (migration 0023).

The plan value (#528, migration 0026). The `plan` step stores a SHA-256 over the
job id, the investigation id, the manifest hash and the ordered pair list in
`attribution_jobs.plan_sha256`. It writes it once. Each batch, and `finish` before
each of its two writes, computes the value again from reads inside a transaction
and refuses on a difference. The digest has no key, so a person who guesses an
account set could confirm the guess with it. For that reason it stays on the job
row, which purge deletes. It is never in params, a step output or a log, because
the platform keeps those after a purge.

Lock order in a step: investigation row, job row, salt row, evidence rows. The
last transaction of a job (attribution and ingest) changes the job status and
deletes the salt together. `record failure` takes no investigation lock, so a job
of a sealed investigation can still end. The recovery sweep is the exception to
the order: it runs single statements with no transaction around them. A deadlock
or a lock timeout is an ordinary error, and the step runs again.

### Workflow instance state

Source: Cloudflare Workflows
[limits](https://developers.cloudflare.com/workflows/reference/limits/) and
[Workers API](https://developers.cloudflare.com/workflows/build/workers-api/),
read 2026-12-11.

- Retention: instance state and logs are kept 3 days on Workers Free, and 7 days
  by default on Workers Paid (configurable up to 30 days).
- Early deletion: the platform documents `WorkflowInstance.delete()` and
  `Workflow.deleteBatch()`, which remove an instance and its stored state. We do
  not delete instances ourselves; the blob is already dead after the job ends.
- Who can read it: the current Cloudflare documentation does not say who can
  read instance params, outputs or errors. We assume every member of the
  Cloudflare account and every API token with Workflows permissions can. The
  design holds under that assumption: params hold ids and a blob that dies with
  the job, outputs and errors hold no feature value, and Conrad ruled on #379
  (2026-12-06) that the sealed blob in instance state for the job's lifetime is
  acceptable.
- The blob in retained state is useless after the job: see "Death of the blob".

### The recovery cron is required

A terminated instance, or a lost Worker, runs no code. The job stays `running`
and its salt stays, so the blob keeps opening, with no time limit. Only
`recoverStalledJobs` (the Cron Trigger) ends that job and deletes the salt, 15
minutes after the last heartbeat. Every step and every pair write beats the
heartbeat. So the Cron Trigger is **required** wherever `ATTRIBUTION_WORKFLOW`
is bound; `wrangler.toml.example` ships it active and a test fails if a scope
binds the Workflow without it.

## Backward compatibility

`crypto_version` NULL means a legacy plaintext investigation (created before
this shipped, e.g. `test-investigation-1`). Its columns are read as-is; no
key is derived. Encryption cannot be applied retroactively because the store
never held the token. Readers handle mixed-vintage rows: a plaintext cell in an
otherwise-encrypted investigation is returned unchanged.

## Schema

Migration `mysql-migrations/0013_investigation_encryption.sql` adds two nullable
columns to `investigations`:

- `crypto_version VARCHAR(16)` -- scheme tag (`v1`) or NULL for legacy plaintext.
- `key_check TEXT` -- sentinel encrypted under the derived key.

No payload column type changes: ciphertext cells are ASCII and fit the existing
`TEXT`/`MEDIUMTEXT` columns. `mysql-schema.sql` declares both columns for fresh
installs (schema_version `0013`).

Apply on the shared DB (reachable only on-box on `damaged`; see the operator
runbook) by piping the migration SQL through `docker exec` into the
`common-thread-db_mysql` container.

## Release status

- **v0.3.0** shipped #246/#250/#251 on Workers + GHCR images (tag-gated roll;
  fleet pin `:e420661` at cut). Live smoke at the time: encrypted inv → VPC ingest
  202 → completed on `json-ingest` → BYOK attribute → packet. (Historical: the
  ingest container was removed in #379, PR B2.)
