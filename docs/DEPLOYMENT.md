# Deployment guide

> Historical: the hosted instance was retired 2026-11-09 (Conrad: completely torn down); `common-thread.skyphusion.org` no longer resolves. Kept as the self-host reference.

Deploy the **backend Worker** (API, extractors, reasoner) and **web Worker**
(browser UI). Each has its own `wrangler.toml`.

## Connect Apify on the Web Worker

**Connect Apify** lets users authorize a completed-run import in Apify. Users
can always select **Use an API token** and enter a scoped token. OAuth uses the
Web Worker's configured backend service binding or HTTPS API URL.

In the Web Worker environment you deploy, set `APIFY_OAUTH_ORIGIN` to its
public HTTPS origin without a trailing slash. Set the Web Worker secret
`APIFY_OAUTH_SESSION_SECRET` to a random 32-byte key encoded as 64 hex
characters. Keep request URL logging disabled for the OAuth callback, including
any external log exporters. In Wrangler, set
`observability.logs.invocation_logs = false` in the effective configuration.

Apify can read the public client metadata at
`<origin>/auth/apify/client.json`. If the origin requires authentication,
allow access to this exact document or set `APIFY_OAUTH_CLIENT_ID` to an
Apify-registered client. Register `<origin>/auth/apify/callback` as its
exact redirect URI. For a registered client that uses client-secret
authentication, set `APIFY_OAUTH_CLIENT_SECRET` as a Web Worker secret.
Use a client that supports the authorization code grant with S256 PKCE
and `client_secret_post` when a secret is required.
[Apify authorization server metadata](https://api.apify.com/.well-known/oauth-authorization-server)

Apify requests `full_api_access`. Common Thread uses it to read the requested
run and its dataset or input record. The access token is encrypted in an
HttpOnly cookie for up to one hour. It is absent from the evidence archive and
Workflow inputs. **Disconnect Apify** clears the connection from this browser.
To revoke the grant at Apify, use Apify's account settings.
[Apify OAuth example](https://docs.apify.com/integrations/power-automate#authenticate-with-oauth-20)

## Prerequisites

- Node.js 18+
- Rustup for the backend image decoder build
- Cloudflare account (Workers, R2, Hyperdrive)
- MySQL 8+ database
- `wrangler login`

```bash
git clone https://github.com/skyphusion-labs/common-thread
cd common-thread
npm install
rustup toolchain install 1.92.0 --profile minimal --target wasm32-unknown-unknown
npm run build:image-decoder
```

## 1. Configuration files

```bash
cp wrangler.toml.example wrangler.toml
cp web/wrangler.toml.example web/wrangler.toml
```

`wrangler.toml` and `web/wrangler.toml` are gitignored. Never commit real
resource IDs or secrets.

## 2. Create Cloudflare resources

**Development**

```bash
MYSQL_URL='mysql://USER:PASS@HOST:3306/common_thread' npm run db:migrate
npm run r2:create
npm run db:hyperdrive:create -- 'mysql://USER:PASS@HOST:3306/common_thread'
```

Paste the printed Hyperdrive `id` into `wrangler.toml` under `[[hyperdrive]]`
`binding = "DB"`. Confirm R2 `bucket_name` is `common-thread-archive` under
`binding = "ARCHIVE"`.

**Production**

```bash
# Apply mysql-schema.sql to production MySQL, then:
npm run r2:create:prod
# Create a separate Hyperdrive config; paste id under [env.production.hyperdrive]
```

> **Workers VPC origin: disable TLS cert verification on the MySQL service.** If the
> production MySQL backend is reached through a Workers VPC service (Type TCP, e.g. host
> `mysql`, port 3306) that Hyperdrive points at, that VPC service's TLS
> certificate-verification mode **must be DISABLED**. Workers VPC defaults to FULL
> verification, which rejects the MySQL container's certificate and breaks the
> Hyperdrive -> MySQL path **silently** (it surfaces only as connection errors at query
> time). Disable verification explicitly on the TCP/MySQL VPC service when you (re)create
> it. The toggle lives on the VPC service, not in the `mysql2` client (`implementation/db.ts`
> sets no `ssl` option). See docs/SETUP.md section 2.

### Table collation

The collation decides which account identifiers are one identity, for seeds and
for features. Common Thread states `utf8mb4_0900_ai_ci` (MySQL 8.0 or later).
It ignores case and accents. A trailing space counts.

`npm run db:migrate` makes a new database with that collation. No table names a
collation, so each table takes the default of its database. An existing database
keeps its own collation. Older setup instructions made `utf8mb4_unicode_ci`.

Read it back (use your database name):

```sql
SELECT 'database' AS kind, SCHEMA_NAME AS name, DEFAULT_COLLATION_NAME AS collation_name
  FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = 'common_thread'
UNION ALL
SELECT 'table', TABLE_NAME, TABLE_COLLATION
  FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = 'common_thread' AND TABLE_TYPE = 'BASE TABLE';
```

Two identity rules are different on `utf8mb4_unicode_ci`:

- A trailing space does not make a second identity. `name` and `name ` are one
  account.
- Characters outside the Basic Multilingual Plane, such as emoji, are all equal.
  Two identifiers that differ only in such characters are one account.

The second rule has a risk. Where a platform permits such characters, the owner
of an account can pick a name that merges with another account. The second seed
collides with the first, the feature rows of one supersede the feature rows of
the other, and a pair of the two on one platform fails the check
`chk_pair_features_order` each time.

`scripts/apply-mysql-migrations.mjs` reports a database or table with another
collation and continues. No script changes the collation of a database. A
conversion is an operator step, and Common Thread has no script for it. Before
you convert, check each primary key and unique key for rows that the new
collation finds equal. A conversion of one table alone can fail, because the
two sides of a foreign key must have the same collation.

## 3. Binding reference

### Backend (`wrangler.toml`)

| Binding | Type | Required | Purpose |
|---------|------|----------|---------|
| `DB` | Hyperdrive | Yes | MySQL (investigations, features, runs) |
| `ARCHIVE` | R2 | Yes | Content-addressed artifact store |
| `INGEST_WORKFLOW` | Workflow | No* | Ingest as a Workflow instance (#379); needs `MANIFEST_COORDINATOR`, the recovery cron, migrations 0022 to 0024 |
| `VPC_PDF` | Workers VPC | No* | PDF/A evidence packets |

\*Required for production-scale Apify ingest (`INGEST_WORKFLOW`) and `?format=pdf` packet export (`VPC_PDF`).
Without the Workflow binding, local/small ingest runs inline in the Worker.

**Vars:** `ENVIRONMENT`, `TRIAGE_MODEL`, `REASONING_MODEL`,
`PDF_WORKER_URL` (when VPC is enabled),
`CORS_ALLOWED_ORIGINS` (comma-separated browser origins; empty blocks direct
browser API use).

**Secrets (backend):**

| Secret | When |
|--------|------|
| `SIGNER_PUBLIC_KEY` | Trusted key for manifest and packet signature checks when `SIGNER_PRIVATE_KEY` is unset (recommended) |
| `SIGNER_PRIVATE_KEY` | In-Worker signing (optional): evidence packets (§8.1.3) and the manifest at seal (§3.1.3); unset = packets unsigned, manifest unsigned. Needs migration 0025 before the Worker deploys |
| `AI_GATEWAY_URL` | Server-side attribution (optional if users BYOK) |
| `ANTHROPIC_API_KEY` | Server-side attribution (optional if users BYOK) |
| `PDF_SECRET` | VPC PDF container (required for `?format=pdf`) |
| `WORKFLOW_HANDOFF_SECRET` | Wraps the investigation key for Workflow params (#379), at least 32 characters. Its own secret: never reuse another secret. Required for encrypted ingest and attribution through Workflows; without it those jobs refuse. |

```bash
wrangler secret put SIGNER_PUBLIC_KEY
# Optional: enable in-Worker packet and manifest signing (else both stay unsigned):
# wrangler secret put SIGNER_PRIVATE_KEY --env production
wrangler secret put PDF_SECRET --env production
# Generate with `openssl rand -base64 48`; distinct from every other secret:
wrangler secret put WORKFLOW_HANDOFF_SECRET --env production
# Optional if not using web BYOK:
wrangler secret put AI_GATEWAY_URL --env production
wrangler secret put ANTHROPIC_API_KEY --env production
```

### Web (`web/wrangler.toml`)

| Binding | Type | Required | Purpose |
|---------|------|----------|---------|
| `BACKEND` | Service | Yes* | Routes `/api/proxy/*` to backend Worker |

\*Or set `DEFAULT_BACKEND_URL` in `[vars]` for local dev without bindings.

Service `name` must match the deployed backend Worker:

| Environment | Backend Worker | Web Worker | `BACKEND` service | Public URLs |
|-------------|----------------|------------|-------------------|-------------|
| Default / local | `common-thread` | `common-thread-web` | `common-thread` | `workers.dev` or local |
| Dev | `common-thread-dev` | `common-thread-web-dev` | `common-thread-dev` | `workers.dev` |
| Production | `common-thread-prod` | `common-thread-web-prod` | `common-thread-prod` | API: https://common-thread-backend.skyphusion.org · UI: https://common-thread.skyphusion.org |

## 4. Deploy

**Backend**

```bash
npm run deploy:backend:dev    # → common-thread-dev
npm run deploy:backend:prod   # → common-thread-prod
```

**Web** (deploy backend first)

```bash
npm run deploy:web:dev
npm run deploy:web:prod
```

**Both**

```bash
npm run deploy:all:dev
npm run deploy:all:prod
```

`scripts/deploy-web.js` patches the `BACKEND` service name from root
`wrangler.toml` when using `deploy:web:*`.

## 5. Custom domains (production)

Production uses two custom domains on the `skyphusion.org` zone (same
Cloudflare account as the Workers):

| Hostname | Worker | Purpose |
|----------|--------|---------|
| `common-thread-backend.skyphusion.org` | Backend (`common-thread-prod`) | Hosted HTTP API (contact **common-thread@skyphusion.org** before third-party use; see [API.md](API.md#using-the-hosted-api)) |
| `common-thread.skyphusion.org` | Web (`common-thread-web-prod`) | Browser UI |

**Backend API**:  configured in root `wrangler.toml` under `[env.production]`:

```toml
[[env.production.routes]]
pattern = "common-thread-backend.skyphusion.org"
custom_domain = true

# Required when using a custom domain (or CF Access on that hostname).
# Access and zone WAF bind a HOSTNAME; *.workers.dev is a second front door
# outside the zone. See common-thread#234.
workers_dev = false
```

Deploy with `npm run deploy:backend:prod`. The first deploy creates the custom
domain and SSL certificate.

**Web UI**:  configured in `web/wrangler.toml` under `[env.production]`:

```toml
[[env.production.routes]]
pattern = "common-thread.skyphusion.org"
custom_domain = true

workers_dev = false
```

Deploy with `npm run deploy:web:prod`.

The web UI still routes API calls through the **`BACKEND` service binding**
(not the public API hostname). That keeps browser traffic on the internal
Worker-to-Worker path and does not depend on the backend custom domain. API clients approved by the operator should use
`https://common-thread-backend.skyphusion.org` (see
[API.md](API.md#using-the-hosted-api)). The `GET /` health response includes
`hosted_api_notice` and `contact` (`common-thread@skyphusion.org`) in production.

**`workers_dev = false` is load-bearing security** for any Worker reached via a
custom domain (and for the operator env, which must not re-open on
`*.workers.dev`). Local first deploys without a custom domain may omit it;
production and operator configs in GitHub Actions secrets set it.

## 6. Workers VPC (optional)

For PDF evidence packets:

1. Deploy `containers/pdf-worker/` on your VPC fleet.
2. Uncomment the `VPC_PDF` `[[vpc_services]]` block in `wrangler.toml` and set `service_id`.
3. Set `PDF_WORKER_URL` in `[vars]`.
4. Set `PDF_SECRET` (required for container auth).

Ingest does not use a container any more (#379, PR B2); see "Ingest Workflow" below.

See `containers/pdf-worker/README.md`.

### Attribution Workflow (#379)

Server-key attribution runs as the `AttributionWorkflow` Cloudflare Workflow.
The attribution container, its VPC service, `ATTRIBUTION_WORKER_URL` and the
`ATTRIBUTION_SECRET` secret are gone: remove them from the Worker configuration
and from `wrangler secret`. BYOK attribution still runs inline.

Deploy order:

1. Apply migrations 0022 and 0023 (0023 adds `job_id`, `pair_key` and a unique
   key to `attribution_runs`; the previous Worker ignores both).
2. Deploy the Worker with the `[[workflows]]` binding `ATTRIBUTION_WORKFLOW`
   (class `AttributionWorkflow`, exported from the Worker entrypoint).
3. Keep the recovery Cron Trigger below. It is required with this binding.
4. Let any job queued on the old container finish or fail first: the Worker no
   longer dispatches to it, and the recovery sweep fails a queued job after 30
   minutes.

Retention and visibility of Workflow state are in `docs/ENCRYPTION-AT-REST.md`
("Workflow instance state").

### Ingest Workflow (#379, PR B2)

Ingest runs as an `IngestWorkflow` instance when `INGEST_WORKFLOW` is bound. The
ingest container, its VPC service (`VPC_INGEST`), `INGEST_WORKER_URL`,
`PUBLIC_API_BASE_URL`, the `INGEST_SECRET` secret, the image workflow and the
remote manifest append route are gone: remove them from the Worker configuration
and from `wrangler secret`. The PDF container and `VPC_PDF` stay (they are not
part of ingest).

Deploy order:

1. Apply migration 0024 (adds `extractor_runs.step_key` and a unique key on
   (`ingest_job_id`, `step_key`); the previous Worker ignores both). Migrations
   0022 and 0023 come first if not applied.
2. Deploy the Worker with the `[[workflows]]` binding `INGEST_WORKFLOW` (class
   `IngestWorkflow`, exported from the Worker entrypoint) and the
   `MANIFEST_COORDINATOR` Durable Object. Ingest refuses without the
   coordinator: a replayed manifest append can only be deduplicated there.
3. Keep the recovery Cron Trigger. It is required with this binding.
4. Let any job that the old container still holds finish first: the Worker no
   longer dispatches to it. The recovery sweep fails a job that stopped
   reporting.

### Workflow key handoff (#379)

Apply migration 0022 before you deploy the Worker. It adds
`workflow_key_handoffs`; seal, purge and the job-end paths delete from it, so a
Worker that knows the table must not run before the migration. The previous
Worker ignores the table, so the migration is safe to apply first.

Set `WORKFLOW_HANDOFF_SECRET` before any encrypted Workflow job runs. Rotating
it makes the blobs of running jobs unreadable; those jobs fail and are retried
by a new request. Wait until no Workflow job is running before you rotate it.

### Attribution job plan (#528)

Apply migration 0026 before you deploy the Worker. It adds
`attribution_jobs.plan_sha256`. The attribution Workflow writes and reads this
column, so a Worker that knows it must not run before the migration. The
previous Worker ignores the column, so the migration is safe to apply first.

An attribution job that was planned before the upgrade has no stored plan. The
new Worker refuses it at its next step, the job ends as `failed`, and the rows it
already wrote stay. Start attribution again. To avoid this, wait until no
attribution job is running before you deploy.

### Pair input state (#546)

Apply migration 0028 before you deploy the Worker. It adds
`pair_features.input_state`. The Worker reads and writes this column, so it must
not run before the migration. The previous Worker (v0.9.2) runs on the new
schema: it does not name the column, and its pair rows have no record. The new
Worker shows such a row as degraded.

Wait until no ingest job is queued or running before you deploy. A pair row that
the previous Worker writes during the deploy has no record.

### Extractor run attempts (#543)

Apply migration 0027 before you deploy the Worker. It adds
`extractor_runs.attempt` (existing rows get 1) and puts it in the unique key
`uniq_extractor_runs_job_step`. The Worker reads and writes this column, so it
must not run before the migration. The previous Worker (v0.9.1) runs on the new
schema: it does not name the column, and its rows get attempt 1.

Wait until no ingest job is queued or running before you deploy. During a
deploy, a step that still runs on the previous Worker does not check its run
before it writes a feature row.

Rollback to v0.9.1: do not undo the migration. v0.9.1 expects one row for each
ingest job and step key, and its lookup has no order. When it retries a step that
has more than one attempt row, it can take an earlier attempt. It then resets
that row, supersedes only the rows of that attempt, and does the step again. Rows
of the other attempts can stay active, and the record of the reset attempt loses
its first manifest hash and start time. v0.9.1 does this lookup only for a job
that is running, so wait until no ingest job is queued or running before you roll
back:

```sql
SELECT COUNT(*) FROM ingest_jobs WHERE status IN ('queued', 'running');
```

Ended jobs keep all their attempt rows, and v0.9.1 does not change them.

### Manifest hash at seal (#511)

Apply migration 0025 before you deploy the Worker. It adds
`investigations.sealed_manifest_sha256`. Seal writes this column, and
`GET /verify` and the evidence packets read it, so a Worker that knows the
column must not run before the migration. The previous Worker ignores the
column, so the migration is safe to apply first.

The database login that Hyperdrive uses can be write-only and refuse DDL. Then
apply the migration with an admin login, and remove that login after.

A row sealed before the migration has a NULL hash. One repeat seal stores it.
Until then, that row does not count as signed.

Set `SIGNER_PRIVATE_KEY` (and `SIGNER_ID`) to sign the manifest at seal. With
no key set, the Worker writes no signature and `GET /verify` reads
`allValid: false`.

### Manifest order for seal and purge

Apply migration 0021 before you deploy the Worker. Purge sets the new
`purging` status. Without the migration, the database refuses that status and
purge fails.

A purge holds the investigation row lock from the `purging` mark until it ends,
across the R2 deletes. Seal refuses a `purging` row at once and does not wait.
A request that needs the row lock waits for the purge, then finds no row (or a
later use of the id with another token) and is refused. A second DELETE waits
the same way and then touches neither R2 nor the coordinator. The wait is as
long as the purge, so a very large archive holds the row longer.

Bind `MANIFEST_COORDINATOR` on the Worker. It orders manifest appends against
seal and purge. Without it, only the database row lock does, and a write that
loses its transaction can land after a seal or a purge.

`MANIFEST_LOCK_BOUND_MS` (default 10000) is the longest time seal and purge wait
for the coordinator. Past it, seal and purge answer `503` `busy_retry`.

A manifest append by an ingest holds the investigation lock for at most 10
seconds. `MANIFEST_LOCK_BOUND_MS` does not change this limit. Past it, an inline
ingest answers `503` `busy_retry`, and the append can still land. See
[An inline ingest that does not finish](API.md#an-inline-ingest-that-does-not-finish).

### A purge that answers 409 (`purge_manifest_conflict`)

`DELETE /investigations/:id` answers `409` `purge_manifest_conflict` when the
manifest coordinator refuses the archive generation of the row. The coordinator
holds a record of another use of the same id, or it has retired this generation.
One way to get there is a purge that ran while `MANIFEST_COORDINATOR` was not
bound.

The investigation stays `purging`. Nothing can seal or write to it. Its MySQL
rows and archive objects are still there. Its Workflow key handoff rows are
deleted. A repeat DELETE gets the same answer.

Do not remove the `MANIFEST_COORDINATOR` binding to get past this. A purge
without the binding leaves the coordinator record as it is, and manifest writes
are then ordered only by the database row lock.

To see the state, read the row and the retired generations:

```sql
SELECT id, status, archive_generation FROM investigations WHERE id = '<id>';
SELECT archive_generation FROM retired_archive_generations
 WHERE archive_generation = '<generation>';
```

There is no supported command that clears a coordinator record. Leave the row
as it is and report the case on the issue tracker
([#534](https://github.com/skyphusion-labs/common-thread/issues/534)). Do not
put investigation ids or generation values in the report.

### Stalled job recovery

**Required when `ATTRIBUTION_WORKFLOW` is bound.** A terminated Workflow instance
runs no code; only this cron fails its job and deletes its key salt. Without it,
the job stays `running` and the sealed key blob in the instance keeps opening.
The recovery sweep also deletes the salt of a running job with no heartbeat and
any salt older than 72 hours.

Apply migration 0017 and update the Worker and optional job executors. Then
add the Cron Trigger to the Worker configuration. Use the production environment
section for a deployment that runs `wrangler deploy --env production`.

```toml
[env.production.triggers]
crons = ["*/5 * * * *"]
```

The recovery task fails jobs that remain queued for more than 30 minutes.
One run fails at most 100 jobs for each job table and state. Later runs take
the rest. One run also deletes at most 100 key salts of each job kind, oldest
first.
Running jobs report a heartbeat every minute. The task uses the database clock
to fail a running job after 15 minutes without a heartbeat. An older executor
does not record a heartbeat. Its running jobs require operator review.
Recovery retains partial evidence. A recovered executor can continue to write evidence until it stops.
Before you retry, check whether the previous executor is still running. A new
attempt needs a new request.

## 7. Post-deploy checklist

- [ ] `GET /` on backend returns `"status": "ok"` at https://common-thread-backend.skyphusion.org (production also returns `contact`: `common-thread@skyphusion.org`)
- [ ] Web UI loads at https://common-thread.skyphusion.org
- [ ] Neither production (nor operator) Worker serves on `*.workers.dev` when custom domains / Access are in use (`workers_dev = false`)
- [ ] Create investigation → save `access_token` → reopen with token or share link
- [ ] Upload Apify JSON → ingest completes (requires token on API calls)
- [ ] Attribution works with BYOK keys in web Setup tab
- [ ] Seal investigation → ingest/attribute disabled; results still readable
- [ ] Evidence packet: JSON and Markdown download from Results tab
- [ ] PDF download works if `VPC_PDF` + `PDF_SECRET` are configured
- [ ] Ingest runs as a Workflow instance if `INGEST_WORKFLOW` is bound (job reaches `completed`; the manifest has one line per artifact)

## 8. Local development

```bash
npm run dev:web  # Start both Workers with the BACKEND service binding
```

See [Web frontend setup](SETUP.md#8-web-frontend-optional) for local secrets and a
separate HTTP backend.

## 9. Troubleshooting

**Custom domain not resolving**

- Confirm `skyphusion.org` is on the same Cloudflare account as the Worker.
- Redeploy backend: `npm run deploy:backend:prod`; web: `npm run deploy:web:prod`.
- In the dashboard: Workers → `common-thread-prod` or `common-thread-web-prod` → Settings → Domains & Routes.

**Service binding not working**

- Deploy backend before web.
- `service = "..."` in `web/wrangler.toml` must exactly match backend `name`.
- Redeploy web after changing bindings.

**Attribution 400 `byok_required` / 503**

- Public prod (`PUBLIC_BYOK_ONLY=1`): set AI Gateway URL + Anthropic key **or**
  AI Gateway Run token in Setup (or API headers `X-AI-Gateway-Url` +
  `X-Anthropic-Api-Key` / `X-CF-AIG-Token`).
- Self-host without the flag: set server secrets `AI_GATEWAY_URL` + `CF_AIG_TOKEN`
  or `ANTHROPIC_API_KEY`.

**Tag-gated production deploy**

- Pushing a SemVer tag `v[0-9]*` (e.g. `v0.3.0`) runs `deploy.yml` (Workers)
  and publishes ingest, attribution, and PDF images. Fleet rollout is paused
  while the container host and dispatch handler are unavailable. Bare merges
  to `main` do not redeploy prod. Tag deploy fails closed if wrangler escrow lacks
  `PUBLIC_BYOK_ONLY=1` (#248).

**PDF 503**

- Backend needs `VPC_PDF`, `PDF_WORKER_URL`, and `PDF_SECRET`. PDF is rendered
  on the VPC container, not in the browser.
### Hosted launch mode

Production tag deploys read the GitHub Actions repository variable
`COMMON_THREAD_HOSTED_MODE`. Use `maintenance` to pause new investigations.
This is also the default when the variable is unset. Use `active` after the
release and privacy checks in #395 and fleet-chezmoi#2781. Any other value
fails the deploy before either production Worker is deployed.

Create the GitHub Actions environments `production-maintenance` and
`production-active`. Allow only tags that match `v*` in both environments.
Require reviewers in both environments, so each production deploy needs an
approval, also a maintenance deploy. Prevent administrator bypass. Prevent
self-review in `production-active`. The project allows self-review in
`production-maintenance`, because the owner can push the release tag and must
then be able to approve it. Limit: when the owner pushes the tag, the owner
alone approves a maintenance deploy.

Scope the production `CLOUDFLARE_API_TOKEN` to these permissions only, with
no per-script policy (read back on 2026-12-24, #532):

| Permission | Resource |
|---|---|
| Workers Editor | the account (all Workers) |
| Hyperdrive Read, Account Settings Read | the account |
| Workers Routes Write | the zone of the production hosts |

The token must hold Workers Editor for the whole account, because the backend
Worker binds Cloudflare Workflows (`ATTRIBUTION_WORKFLOW`, `INGEST_WORKFLOW`,
#379). `wrangler deploy` creates or updates each Workflow through
`/accounts/{account}/workflows/{name}`.

Do not use a per-script grant in its place. The Cloudflare API reference lists
Individual Workers Editor for this path, but it did not work reliably.
Measured on 2026-12-24 with wrangler 4.176.0, on a throwaway Worker in a
non-production account (#532):

| Grant | Update a Workflow | Create a Workflow |
|---|---|---|
| Workers Editor (account) | 12 of 12 deploys passed | accepted |
| Individual Workers Editor, token more than 3 minutes old | 4 of 12 deploys failed, `not_entitled` (10105) | refused (10105) |
| Individual Workers Editor, token less than 45 seconds old | 7 of 12 deploys failed (10105) | not measured |
| Individual Workers Admin | accepted (1 try) | refused (10105) |

The cause is not known. The same error stopped the v0.8.0 deploy with a
per-script token (#483). Controls: Workers Scripts Write was accepted and
Workers Scripts Read was refused, for update and for create.

The production token with Workers Editor deployed `v0.9.0` again on
2026-12-24
([run 51539125346](https://github.com/skyphusion-labs/common-thread/actions/runs/51539125346)).
The Workflows API showed a new `modified_on` on both Workflows after the run.

Limit: Workers Editor reaches every Worker script on the account, not only the
two common-thread scripts. A holder of the token can replace the code of any
Worker on the account. That code then runs with that Worker's bindings and
secrets, so the reach is the account's Worker data (databases, buckets,
secrets), not only scripts. The per-script containment of #398 does not hold
for this token. A Cloudflare account dedicated to Common Thread would limit
this grant to the Workers and data in that account.

Limit: the [Cloudflare role
documentation](https://developers.cloudflare.com/workers/authorization/workers/)
says that Editor cannot create or delete Workers (not measured here). The first
deploy of a new Worker needs Workers Admin. Create the Worker one time with a
separate short-lived token, then delete that token.

Remaining guards:

- The required reviewers on both production environments: every tag deploy
  needs an approval.
- The deploy secrets exist only in the two production environments.
- The `aviation-grade-release-tags-org` ruleset restricts creation of `v*`
  tags in this repository. The GitHub organization ruleset API listed only
  organization admins as bypass actors on 2026-12-13 (#486).
- The production and operator jobs install dependencies with
  `npm ci --ignore-scripts`. The deploy steps expose the token to Wrangler and
  the code it runs.
- The check that the tag commit is on `main` runs in the workflow file AT THE
  TAG, so a tag on a changed workflow can skip it. Before you approve a
  deploy, confirm that the tag commit is on `main`
  (`git merge-base --is-ancestor <tag> origin/main`).

If a per-script grant passes the Workflows API reliably, for update and for
create, narrow the token again. Do not test on the production token. Use a
short-lived token on a non-production account.

Do not give the token token, member, DNS or Access permissions. Limit:
Workers Routes Write covers the whole zone. A narrower grant is tracked as a
follow-up.

A new `[[env.production.workflows]]` entry: add it in the same release that
exports its class from the Worker entrypoint. No separate step before the tag
deploy was needed in the test: Workers Editor created a new Workflow on the
throwaway Worker (2026-12-24, #532). Not measured: the production token
creating a new Workflow in the production account.

### Deploy token end date and rotation

Each deploy token has an end date. After that date a deploy fails. The end date
of the production token is on
[#532](https://github.com/skyphusion-labs/common-thread/issues/532). Rotate at
least 14 days before it, and set a dated reminder for that day.

A GitHub environment secret cannot be read. After you replace it, you cannot
put the old value back.

1. Make a new token with the same policies and a new end date.
2. Read back the new token: policy names, resources, end date, status `active`.
3. Set the new value in each GitHub environment that uses the old one.
4. Prove it with a new deploy of the current release tag, through the
   `production-maintenance` approval (`production-active` when the hosting mode
   is `active`). Then read a new `modified_on` on both Workflows.
5. Delete the old token. This needs a separate token that can manage account
   tokens. Read back that the old token is gone.
6. Set the dated reminder again, for the new end date.

If the proof fails, correct the policies of the new token, or make another new
token and set it. Keep the old token until a proof passes.

Do not roll the value of the old token in place. A roll ends the old value at
once, so you cannot prove the new value first.

Use the same rule for the operator token. Its proof is a deploy with
`deploy_operator = true` from `main`.

Set these secrets in both production environments:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `COMMON_THREAD_BACKEND_WRANGLER`
- `COMMON_THREAD_WEB_WRANGLER`

Set `COMMON_THREAD_ACTIVE_APPROVAL=1` only in `production-active`.
The environment reviewers authorize active deploys. The marker makes the
workflow fail if the environment has no marker. Remove the repository copies
of the deploy secrets after setting the environment copies. Keep these
secrets out of organization secrets that this repository can access.
Use a release tag that includes the environment gate. Older tags use
their original workflow and cannot deploy after the secret move.

The workflow supplies the Cloudflare credentials only to the Wrangler deploy
steps. Dependency installation and tests run without them.

The release workflow sets `HOSTED_MAINTENANCE` to `1` or `0` on both Workers.
In maintenance mode the UI disables Create and the API returns
`503 hosted_maintenance` on direct creation requests. To pause again, set
`COMMON_THREAD_HOSTED_MODE` to `maintenance` and dispatch the deploy workflow
at the current release tag. Direct deployments must set the same
`HOSTED_MAINTENANCE` value on both Workers.

The hosted runtime fails closed. When `ENVIRONMENT` is `production`, only an
explicit `HOSTED_MAINTENANCE` of `0` opens creation. An unset, empty or unknown
value (`off`, `2`, `false`) keeps creation closed. The operator instance also
runs with `ENVIRONMENT=production`, so its deploy sets `HOSTED_MAINTENANCE` to
`0` explicitly. Set `ENVIRONMENT=production` on the web Worker too, or its page
keeps the old rule and shows Create as open. Self-hosted deployments (any
other `ENVIRONMENT`) are unchanged: leave `HOSTED_MAINTENANCE` unset and
creation stays open.

### Escrow flag gate

Both production Wrangler configurations require a truthy `PUBLIC_BYOK_ONLY`
at tag-deploy time. This check applies in either hosted launch mode.

```
.github/scripts/require-wrangler-flag.sh <toml> <env> <KEY> <SECRET_NAME>
```

It resolves the value from `[env.<env>.vars]` and nowhere else, strips any
trailing comment before it looks at the value, and then compares the whole
value against `1` or `true` after a trim and a lowercase. That matches
`isTruthyFlag()` in `web/worker.js` exactly; change the two together or the
gate starts accepting a value the runtime rejects.

There is deliberately NO fallback to top-level `[vars]`. wrangler does not
inherit `vars` into a named environment, and it does not fall back per key
when `[env.production.vars]` exists but omits one. Verified with wrangler
4.149.0 (`deploy --env production --dry-run`): a config with the flag only at
the top level reports `No bindings found`, so the production Worker would run
with the flag UNSET. A flag set under `[env.staging.vars]`,
`[env.operator.vars]` or top-level `[vars]` therefore FAILS the gate.

The gate also fails closed on two TOML shapes it does not model. Any triple
quote (`\"\"\"` or `'''`) anywhere in the file refuses the whole file, because a
multi-line string body can hide a fake header or key line from the line reader
while wrangler leaves the var unbound. Any raw line inside
`[env.production.vars]` containing `{` or `}` also refuses the file (a
multi-line inline table can hide a key; braces in a string or comment there are
a documented false positive). The check is on the raw line, so a triple quote in
a comment refuses too. An array-of-tables header
`[[env.production.vars]]` never counts as the target, because wrangler binds it
as an array entry, not as the vars table.

The script never prints the resolved value. These TOML files come from Actions
secrets and this repo is public, so only the verdict reaches the log.

**ENVIRONMENT guard.** Both production jobs also run the script in exact mode
with a fifth argument:

```
.github/scripts/require-wrangler-flag.sh <toml> production ENVIRONMENT <SECRET_NAME> production
```

It requires `ENVIRONMENT = "production"` under `[env.production.vars]`: a
quoted string, compared whole, case and whitespace exact (`"Production"` and
`"production "` fail), with the same scope, comment and no-fallback rules as
above. The hosted runtime fails closed only on that exact value, so an escrow
edit that drops or alters it would silently reopen creation. The operator jobs
do not run this check: the operator web config has no `ENVIRONMENT` by design.

`tests/deploy/require-wrangler-flag.test.ts` holds the config matrix, asserted
in both directions so the gate is shown going red on a bad config and green on
a good one.

**Hyperdrive local dev**

- Set `localConnectionString` on `[[hyperdrive]]` or export
  `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB`.
- If a local MySQL account using `caching_sha2_password` fails with
  `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`, connect once with the MySQL client over
  TLS using the same account. Use `--ssl-mode=REQUIRED` for a loopback test
  server. This fills the server's authentication cache. Repeat after a restart
  or a password change.

## Commands reference

```bash
npm run deploy:backend:dev
npm run deploy:backend:prod
npm run deploy:web:dev
npm run deploy:web:prod
npm run deploy:all:dev
npm run deploy:all:prod
npm run dev
npm run dev:web
MYSQL_URL='mysql://...' npm run db:migrate
npm run db:hyperdrive:create -- 'mysql://...'
npm run r2:create
npm run r2:create:prod
```

For HTTP routes see [API.md](API.md). For first-time setup see [SETUP.md](SETUP.md).

## Operator instance (Access-gated, keyless server-side attribution)

The PUBLIC hosted Worker (`common-thread-prod`) runs `PUBLIC_BYOK_ONLY = "1"`
with its server AI secrets stripped, so visitors must bring their own key
(#187). The **operator instance** is a separate, Cloudflare Access-gated
deployment that lets the account owner run server-side attribution on a FUNDED
Cloudflare AI Gateway (keyless Unified Billing; bills CF credits) without
re-opening credential-riding on the public box.

```
common-thread-ops.skyphusion.org   OPS web (env.operator), behind CF Access (owner only)
   -> [BACKEND service binding] -> common-thread-ops-backend (env.operator)
                                    PUBLIC_BYOK_ONLY unset; AI_GATEWAY_URL + CF_AIG_TOKEN
                                    NO public route -- reachable only via the binding
```

- Config only, no app code: `[env.operator]` in `wrangler.toml` and
  `web/wrangler.toml` (see the `.example` files). The existing UI works as-is;
  with `PUBLIC_BYOK_ONLY` unset the BYOK gate is dormant and the backend
  resolves the keyless server path (`source: "environment"`,
  `implementation/reasoner/credentials.ts`, #111).
- Dispatch the `deploy` workflow from `main` with `deploy_operator = true`.
  Configure the `operator` environment to allow only the `main` branch.
  Require reviewers and prevent self-review and administrator bypass.
  Set `CLOUDFLARE_OPERATOR_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
  `COMMON_THREAD_OPS_BACKEND_WRANGLER`, and
  `COMMON_THREAD_OPS_WEB_WRANGLER` in that environment. Scope the token
  the same way as the production token. `wrangler.toml.example` binds two
  Workflows in `env.operator`, so the operator token needs account-level
  Workers Editor too (see the production token above); a per-script grant is
  not enough for an operator backend with Workflows. With the account-level
  grant a separate token is an audit trail, not containment (#470). Give the
  operator token an end date, and use the same rotation rule. Do not reuse the
  production token. Remove any repository copies of the operator configuration
  secrets. The backend deploys before the web.
- Cloudflare Access gates the operator host.
  The procedure for Access and operator secrets is not in this public repository.
  This public doc keeps the config shape and the gated `workflow_dispatch` path above.
