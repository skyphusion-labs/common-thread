# Changelog

## Unreleased

## v0.9.3

Apply migration 0028 before you deploy the Worker, and deploy only when no ingest
job is queued or running (`docs/DEPLOYMENT.md`).

- A stored, returned or signed reason text is now fixed text and a code from a
  closed list (#537). Before, it could hold part of a model response, a parser
  message, gateway text or a field of a signature record. `GET /verify` and the
  packet show a signer id only if it has the permitted length and characters.
  The packet shows a signed time only if it is ISO 8601 with a zone.
  Old runs and signed packets are not rewritten (`docs/API.md`).
- A seed write reads the investigation row with `FOR SHARE` (#540). Before, at
  `READ COMMITTED` it could write after a seal.
- A failed start of an ingest Workflow no longer fails a queued job that an
  executor owns (#540).
- An ingest that registers seeds which are already active sends no insert for
  them (#574). Before, two such ingests of different investigations could
  deadlock in MySQL, and one answered `503` `busy_retry`.
- The stated table collation is `utf8mb4_0900_ai_ci` (#536). The schema, the
  schema script, the setup guide and the Compose file now name it. An existing
  database keeps its collation. The migration script reports another collation,
  changes nothing and continues. `docs/DEPLOYMENT.md` says what differs on
  `utf8mb4_unicode_ci` and how to read the collation back.
- An inline ingest answers `503` `busy_retry` after a MySQL lock wait timeout or
  a deadlock (#548). Before, it answered `500`. Parts of the ingest can be
  stored, and a retry is a new job (`docs/API.md`). The two seed write routes
  answer the same code, and store nothing.
- The stalled job recovery tries each stale job of a batch and then throws the
  first error. Before, a job that failed on every run kept the later jobs from
  being handled (#559).
- The recovery sweep logs a count, with no ids, when a batch of stale jobs or
  of key salts is full (#559).
- The extractor run reconcile updates its runs by primary key. With few runs in
  the table, it could scan the whole key, lock live runs and stop new ones
  (#555).
- A seal deletes the key salts after it reads the manifest. Before, the delete
  could lock a gap during the read, and a new salt of another investigation
  waited (#555).
- A run completion names at most 1,000 unread accounts in one statement. Before,
  a very long list made a statement that MySQL refused, and each retry failed in
  the same way (#553).
- A value from an extractor run that did not end clean is no longer shown as
  `sufficient` (#546). Before, a stored `sufficient` flag hid a failed run, and
  a pair value did not record the state of its inputs. Each pair row now records
  `clean`, `input_not_clean` or `context_not_clean`. Attribution, the feature
  API and the evidence packet appendix use one rule.
- Cost: a pair row written before this version has no record and is shown as
  degraded until the pair extractors run again. A sealed investigation cannot
  run them, so its pair signals stay degraded in each new attribution run.
  Stored attribution runs and signed evidence packets do not change.
- The feature API returns `extractor_run_state`, `extractor_run_attempt` and, on
  pair features, `input_state`. `confidence_flag` can now be `degraded`.
- A control comparison entry carries the state of the control row, and
  `control_rows_absent` lists the control rows that do not exist.
- A control comparison now finds a stored control row in all account orders
  (#546). Before, with some mixed-case names, or two accounts on different
  platforms, it did not find the row and left the comparison out.
- One identifier on two platforms is two accounts in the pair extractors (#561):
  the engagement pair runner, the background novelty extractor and the control
  flags of both pair runners. Before, they used the identifier only.
- The extractor versions did not change. A new version does not supersede the
  rows of an earlier one (paper section 6.1.2), so old and new rows would both
  stay active. Run the pair extractors again to replace rows that were computed
  from merged accounts. A value that the new code no longer produces is not
  superseded and stays active.

## v0.9.2

Apply migration 0027 before you deploy the Worker, and deploy only when no ingest
job is queued or running (`docs/DEPLOYMENT.md`).

- The stalled job recovery sweep updates each stale job by its primary key
  (#549). Before, its job updates could wait for a locked job that was not
  stale, and new jobs could wait behind them.
- The recovery sweep deletes Workflow key salts without a lock on a job row
  (#555). Before, one statement locked salt rows and then job rows. It waited for
  a locked live job that had a salt, and it could deadlock with a job that
  completed. Now it reads the job ids without row locks, checks each salt again
  and deletes it by its primary key. One run deletes at most 100 salts of each
  kind, oldest first. Later runs take the rest. A failed delete of one salt
  does not stop the deletes of the others.
- Attribution reads the basis statements, the time bounds, the control flags,
  the language profile and the account sample sizes in one database transaction
  (#544). The last step reads the run list, the control flags and the language
  profile in one transaction. A plain read can come from the Hyperdrive cache.
  A change after these reads and before a later write is still possible. The
  signals of each pair and the control comparison are still read with plain
  reads.
- Each try of an ingest Workflow step has its own extractor run row (#543,
  #539). Before, a retry reset the row of the first try and superseded its
  feature rows at once, so a retry that then failed left fewer active rows than
  before it. Now the retry adds a run row with the next `attempt` number and
  changes no feature row when it starts. An earlier feature row stays active until
  the retry writes the same feature, or ends as `completed` or `partial`. One
  transaction sets that status and supersedes the earlier rows that are left. A
  retry that ends as `failed` supersedes only the features it wrote.
  - A feature write is refused when its extractor run is not `running`. A run
    cannot end as `completed` or `partial` when the run, its ingest job or its
    investigation is no longer active.
  - A retry that ends `partial` keeps the rows that are left of each account with an
    artifact it could not read. The message of the run states how many rows.
  - The response latency pass now ends `partial` when an artifact is missing.
    Before, it skipped the artifact and ended `completed`. Its input count is now
    the number of artifacts it read, not the number of manifest entries.
- An inline ingest whose manifest write passes its time limit now answers `503`
  `busy_retry` with `Retry-After`, not `500` (#543). Part of the ingest can be
  stored; read `docs/API.md` (Ingest) before you retry.

## v0.9.1

Apply migration 0026 before you deploy the Worker (`docs/DEPLOYMENT.md`).

- An attribution Workflow job is bound to the pairs and the manifest it was
  planned on (#528). The `plan` step stores a digest on the job row
  (`attribution_jobs.plan_sha256`, migration 0026). Each batch and the last step
  compute it again and stop the job if the account set or the manifest changed.
  A job that was planned before the upgrade has no stored plan. It ends as
  `failed`, the rows it already wrote stay, and you start attribution again. A
  job whose stored options cannot be read is now refused; before, it ran on
  every seed account.
- Each write of a Workflow to a job row names the job, its investigation, its
  status and its executor (#528). A job that completes changes its status and
  deletes its key salt in one transaction. The recovery sweep runs every
  statement even when an earlier one fails, so a failed update cannot keep the
  key salt of an ended job.
- Attribution reads its pair list, and the run list and control accounts for the
  final cluster composition, inside a transaction, so these reads cannot come
  from the Hyperdrive cache (#528).
- The database must run at the isolation level `REPEATABLE READ`, the MySQL
  default (#528). `docs/ENCRYPTION-AT-REST.md` says why.
- A failed extractor run stores a fixed message with an error code (#529).
  Before, it stored the text of the error, which could hold collected values.
- The batches that write account and pair features now also have a limit on
  provenance rows (#529). A feature row with more than the limit is written
  alone. In these batches, two account identifiers that the database collation
  finds equal (for example, a difference in case only) are one account. The
  later row supersedes the earlier one, and nothing is deleted.
- `DELETE /investigations/:id` answers `409` with the code
  `purge_manifest_conflict` when a manifest record blocks the purge (#529).
  Before, it answered `500`. The runbook is in `docs/DEPLOYMENT.md`.
  A purge also deletes the Workflow key salts of the investigation in its first
  step, so they are gone even when a later step fails.
- Dependency updates (#526, #527).
- The PDF renderer writes its temporary files in a private `mkdtemp` directory,
  and the Twitter scrape test reads each fixture once (#530).
- Test suites that never decode an image now load without the Rust image
  decoder build (#518). Before, any suite that reached `image-decode.ts`
  (the signing suite, through the Worker entrypoint) failed to load in a checkout
  with no `target/` wasm. When the build is absent and `CI` is unset,
  `vitest.config.mts` aliases `#image-decoder-wasm` to an inert stand-in, and
  the decoder suites fail at the first decode. CI builds the decoder first and
  refuses to start without it.
- The account, event and response-latency extractor runners now read the
  manifest object once (#517). The stored `manifest_hash_at_run` is the hash
  of the bytes whose entries the run extracted, so an append between two reads
  can no longer leave a hash that names a state the run did not read.
  `ManifestStore.snapshot()` takes an optional entry filter.

## v0.9.0

- Store stylometric and temporal feature confidence by sample size (#510).
  Before, only `post_count` and `token_count` were downgraded for a small
  sample, so 54 of 57 rows from a 3 post, 252 word sample read `sufficient`.
  Now a stylometric feature is `sufficient` at 3000 tokens or more, `marginal`
  from 1000, and `insufficient` below that. A temporal feature is `sufficient`
  at 24 posts and a 14 day span, `marginal` at 12 posts and 7 days, and
  `insufficient` below either. Pair features in those two categories take the
  lowest flag of the account features they read. The paper (section 6.4.1)
  gives no exact numbers, only "thousands of words" and "dozens to hundreds of
  posts across weeks"; the floors are a conservative reading of those words
  (`implementation/extractors/confidence.ts`). The reasoner reads `marginal` and
  `insufficient` as `degraded`, so a thin sample now reads as degraded. The
  cap is applied when flags are read (the reasoner, `GET` features, and the
  evidence packet appendix), from the account's stored `token_count`,
  `post_count` and `active_span_days`, so it covers every extractor and rows
  stored before this change, with no re-run. A stylometric or temporal feature
  of an account with no stored sample size reads `marginal`, not `sufficient`.
- `GET /verify` and both evidence-packet builders now read the manifest
  object once per decision (#514). The hash, the signature check, the seal
  match and the packet entries all come from that one read, so a writer who
  changes the object between reads cannot pair a valid reading with other
  entries.
- Sign the manifest when an investigation is sealed, with `SIGNER_PRIVATE_KEY`
  and `SIGNER_ID` (#511). A repeat seal, or a packet built for a sealed
  investigation, signs if no valid signature by that key covers the manifest.
  `GET /verify` then reads `allValid: true`. With no key set, nothing is
  written and `allValid` stays `false`. The seal response carries
  `manifest_signature`. `GET /verify` and packets count a record only if the
  manifest hash equals the hash stored at seal, and (when a key is known) it is
  by `SIGNER_PRIVATE_KEY`'s key, else `SIGNER_PUBLIC_KEY`. Seal stores the manifest hash in MySQL, and the Worker
  signs only a manifest that still has that hash (`manifest_changed`
  otherwise). `GET /verify` counts only records by the deployment key and
  reports `keyChecked` and `untrustedSignatures`. **Apply migration 0025 before
  you deploy the Worker.** A row sealed earlier needs one repeat seal to store
  its hash.
- Read numeric `HOSTED_MAINTENANCE` values in the API Worker the same way as in
  the web Worker (#468). Since v0.8.0, self-host deployments that set
  `ENVIRONMENT = "production"` must set `HOSTED_MAINTENANCE = "0"` on both
  Workers to enable investigation creation. An unset flag blocks creation.
- Import a completed Apify run beside JSON upload (#493). The supported Actors
  are in `docs/APIFY-ACTOR-COVERAGE.md`. The X Actors are not supported:
  import refuses them with `apify_x_not_supported` (#509). Import refuses a run
  whose input has login material (`apify_logged_in_run`) or whose input it
  cannot read (`apify_input_unverifiable`) (#509). `trudax/reddit-scraper-lite`
  is removed, because it needs a session token for user profiles (#513).
- Add the platform terms and policy notes for Apify import in
  `docs/APIFY-PLATFORM-POLICY.md` (#502, #508). They are not legal advice.
- Offer Claude and OpenAI for attribution (#497). `npm run dev:web` starts the
  Web Worker and the API Worker together.
- Decode Twitter ingest images with the bounded Wasm decoder by default (#491).
  Image pHash values are now fixed point and have a `v2:` prefix.
- `web/wrangler.toml.example` sets `invocation_logs = false`, so OAuth callback
  codes stay out of invocation logs. Copy this line into your web config.
- Deploy jobs run `npm ci --ignore-scripts` (#490). One parsed policy test now
  checks `deploy.yml` (#504, #507).
- Docs and two UI strings now claim only what the code enforces (#503, #506).
- Migration 0025. Apply it before you deploy the Worker. See
  `docs/DEPLOYMENT.md` ("Manifest hash at seal").

## v0.8.1

- Refuse a production deploy whose web or backend wrangler config does not set
  `ENVIRONMENT = "production"` exactly under `[env.production.vars]` (#475,
  #487). The web Worker keeps Create disabled unless `HOSTED_MAINTENANCE` is
  `"0"` only when `ENVIRONMENT` is exactly `"production"`, so a config without
  the line would open Create by accident. The check fails closed on TOML shapes
  it does not parse: multi-line strings, brace lines in the target table,
  malformed or escaped table headers, and array-of-tables headers named `env` or
  `env.<name>`.
- Document that the production deploy token needs account-level Workers Scripts
  Write, because the Workflows API refuses per-script grants (#483, #485).
- No migrations in this release.

## v0.8.0

- Run ingest as a Cloudflare Workflow (`IngestWorkflow`) instead of the ingest
  container (#379, part 2 of 2). Add an idempotency key to manifest appends, so a
  retried step cannot write a duplicate manifest line; key extractor runs by
  (job, step) so a replay skips or supersedes them (migration 0024). Remove the
  ingest container, its VPC dispatch, the remote manifest append route,
  `INGEST_SECRET`, `INGEST_WORKER_URL`, `PUBLIC_API_BASE_URL` and the ingest image
  workflow. Apply migration 0024 before deploying the Worker, and bind
  `INGEST_WORKFLOW` with `MANIFEST_COORDINATOR`.
- Run server-key attribution as a Cloudflare Workflow (`AttributionWorkflow`)
  instead of the attribution container (#379, part 1 of 2). BYOK stays inline.
  Remove the attribution container, its VPC dispatch and `ATTRIBUTION_SECRET`.
  Add a unique key on (job, pair, manifest hash) so a replayed pair writes
  nothing (migration 0023). The recovery Cron Trigger is now required with the
  Workflow binding. Apply migrations 0022 and 0023 before deploying the Worker.
- Seal running Workflow jobs with a sealed key handoff. The handoff stays in
  Workflow instance state for the job's lifetime and is dead after the job ends,
  at seal and at purge (#379 key handoff, #478, migration 0022). Set
  `WORKFLOW_HANDOFF_SECRET` (32 or more characters) before any encrypted job
  runs.
- Order manifest append, seal and purge across MySQL, R2 and the manifest
  coordinator. Add a `purging` investigation status so purge is no longer
  check-then-act, and make running jobs re-check the seal (#376, #474, migration
  0021).
- Batch feature and provenance writes and use one MySQL connection per
  extractor call, not one per statement (#378, #477).
- Select the bounded zune image decoder for Workers and Node and record the
  decision (#440, #472).
- Recover stale ingest and attribution jobs with heartbeats, and reconcile
  extractor runs after an ingest failure (#431, #436, migrations 0017 and
  0018).
- Assign an archive generation to each new investigation, and keep retired
  generations when an investigation is purged (#445, #449, migrations 0019 and
  0020).
- Bind job and investigation writes to the authorization that started them.
  Check the running ingest job before writing artifacts, seeds and features,
  guard encrypted artifact writes, and recheck the capability under the purge
  lock (#437, #453, #454, #456, #459, #461, #463).
- Bound image dimensions before decoding, and apply the timeout to the full
  image download (#435, #452).
- Inspect completed Apify runs (#434). Typecheck the container entry points in
  CI (#433).
- Make the hosted runtime fail closed when `HOSTED_MAINTENANCE` is unset or
  unknown in production. Test that Cloudflare secrets stay in deploy step env.
  Record the production token scope and the `production-maintenance` reviewer
  gate (#398, #471, #476).

Apply migrations 0017 to 0024 to existing MySQL databases before you deploy
the Worker. Set `MYSQL_URL` and run `node scripts/apply-mysql-migrations.mjs`.
The previous Worker ignores the new tables and columns.

Deploy order for the Workflow jobs:

1. Apply migrations 0017 to 0024.
2. Set `WORKFLOW_HANDOFF_SECRET` (32 or more characters) before any encrypted
   job runs.
3. Deploy the Worker with `INGEST_WORKFLOW`, `ATTRIBUTION_WORKFLOW` and
   `MANIFEST_COORDINATOR` bound. Keep the recovery Cron Trigger. Workflow jobs
   need it.
4. Then remove `VPC_INGEST`, `VPC_ATTRIBUTION`, `INGEST_WORKER_URL`,
   `ATTRIBUTION_WORKER_URL` and `PUBLIC_API_BASE_URL` from the configuration,
   and `INGEST_SECRET` and `ATTRIBUTION_SECRET` from `wrangler secret`.
   `VPC_PDF` stays.

The ingest and attribution containers are gone. This release publishes no
ingest or attribution image. See `docs/DEPLOYMENT.md`.

## v0.7.0

- Preserve superseded feature rows for citations. Replace features and provenance
  in one transaction. List missing citations in evidence packets (#403, #423).
- Keep separate engagement events with the same timestamp. Scope attribution
  signals by platform and account. Enforce unique active seeds and validate
  seed platforms (#404, #405, #410, #412).
- Enforce the investigation seal at purge, feature write, and attribution write
  time. Guard job state changes and record failures (#406, #407, #414, #416,
  #422).
- Apply the same 8 MiB request body limit in the API and web proxy. Allow browser
  metadata PATCH requests through CORS (#402, #413).
- Mark older inferred Twitter deletion events as unverified. Exclude them from
  new attribution. Report image decode coverage and the number skipped by the
  download cap (#417, #420).
- Share the ingest pipeline and extractor selection across platforms. Batch pair
  provenance reads (#419, #421).
- Require environment approval for active hosted deployments and isolate operator
  deployment credentials (#401).
- Return a general error message when PDF rendering fails.

Apply migration 0016 to existing MySQL databases before deploying the updated
API Worker or starting updated ingest and attribution containers. Set
`MYSQL_URL` and run `node scripts/apply-mysql-migrations.mjs` on the database.

## v0.6.0

- Add explicit production launch modes for the API and web Workers. Maintenance
  is the default and pauses new investigations. Both modes require BYOK for
  public attribution.
- Keep operator dispatches separate from production. Require a SemVer release
  tag for production and keep driver details out of manifest write errors.
- Reject uploads with a detected foreign platform on named Apify ingest routes.
  Add Bluesky pipeline coverage and check that listed test files exist.
- Encrypt archived artifacts for encrypted investigations. Keep older plaintext
  artifacts readable.
- Document PlanetScale MySQL via Hyperdrive and add private vulnerability
  reporting instructions.
- Limit attribution attempts (#324), apply the pair cap after resolving the
  account filter (#325), and accept the documented Anthropic gateway host
  (#337).
- Update sharp (GHSA-rgj7-g3m4-5g8c, #312 and #341), zod
  (GHSA-mrhx-c7xc-m3w5, #350), and ws (GHSA-37g9-w4hg-h9qr, #368).
- Draft hosted terms and privacy disclosures (#319 and #320), then update the
  policy docs to reflect the end of hosting (#349 and #352).
- Use npm trusted publishing for the verifier (#334), add the Hyperdrive ingest
  benchmark (#369), and add the contributor guide in `AGENTS.md` (#363).

The hosted instance stays paused for this release. Issue #395 tracks the
terms and privacy updates before public creation resumes.

The `v0.6.0` tag deploys the Workers and publishes container images. Fleet
container rollout remains paused until a host and dispatch handler are restored.

## v0.5.0

MINOR (attribution-ready Apify ingest for five more platforms + audit fixes):

- **Bluesky, Mastodon, TikTok, YouTube, Facebook (#272-#276):** ingest + schema-parallel stylometric/temporal extractors. Facebook is cookie-free public pages only. Auto-detect splits mixed uploads; unsupported hosts stay `400 unsupported_export`.
- **Adverse audit close-out (#277-#283 / #284-#290):** Twitter image fetch allowlist; capability tokens out of query/share URLs; DELETE asserts active before archive purge; host-strict platform detect + Twitter split; nested ingest item/depth/body caps; seal-gated PATCH metadata and internal manifest append; investigation-id allowlist, CORS `X-CF-AIG-Token`, sanitized job errors, 401 existence oracle, create-rate cap.

Tag-gated prod deploy: `v0.5.0` (Workers + GHCR image push/roll on `v*`).

## v0.4.0

MINOR (Instagram + Reddit Apify ingest on the hosted path):

- **Multi-platform ingest (#267):** `POST /ingest/apify` auto-detects Twitter/X, Instagram, and Reddit (mixed uploads split). Dedicated `/apify-instagram` and `/apify-reddit` routes; VPC ingest container follows `provider`. Official Apify Instagram JSON and `trudax/reddit-scraper-lite` rows (normalized to `created_utc`) run the existing stylometric / temporal / Reddit account-metadata extractors.
- **Unsupported platforms stay closed (#270):** Facebook, Bluesky, TikTok, YouTube, and Mastodon hosts (plus `at://` URIs) return `400 unsupported_export` instead of falling into the Twitter pipeline.
- **Estate coverage:** `code-coverage.yml` materializes `wrangler.toml.example` so the required coverage check can run on PRs (gitignored wrangler.toml).
- **Publication pre-submit (#268):** `paper/00-front-matter.md`; Argamon 2009 and Hui 2019 confirmed; remaining `[verify]` flags retained for the reviewer pass.

Tag-gated prod deploy: `v0.4.0` (Workers + GHCR image push/roll on `v*`).

## v0.3.0

MINOR (visitor BYOK + encrypted VPC key-on-dispatch):

- **Visitor CF AIG BYOK (#249 / #187):** public attribution accepts an AI Gateway Run token (`X-CF-AIG-Token` / `cfAigToken`) with gateway URL, or an Anthropic key; web Setup forwards the token; `PUBLIC_BYOK_ONLY` fail-closed.
- **VPC key-on-dispatch (#246 / #250 / #251):** encrypted investigations may ingest (and attribute when async) via fleet containers. Worker seals the investigation key under `INGEST_SECRET` / `ATTRIBUTION_SECRET` for the handoff only; jobs tables never store key material. #251 fixes a container bug that stripped handoff material before `processJob`.
- **Deploy hygiene (#248):** prod tag filter is SemVer-only (`v[0-9]*`); tag deploy fails closed without `PUBLIC_BYOK_ONLY=1` in wrangler escrow.
- **Live smoke (2026-08-04):** encrypted inv → VPC ingest 202 → job completed on `json-ingest` → attribute via `…/skyphusion-llm/anthropic` BYOK → packet 200.

Tag-gated prod deploy: `v0.3.0` (Workers + GHCR image push/roll on `v*`).

## v0.2.0

MINOR (public-host hardening + §3.5 scope expansion):

- **Resource caps (#189 / #243):** hard limits on seed count, ingest items, and attribution pair fan-out (`MAX_SEED_ACCOUNTS` / `MAX_INGEST_ITEMS` / `MAX_ATTRIBUTION_PAIRS`).
- **Encryption at rest (#228 / #244):** feature values, basis statements, event data, and metadata encrypted under the investigation key (in addition to attribution conclusions). Encrypted investigations force inline ingest (fail closed if key missing).
- **PUBLIC_BYOK_ONLY web parity (#201 / #241):** UI accepts `"1"` or `"true"`.
- **Host-posture docs (#187 / #242):** retention/DELETE/R2, WAF path, PUBLIC-RELEASE updates.
- **Transport:** non-retryable HTTP 4xx from AI Gateway no longer re-enter `callLLM` backoff (isolation test flake).
- **Ops (out of band):** WAF/rate-limit applied on skyphusion.org (2026-08-04); `@skyphusion/common-thread-verify@0.1.0` published (`verify-v0.1.0`).

Tag-gated prod deploy: `v0.2.0`.

## v0.1.2

PATCH: dependency and security/CI updates on main since v0.1.1. Tag-gated prod deploy. **workers_dev:** closed 2026-08-04 (#234 + crew-secrets escrow + redeploy); no longer a deploy blocker.

## v0.1.1

Release sync bump (2026-07-21). No functional changes in this tag.

