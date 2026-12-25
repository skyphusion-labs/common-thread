# HTTP API reference

Backend Worker routes implemented in `implementation/workers/index.ts`. All
JSON responses use `Content-Type: application/json` unless noted.

Base URL examples:

- Local: `http://localhost:8787`
- Production (hosted): `https://common-thread-backend.skyphusion.org`
- Other deployments: `https://<your-worker>.workers.dev`

## Using the hosted API

> Historical: the hosted API was retired 2026-11-09 (Conrad: completely torn down) and no longer resolves. Call your own deployment instead; the rest of this section describes the former hosted policy.

The production API at **https://common-thread-backend.skyphusion.org** is
operated by the project author for the public web UI and approved integrations.
It is **not** a general-purpose open API for third-party projects.

If you want to call the **hosted** API from your own application,  whether from
a browser, a backend service, or a script that runs as part of your product, 
**contact the operator first** before building against it:

- Email: **common-thread@skyphusion.org**
- Or open a GitHub issue (see [contact.md](contact.md))

Include a short description of your project, expected traffic, and (for browser
apps) the origin URL(s) you need allowlisted.

You do **not** need permission to **self-host** the reference implementation
(AGPL-3.0). Deploy your own backend Worker and point your client at that
instance instead. See [SETUP.md](SETUP.md) and [DEPLOYMENT.md](DEPLOYMENT.md).

## Browser access (CORS)

The API is intended for **server-side clients** (`curl`, scripts, backend
integrations) on **your own deployment**, or on the hosted API **after the
operator has approved your use** (see [Using the hosted API](#using-the-hosted-api)).
Browser JavaScript on another website can only call the API if the page origin
is listed in the Worker's `CORS_ALLOWED_ORIGINS` var
(comma-separated exact origins, e.g. `https://app.example.com`).

| Client | CORS applies? |
|--------|----------------|
| `curl`, Python, Node (no `Origin` header) | No,  but hosted use still requires prior contact |
| Web UI via service binding | No,  Worker-to-Worker, not browser CORS |
| Browser app on another domain | Yes,  origin must be allowlisted |

Allowlisted browser clients can send `PATCH` and use the capability token in
an authorization header. The API does not allow cross-origin cookies.

Unknown browser origins receive `403` with `code: cors_forbidden`. Approved
origins are added to `CORS_ALLOWED_ORIGINS` in production `wrangler.toml` after
you have been in touch (see [contact.md](contact.md)).

## Typical workflow

```text
POST /investigations                         (save access_token from response)
  → POST /investigations/:id/seeds           (optional; ingest also registers seeds)
  → POST /investigations/:id/ingest/apify
  → POST /investigations/:id/ingest/apify-twitter
  → POST /investigations/:id/ingest/apify-instagram
  → POST /investigations/:id/ingest/apify-reddit
  → POST /investigations/:id/ingest/apify-bluesky
  → GET  /investigations/:id/ingest-jobs/:job_id   (poll until completed)
  → GET  /investigations/:id/features        (verify extractors ran)
  → POST /investigations/:id/attribute       (requires AI credentials; see BYOK)
  → GET  /investigations/:id/runs
  → GET  /investigations/:id/packet/:run_id?format=pdf
  → POST /investigations/:id/seal            (optional; read-only thereafter)
```

All routes under `/investigations/:id` require the investigation **capability
token** returned at creation (see [Investigation access](#investigation-access)).
There is no public listing of investigations.

With the **`INGEST_WORKFLOW` binding**, ingest runs as a Cloudflare Workflow
instance (#379): the request stores the export, queues the job and answers `202`.
PDF rendering uses the `VPC_PDF` container. Without the Workflow binding, ingest
runs the full archive + extraction pipeline inline in the Worker (suitable for
local dev only on small exports).

---

## Health

### `GET /`

Health check.

**Response `200`**

```json
{
  "name": "common-thread",
  "version": "0.5.0",
  "environment": "production",
  "status": "ok",
  "hosted_api_notice": "The hosted API is not open for unsolicited third-party use. Contact common-thread@skyphusion.org before integrating it into your project.",
  "contact": "common-thread@skyphusion.org"
}
```

In non-production environments the response omits `hosted_api_notice` and
`contact`. Self-hosted deployments do not include these fields unless
`ENVIRONMENT` is set to `production`.

---

## Investigations

Investigations are **private by default**. Each investigation receives an
unguessable capability token at creation. The server stores only a SHA-256 hash
of the token; the plaintext is returned **once** in the create response and
cannot be recovered later.

### Investigation access

Pass the token on every request scoped to an investigation (`/investigations/:id/...`,
`GET /manifest?investigation=:id`, `GET /signatures?investigation=:id`, and
`GET /verify?investigation=:id`).

| Method | Header |
|--------|--------|
| Preferred | `Authorization: Bearer ct_…` |
| Alternate | `X-Investigation-Token: ct_…` |

Do not put the token in the query string. Query tokens leak via logs, Referer, and history.

**Responses**

| Code | `code` field | Meaning |
|------|--------------|---------|
| `401` | `missing_token` | No token provided |
| `401` | `invalid_token` | Wrong token or unknown investigation |
| `403` | `read_only` | Investigation is `sealed` (or `archived`); mutating routes rejected |
| `404` | `not_found` | A job or run id does not exist (investigation misses are `invalid_token`) |
| `429` | `create_cap_exceeded` | Too many `POST /investigations` from this client |

The Worker create counter runs per Cloudflare location. Its read and update
are separate, so concurrent requests can pass the same counter check.

**Status and writes**

| `status` | Read (GET) | Write (POST, DELETE, ingest, attribute) |
|----------|------------|----------------------------------------|
| `active` | Allowed with token | Allowed with token |
| `sealed` | Allowed with token | Rejected (`read_only`) |
| `archived` | Allowed with token | Rejected (`read_only`) |

Seal an active investigation with `POST /investigations/:id/seal`. Sealing is
intended for “investigation complete”,  review and export evidence packets, but
no further ingest or attribution.

**Security expectations (public hosting)**

Capability tokens stop casual browsing and ID guessing. They are **not**
passwords: anyone with the token can read the investigation (and modify it while
`active`). Tokens in share links or browser storage can leak via history,
referrers, or device compromise. For high-sensitivity work, self-host the
backend or add stronger access controls (for example Cloudflare Access).

### `GET /investigations`

**Disabled.** Returns `404` with `code: listing_disabled`. Investigations are
not enumerable.

### `POST /investigations`

Create an investigation. Does not require a token. When hosted creation is
paused, this endpoint returns `503 hosted_maintenance`.

`id` must match `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$` (1-64 chars). Quote, slash,
and control characters are rejected (`400 invalid_investigation_id`). Creates
are capped per client IP (`429 create_cap_exceeded`; default 20 per 10 minutes,
`MAX_INVESTIGATION_CREATES_PER_WINDOW`).

**Body**

```json
{
  "id": "my-investigation-1",
  "name": "Investigation title",
  "description": "Optional description"
}
```

**Response `201`**

```json
{
  "id": "my-investigation-1",
  "name": "Investigation title",
  "description": "Optional description",
  "status": "active",
  "created_at": "2026-06-18T12:00:00.000Z",
  "access_token": "ct_…",
  "access_notice": "Store access_token securely. It is shown only at creation and cannot be recovered."
}
```

**Store `access_token` immediately.** The web UI can bookmark it in
`localStorage` on the user's device; the server never returns it again.

### `GET /investigations/:id`

Fetch investigation metadata. Requires capability token.

**Response `200`**

```json
{
  "investigation": {
    "id": "my-investigation-1",
    "name": "Investigation title",
    "description": "Optional description",
    "status": "active",
    "created_at": "2026-06-18T12:00:00.000Z",
    "updated_at": "2026-06-18T12:00:00.000Z"
  }
}
```

### `PATCH /investigations/:id/metadata`

Update practitioner-controlled metadata (paper §4.2.2, §5.2.1). Requires
capability token. Requires `status: active`.

**JSON body** (all fields optional; omitted fields are unchanged):

| Field | Description |
|-------|-------------|
| `triggering_events` | Array of `{ id, timestamp, description?, platform_post_id? }` for response-latency extractors |
| `time_bounds` | `{ start, end, justification }` ISO 8601 window, or `null` to clear |

**Response `200`**: `{ investigation: { … }, metadata: { triggering_events?, time_bounds? } }`

**Response `400`**: validation error (invalid ISO timestamps, missing justification).

### `POST /investigations/:id/seal`

Mark an investigation read-only. Requires capability token. Idempotent when
already sealed.

If the investigation is sealed while attribution is running, the run
stops at its next write. Pairs already saved remain readable.

Order (paper §3.1, §3.1.1). Seal runs in one database transaction that holds the
investigation row lock. It closes the manifest first, then sets the status.
When the `MANIFEST_COORDINATOR` binding is present, the coordinator waits for a
manifest append that is already in flight. It then refuses every later append
for this archive generation. No manifest write lands after seal answers `200`.
If the status write fails after the manifest closed, the investigation stays
`active` and its manifest stays closed. Call seal again to finish. A repeat
call on a `sealed` row also closes the manifest again, so it is safe to retry.

Limit: without the `MANIFEST_COORDINATOR` binding, only the row lock orders a
seal against a manifest append. A writer that loses its database transaction
can then finish its archive write after the seal.

**Response `503`** `busy_retry`: another write holds the investigation lock,
or an append is still in flight, for longer than `MANIFEST_LOCK_BOUND_MS`
(default 10000 ms). Nothing changed. Retry after the `Retry-After` interval.

**Response `200`**

```json
{
  "manifest_signature": "signed",
  "investigation": {
    "id": "my-investigation-1",
    "status": "sealed",
    "updated_at": "2026-06-18T14:00:00.000Z"
  },
  "message": "Investigation sealed. Data remains readable with the access token; ingest and attribution are disabled."
}
```

`manifest_signature` says what the Worker did with the manifest (paper §3.1.3):

| Value | Meaning |
|-------|---------|
| `signed` | The Worker appended one Ed25519 signature over the closed manifest. |
| `already_signed` | A valid signature by the same key for this exact manifest exists. Nothing was written. |
| `no_key` | `SIGNER_PRIVATE_KEY` is not set. Nothing was written. |
| `no_manifest` | The investigation has no manifest, or it is empty. Nothing was written. |
| `no_anchor` | The row was sealed before migration 0025, so no manifest hash was stored. Nothing was written. Call seal again: it stores the hash as the manifest is now, then signs. |
| `manifest_changed` | The manifest in the bucket no longer matches the hash stored at seal. Nothing was written. The Worker never signs a changed manifest. |
| `failed` | Signing failed, for example a malformed key. The seal still holds. Call seal again after you fix the key. |

Seal stores the SHA-256 of the closed manifest in MySQL
(`investigations.sealed_manifest_sha256`, migration 0025), outside the archive
bucket. The Worker signs only a manifest whose hash equals that value. A
repeat seal or a packet build for a sealed investigation signs, if no valid
signature by the deployment key covers the manifest, so you can set the key
after the first seal and call seal again.

The signature covers the SHA-256 of the stored manifest bytes. For an
encrypted investigation those are the ciphertext lines (see
`docs/ENCRYPTION-AT-REST.md`). The signature record holds the public key, the
manifest hash, the time and `SIGNER_ID`. It never holds the private key.

`GET /verify` and the evidence packet show a signer id only if it has 1 to 128
characters from this set: letters, digits, spaces and `. _ @ : + , ' ( ) & / # -`.
In other cases they show `(signer id not shown)`. A `SIGNER_ID` with other
characters is signed as it is, but it is not shown. The evidence packet shows a
`signedAt` only if it is an ISO 8601 time with `Z` or a numeric offset such as
`+00:00`. In other cases it shows `(signed time not shown)`. `GET /signatures`
returns the stored records unchanged.

What the signature shows, and what it does not:

- **Who.** The key is the deployment's key. `SIGNER_ID` names the operator, not
  the investigator. Every token holder can cause a signature over a manifest
  whose content that holder chose. The signature shows that this deployment
  held these bytes at `signedAt`. It does not show that the named signer
  collected or approved them. On a self-host deployment the operator and the
  investigator are usually one person; on a shared deployment they are not.
- **When.** `signedAt` is the Worker clock when it signed. That can be long
  after the seal (a key added later, a packet build). It is not the seal time.
- **Operator.** An in-Worker key cannot show tampering by the operator, who
  holds the key and the database. For that, sign offline with a key the
  operator never holds (`ManifestSigner`, `implementation/archive/signing.ts`).
- **Encrypted manifests.** The signature covers ciphertext. Only a party that
  can read the stored bytes can check the hash. `GET /manifest` returns
  decrypted entries, so an outside party cannot check the signature from that
  alone. They rely on `GET /verify` or on a copy of the bucket. To tie the
  signature to the content, a reader needs the access token, because the
  manifest key comes from it.
- **Legacy rows.** A row sealed before migration 0025 has no stored hash. The
  first repeat seal stores the manifest as it is then (trust on first use).
  Nothing earlier can be shown.
- **Key rotation.** Old records still verify against the key inside them. With
  a new `SIGNER_PRIVATE_KEY`, `GET /verify` reports them as untrusted and
  `allValid` is `false`, because no record by the new key exists yet. A repeat
  seal adds one. Then `allValid` is `true`: the old-key record stays in
  `untrustedSignatures` and does not fail it. A record that does not verify
  does fail it. Read both public keys from `GET /signatures`.
- **Late append.** Only a sealed manifest is signed. An active manifest can
  still grow, so a signature over it would stop verifying at the next append.
  Without `MANIFEST_COORDINATOR`, an append in flight at the seal can land
  after the stored hash was taken. The Worker then reports `manifest_changed`
  and `GET /verify` has no valid record for the final bytes. There is no route
  that re-anchors a sealed row. The sealed record is then the bytes that were
  hashed at seal. Bind `MANIFEST_COORDINATOR` to avoid this.
- **Concurrent signs.** The sidecar write is not conditional. Two simultaneous
  first signs can each append a valid record for the same hash (or one can be
  lost and re-signed by the next call). Each manifest state needs one sign, so
  the effect is bounded.

### `DELETE /investigations/:id`

Hard-delete an **active** investigation. Requires write-capable capability token.
Refused when `status` is `sealed` or `archived` (immutable evidence records).

**Policy:**

- Purge runs in two transactions (paper §3.1). The first, short one sets the
  status to `purging` and deletes the Workflow key handoff rows. The second one
  holds the row lock while it deletes the manifest, the manifest signature and
  the encrypted artifacts from R2, then the MySQL rows and the investigation.
- A `purging` investigation refuses seal, ingest, attribution and every other
  write. Reads still work.
- If a step fails, the investigation stays `purging`. Some archive objects may
  already be gone. Repeat DELETE with the same token. The steps are
  idempotent and finish the purge. The failed call answers `500`
  `purge_incomplete`.
- With the `MANIFEST_COORDINATOR` binding, the manifest is deleted through the
  coordinator. After that, an append that was already in flight cannot create
  the manifest again, and an append from an earlier use of the same id cannot
  write to a later use (paper §3.1.1, §3.1.2).
- Without the binding, a manifest append that loses its database transaction
  can finish after the purge. The row lock is the only order.
- An encrypted artifact write that loses its database transaction can also
  finish after the purge. It leaves one unreferenced encrypted object.
- Deletes per-investigation R2 manifest and signature sidecars under
  `investigations/{id}/`.
- **Deletes** encrypted artifacts under `investigations/{id}/artifacts/`.
- **Retains** legacy content-addressed `sha256/` blobs. An older investigation
  may still reference them.

**Response `200`**

```json
{
  "investigationId": "my-investigation-1",
  "deleted": true,
  "tables_purged": ["account_features", "..."],
  "archive_keys_deleted": ["investigations/my-investigation-1/manifest.jsonl"],
  "archive_policy": "Encrypted artifacts under investigations/{id}/artifacts/ are deleted. Legacy sha256/ blobs are retained."
}
```

**Response `403`**: investigation not active.  
**Response `404`**: investigation not found after purge attempt.  
**Response `409`** `purge_manifest_conflict`: the manifest coordinator refuses
this investigation. A repeat DELETE gets the same answer. See
[the purge runbook](DEPLOYMENT.md#a-purge-that-answers-409-purge_manifest_conflict).  
**Response `500`** `purge_incomplete`: repeat DELETE.  
**Response `503`** `busy_retry`: see seal.

### `GET /investigations/:id/summary`

Active seed count and manifest artifact count. Requires capability token.

---

## Seed accounts

All seed routes require the investigation capability token. `POST` and `DELETE`
require `status: active` (not sealed).

### `GET /investigations/:id/seeds`

List active seeds (`removed_at IS NULL`).

| Query | Description |
|-------|-------------|
| `includeRemoved=true` | Include soft-deleted seed rows |

### `POST /investigations/:id/seeds`

Add a seed account.

**Body**

```json
{
  "platform": "twitter",
  "account": "handle",
  "basis_statement": "Why this account is in the seed set (§5.1.1)",
  "is_control": false,
  "added_by": "api"
}
```

`basisStatement` is accepted as an alias for `basis_statement`.
Use a platform the extractors support: `twitter`, `reddit`, `bluesky`,
`mastodon`, `instagram`, `tiktok`, `youtube`, or `facebook`.
The API trims whitespace and stores the platform in lowercase.
It returns `400 unsupported_seed_platform` for other platforms.

**Response `201`**: added a new active seed.

**Response `200`**: the same platform and account are already active.
The response includes `already_present: true` and the existing seed metadata.

**Response `503`** `busy_retry`: a database lock wait timeout or a deadlock.
Nothing was stored. Retry the request.

**Response `400` `seed_cap_exceeded`**: active seed count is already at
`MAX_SEED_ACCOUNTS` (default 50; wrangler var). Body includes `limit` and
`attempted`. Re-adding an existing active seed is not blocked.

### `DELETE /investigations/:id/seeds`

Soft-delete active seeds for a platform + account (sets `removed_at`,
`removed_reason`; row preserved for audit).

**Body**

```json
{
  "platform": "twitter",
  "account": "handle",
  "removed_reason": "Optional reason"
}
```

**Response `200`**:  `{ removed_at, removed_count, ... }`  
**Response `404`**:  no active seed for that pair.  
**Response `503`** `busy_retry`: a database lock wait timeout or a deadlock.
Nothing was removed. Retry the request.

---

## Features

### `GET /investigations/:id/features`

Requires capability token.

Query current extracted features from MySQL. Evidence packets can still
include older features cited by attribution runs.

| Query | Description |
|-------|-------------|
| `account` | Filter by account identifier |
| `platform` | Filter by platform (account/event scope) |
| `pair` | `accountA,accountB` (canonicalized) |
| `accountA` + `accountB` | Alternate pair filter syntax |
| `category` | Feature category, e.g. `stylometric`, `network` |
| `scope` | `account`, `pair`, `event`, or `all` (default) |
| `includeProvenance=true` | Attach `artifact_hash` provenance rows |

**Response `200`**

```json
{
  "investigationId": "...",
  "filters": { ... },
  "account_features": [ ... ],
  "pair_features": [ ... ],
  "event_features": [ ... ],
  "count": { "account": 0, "pair": 0, "event": 0, "total": 0 }
}
```

The API marks legacy Twitter deletion rows with `unverified: true` in
`event_features`. Those rows record a post missing from a later collection.
New attribution runs exclude those rows.

#### Run state and confidence

Each feature has these fields (paper sections 3.4 and 6.4.1):

| Field | Values |
|-------|--------|
| `extractor_run_state` | `completed`, `completed_with_errors`, `partial`, `failed`, `running`, `unknown` (no run that can be read) |
| `extractor_run_attempt` | Attempt number of the run, or `null` |
| `input_state` (pair features only) | `clean`, `input_not_clean`, `context_not_clean`, or `null` (not recorded) |
| `confidence_flag` | `sufficient`, `marginal`, `insufficient`, `degraded`, or `null` |

The error message of a run is never returned.

`confidence_flag` follows the rule that attribution uses. It is never
`sufficient` when `extractor_run_state` is not `completed`, or when
`input_state` of a pair feature is not `clean`. The signal appendix of an
evidence packet uses the same rule.

`input_state` records the state of the rows that a pair value was computed
from, at the time it was written. `input_not_clean` means a row of one of the
two accounts came from a run that did not end clean. `context_not_clean` means
the same for a row that only the shared context used. When both are true, the
value is `input_not_clean`.

In a control comparison (paper section 5.1.4), each matching feature has a
`control_state`: `clean`, `run_not_clean`, `input_not_clean`,
`context_not_clean` or `not_recorded`. A control row that is not clean stays in
the comparison. `control_rows_absent` lists the control rows that a claim needed
and that do not exist.

Limits:

- A pair row written before schema version 0028 has no record and is shown as
  degraded. A sealed investigation cannot run extractors again, so its pair
  signals stay degraded in each new attribution run. Stored attribution runs and
  signed evidence packets do not change.
- A run that failed and wrote no row for an account cannot be seen from the
  rows. A pair value computed without that account is not marked.
- The language profile, the sample size limit and the account count of an
  attribution job do not use the run state.

Two account identifiers that differ only in letter case or accents are one
identity, as for seed accounts (the database collation decides; see
[Table collation](DEPLOYMENT.md#table-collation)). Whether
trailing spaces count also depends on that collation. When an extractor writes
two spellings of one identity, the later row supersedes the earlier one.
Nothing is deleted.

This rule covers account and pair features. Event features have one row for each
event. Two event rows with one identity can stay active side by side.

---

## Ingest (Apify)

Supported actors (upload their dataset JSON). An uploaded X export stays supported:
you run the scrape yourself in Apify and upload the file.
Completed-run import does not support X (see [below](#x-is-not-supported-for-completed-run-import)).


| Platform | Typical actors | Pipeline |
|----------|----------------|----------|
| Twitter / X | `apidojo/tweet-scraper`, profile/user scrapers | existing Twitter extractors |
| Instagram | `apify/instagram-scraper`, `apify/instagram-post-scraper`, `apify/instagram-profile-scraper` | stylometric + temporal Instagram + shared pair extractors |
| Reddit | `trudax/reddit-scraper-lite` (and native listings) | stylometric + temporal + Reddit account-metadata + shared pair extractors |
| Bluesky | `fatihtahta/All-In-One-Bluesky-Scraper`, `cryptosignals/bluesky-scraper` (AT Proto `text` / `createdAt` / `authorHandle`) | stylometric + temporal Bluesky + shared pair extractors |
| Mastodon | `newpo/mastodon-scraper` (public API `text` / `createdAt` / `author.acct`; `mastodon.social` plus acct/instance hints, not every federated host) | stylometric + temporal Mastodon + shared pair extractors |
| TikTok | `clockworks/tiktok-scraper` (caption `text` / `createTimeISO` / `authorMeta.name` / `webVideoUrl`) | stylometric + temporal TikTok + shared pair extractors |
| YouTube | `streamers/youtube-scraper` + `streamers/youtube-comments-scraper` (titles, descriptions, and comments as text; not a tweet-like timeline) | stylometric + temporal YouTube + shared pair extractors |
| Facebook | `apify/facebook-posts-scraper` (public-page `text` / `time` / `user.name`; no cookies, no personal profiles) | stylometric + temporal Facebook + shared pair extractors |

LinkedIn, Telegram, and Discord stay `400 unsupported_export` unless added later.

### `POST /investigations/:id/ingest/apify`

Requires capability token. Requires `status: active`.

Auto-detects Twitter, Instagram, Reddit, Bluesky, Mastodon, TikTok, YouTube, and Facebook items (mixed uploads split).
Archives raw JSON and runs the matching extractor pipeline (as a Workflow instance
when `INGEST_WORKFLOW` is bound; inline otherwise).

### `POST /investigations/:id/ingest/apify-run`

Requires an active investigation, its capability token, and an Apify
credential in the `X-Apify-Api-Token` header. Use a scoped credential that can
read the run and dataset. The credential stays in request memory. This route
imports a successful, completed run from an Actor in the table below.
The browser can supply this credential through **Connect Apify** on a configured
Web Worker. Direct API callers use the header.

Send a run ID and UTC dates to preview an import:

```json
{"platform":"instagram","runId":"ExampleRunId","start":"2026-12-01","end":"2026-12-08"}
```

The start is inclusive. The end is exclusive. `platform` is required. X is not
supported (see below).
The preview intersects the dates with the investigation's bounds. It accepts
rows for active seeds on the selected platform and deduplicates source IDs.
A profile or list snapshot uses the run's finish time for the date check.
It reads up to 500 dataset rows, or the operator's ingest item limit if lower,
plus one row to check for truncation. Dataset reads have an 8 MiB total byte
limit and share a 20-second timeout with the run metadata request. If a read
reaches either limit, the import keeps the rows read so far and records
`truncated: true` with `truncated_reason` set to `item_cap` or `byte_budget`.
The response includes the Actor build, coverage counts and `previewDigest`.
A preview makes no evidence writes.

To confirm, add `previewDigest` to the same request. If the reviewed
projection or scope changed, the API returns `409 stale_apify_preview`.
The archive keeps the projected source fields needed for evidence.
The manifest records the platform, Actor, build, run, dataset, window,
preview hash and counts. Imported timelines are partial collections.

Provenance limit. The Actor, build and run IDs come from Apify run metadata.
Apify lets the token holder append to a finished run's dataset and overwrite
its `INPUT` record, so those IDs do not prove the Actor produced every row.
The import compares the `modifiedAt` of the dataset and of the run's input
store with the run's `finishedAt`, for every Actor. It refuses with
`409 apify_storage_modified` if either changed more than 60 seconds after the
run finished, and with `422 apify_provenance_unverifiable` if Apify omits a
time. The manifest records `run_finished_at`, `dataset_modified_at` and
`input_store_modified_at`. This
check cannot detect a change made inside that 60-second window or before the
run finished. It does not verify the Actor's output.

Confirmation returns an ingest `jobId`. Repeating the request for the same
run in the same investigation returns the existing queued, running or
completed job. A failed job does not block a retry: confirming again starts a
new job and keeps the failed one as a record. Check it with [ingest job status](#get-investigationsidingest-jobsjob_id).

| `platform` | Allowed Actor | Seed identifier |
| --- | --- | --- |
| `instagram` | `apify/instagram-post-scraper` | Instagram handle |
| `reddit` | `harshmaur/reddit-user-scraper` | Reddit username |
| `bluesky` | `cryptosignals/bluesky-scraper` | Full Bluesky handle |
| `mastodon` | `newpo/mastodon-scraper` | Full `user@instance` |
| `tiktok` | `clockworks/tiktok-profile-scraper`, `clockworks/tiktok-scraper` | TikTok handle |
| `youtube` | `streamers/youtube-scraper`, `datasaurus/youtube-comments` | Channel ID, or handle for uploads. Comments require the author channel ID and an absolute timestamp. |
| `facebook` | `apify/facebook-posts-scraper` | Numeric ID of a public Page |

`trudax/reddit-scraper-lite` is not allowed: it needs a Reddit `sessionToken`
to read a user profile, and Common Thread refuses logged-in runs. A run of it
returns `422 unsupported_apify_run`. The upload path still reads its rows.

### X is not supported for completed-run import

Because of X's terms of service, Common Thread does not connect to X
collection. A completed-run import of an X Actor run returns
`422 apify_x_not_supported`. So does `platform: "twitter"`.
If you want X data, run the scraping yourself, directly in Apify, under your
own Apify account and responsibility. Then upload the exported JSON file with
[`POST /investigations/:id/ingest/apify`](#post-investigationsidingestapify).
That upload path stays supported. See
[docs/APIFY-PLATFORM-POLICY.md](APIFY-PLATFORM-POLICY.md).

| Code | Status | Meaning |
| --- | --- | --- |
| `apify_x_not_supported` | 422 | The run is an X Actor run, or `platform` is `twitter`. |
| `unsupported_apify_platform` | 400 | `platform` is missing or not supported. |
| `unsupported_apify_run` | 422 | The run's Actor is not approved for the selected platform. |
| `apify_logged_in_run` | 422 | The run's `INPUT` carries login material. The message names the key path, never the value. |
| `apify_input_unverifiable` | 422 | The run's `INPUT` could not be verified: no store ID, no `INPUT` record (404), a record over 64 KiB, invalid JSON, a value that is not an object, nesting deeper than 32 levels, or a resurrected run. |
| `apify_storage_modified` | 409 | The dataset or the input store changed more than 60 seconds after the run finished. |
| `apify_unavailable` | 502 | Apify returned a 5xx, a redirect or an unusable response. |

### Logged-in runs are refused

Common Thread imports only logged-out runs. For every Actor, the import reads
the run's `INPUT` record (`/v2/key-value-stores/{id}/records/INPUT`, up to
64 KiB) and refuses the run if it carries login material. The scoped
credential must be able to read that record. The check fails closed: a
missing, unreadable or non-object `INPUT` refuses the run with
`apify_input_unverifiable`.

A key counts as login material when its value is set (a non-empty string,
array or object, a non-zero number, or `true`) and its name, at any depth, is
one of: `cookie`, `cookies`, `session`, `sessionToken`, `sessionId`, `login`,
`password`, `passwd`, `auth`, `authorization`, `bearer`, `token`,
`accessToken`, `credentials`, `apiKey`, `csrf`, `sid`; or contains `cookie`,
`password`, `passwd`, `sessionId`, `sessionToken`, `accessToken`, `authToken`,
`apiKey`, `csrf`, `bearer`, `authorization`, `authHeader` or `credential`; or
ends with `token`, `session`, `secret`, `jwt` or `pwd`. Case, `-` and `_` do
not matter. Only key names are matched, never string values. The import also
keeps a per-Actor list of declared login fields (none is declared now). Any non-empty `headers` or
`payload` on a `startUrls` item is refused for every Actor. An empty value
passes, so `sessionToken: ""` is accepted. `proxyConfiguration` is Apify proxy
settings, not a platform login, and is accepted. The import does not look
inside `customLabels`, because its keys are chosen by the user. The error
never repeats an input value, and it shows a key name that could itself hold a
secret as `?`.

An `INPUT` nested deeper than 32 levels, and a run that Apify resurrected
(`stats.resurrectCount` above 0), return `apify_input_unverifiable`.

Limit. This check finds an honest mistake. It does not stop a token holder who
hides a login. A token holder can overwrite `INPUT` while the run is in
progress, and Apify keeps no fixed copy of the input the run started with. The
unmodified-since-finish check cannot see a change made before the run
finished or inside the 60-second window. An Actor can also log in by a field
this rule does not name. A custom proxy URL that holds credentials is not
login material under this rule and is not refused.

### `POST /investigations/:id/ingest/apify-twitter`

Requires capability token. Requires `status: active`.

Default Twitter ingest in Workers and Node downloads images with a 15-second
limit for headers and body and an 8 MiB encoded byte limit. A download that
times out or exceeds the byte limit contributes no fingerprint. Ingest
computes SHA-256 for a complete download within these limits.

The bounded zune decoder computes dHash, fixed-point pHash, and color palettes
for static PNG and JPEG with supported pixel layouts. It allows up to 4,000,000
pixels, 8,192 pixels on each side, 32 JPEG scans, and 48 MiB of WebAssembly
memory per image. JPEG must end at its end-of-image marker. If the decoder
declines an image, such as a damaged file or a WebP, GIF, or animated PNG,
ingest keeps the SHA-256 and counts a `decode_failed`.

New corpus pHash values have a `v2:` prefix. Earlier values are unprefixed.
Pair extractors compare pHash values only within the same version. See
[IMAGE-DECODER-EVALUATION.md](IMAGE-DECODER-EVALUATION.md).

The `posted_image_corpus` run records collection coverage in
`extractor_runs.configuration_json.image_decode`. The `skipped_by_cap` count
covers images that still need enrichment after the download limit is reached.
The `decode_failed` count includes rejected formats, images above the pixel
limit, and errors from the decoder. The hash null rates use downloaded images
as the denominator. The palette null rate uses downloaded posted images.
A rate is `null` when its denominator is zero.

Upload an Apify Twitter export. Always archives raw JSON and runs the full
extractor pipeline (as a Workflow instance when `INGEST_WORKFLOW` is bound;
inline otherwise).

The manifest records uploaded Twitter timelines with `coverage: "partial"`.
A separate check at the source is needed before treating a missing post as a
deletion. New attribution runs exclude unverified deletion events from older
timeline comparisons.

### `POST /investigations/:id/ingest/apify-instagram`

Same contract as Twitter, forced Instagram parse (official Apify Instagram
scraper / post scraper / profile scraper JSON).

### `POST /investigations/:id/ingest/apify-reddit`

Same contract as Twitter, forced Reddit parse (native listings or
`trudax/reddit-scraper-lite` rows).

### `POST /investigations/:id/ingest/apify-bluesky`

Same contract as Twitter, forced Bluesky parse (`text` + `createdAt` +
`authorHandle` / `author.handle`, `at://` uri, `bsky.app` url).

### `POST /investigations/:id/ingest/apify-mastodon`

Same contract as Twitter, forced Mastodon parse (`text` + `createdAt` /
`created_at` + `author.acct`, `mastodon.social` url or `/users/.../statuses/`
uri). Federated instance hosts are not treated as known unless the row
carries acct/instance/tool hints.

### `POST /investigations/:id/ingest/apify-tiktok`

Same contract as Twitter, forced TikTok parse (`text` caption + `createTimeISO`
/ `createTime` + `authorMeta.name` + `webVideoUrl`).

### `POST /investigations/:id/ingest/apify-youtube`

Same contract as Twitter, forced YouTube parse. Authored text is video titles
plus descriptions plus comments (`streamers/youtube-scraper` and
`streamers/youtube-comments-scraper`). Comments without a parseable timestamp
still contribute stylometric text.

### `POST /investigations/:id/ingest/apify-facebook`

Same contract as Twitter, forced Facebook public-page parse (`text` + `time` /
`timestamp` + `user.name` / `pageName` + `facebookUrl`). Personal profiles,
session cookies, likes, friends lists, and emails are out of scope.

**Content types**

- `application/json`,  array of items, or `{ "items": [...] }` / `{ "data": [...] }`
- `multipart/form-data`, up to 16 `file` fields containing JSON

The API and web proxy limit the full request body to 8 MiB. This includes
multipart boundaries and fields. Both return `413 body_too_large` above
that limit. The API returns `413 too_many_files` above the file count limit.

**Response `400` `ingest_cap_exceeded`**: item count exceeds `MAX_INGEST_ITEMS`
(default 5000 per request; wrangler var). Split the upload.

A named route returns `400 unsupported_export` if it detects items from another
platform. Use `/ingest/apify` for uploads that contain multiple platforms.

**Response `202`**:  job delegated to the ingest Workflow (`delegatedToWorkflow: true`).  
**Response `200`**:  inline pipeline completed.

Response includes `jobId` for status polling.

**Response `503`** `busy_retry`: a manifest write passed its time limit (10
seconds for an inline ingest), or an inline ingest met a database lock wait
timeout or a deadlock. Read the next section before you retry.

### An inline ingest that does not finish

An ingest is inline when the Worker has no `INGEST_WORKFLOW` binding. This
applies to the upload routes and to completed-run import.

- After `503` `busy_retry`, or after any other `5xx` answer, the artifact and
  its manifest line may or may not be stored. A write that passed the time limit
  can still finish later. After a lock wait timeout or a deadlock, the parts that
  were stored before the error stay stored.
- The answer has no job id. There can be a `failed` job, or no job.
- Before you retry, read `GET /manifest?investigation=:id`. If you have a job
  id, you can also read `GET /investigations/:id/ingest-jobs/:job_id`. No route
  lists the jobs.
- A retry is a new job with a new job id. If the first line was stored, the same
  upload adds a second line with the same artifact hash. The first line does not
  change. For completed-run import this is true when the dataset did not change.
- Feature rows with the same identity and extractor version are superseded, not
  doubled.

With `INGEST_WORKFLOW` and `MANIFEST_COORDINATOR` bound, a Workflow step that
runs again uses the same append key, so it adds no second line. A second request
is a new job and adds its own lines. For an encrypted investigation, the request
that starts the job writes the uploaded artifact first, and that write can also
answer `busy_retry`.

### `GET /investigations/:id/ingest-jobs/:job_id`

Requires capability token.

Poll ingest job status. Status reads bypass Hyperdrive query cache (fresh
transaction) so `completed` is visible as soon as the job finishes.

**Response `200`**:  `{ job: { status, item_count, manifest_hashes, error_message, ... } }`
(`error_message` is sanitized; SQL/driver strings are replaced with a generic line.)

---

## Attribution

Requires `AI_GATEWAY_URL` and `ANTHROPIC_API_KEY` on the Worker.

### `POST /investigations/:id/attribute`

Requires capability token. Requires `status: active`.

Run attribution for all active seed pairs (or a filtered subset).
The body limit is 8 MiB. The API and web proxy return
`413 body_too_large` above this limit.

Uses Claude deployment credentials or caller-supplied credentials for Claude or OpenAI.

| Query / body | Description |
|--------------|-------------|
| `provider` (JSON body) | `anthropic` for Claude or `openai`. Omit for the legacy Claude flow. An OpenAI API key also selects OpenAI when `provider` is omitted. |
| `skipTriage=true` | Skip triage model |
| `accountFilter=a,b` | Restrict to listed accounts |
| `maxRetries` | Reasoning retry cap (default 3, maximum 5; larger values are clamped, non-positive or non-integer values use the default) |
| `randomizationSeed` | Reproducible signal-table shuffle (§7.4.1) |

**Response `400` `pair_cap_exceeded`**: canonical pair count
(`n*(n-1)/2` over active seeds, or over the accounts the `accountFilter` resolves
to, which includes previously removed seeds) exceeds
`MAX_ATTRIBUTION_PAIRS` (default 1225 = C(50,2); wrangler var). Checked
before credential resolution / LLM work. Narrow the filter or raise the var.

**Caller credentials**

| Provider | Key header | Equivalent JSON fields |
| -------- | ---------- | ---------------------- |
| Claude | `X-Anthropic-Api-Key` | `anthropicApiKey` or `anthropic_api_key` |
| OpenAI | `X-OpenAI-Api-Key` | `openaiApiKey` or `openai_api_key` |

For direct API access, send the selected provider and its key. Leave the
gateway URL empty. For Cloudflare AI Gateway, send `X-AI-Gateway-Url` and any
required Run token in `X-CF-AIG-Token`. The matching JSON fields are
`aiGatewayUrl` / `ai_gateway_url` and `cfAigToken` / `cf_aig_token`.
Use the Cloudflare provider base ending in `/anthropic` for Claude or
`/openai` for OpenAI. Legacy Claude callers can still supply an explicit
direct API URL or select gateway billing with a Run token. Claude keeps
its existing Run-token precedence. OpenAI requires its API key and uses
a supplied Run token only to authenticate to Cloudflare.

Caller requests use only their supplied credentials. Keys are used only
for that request. Selecting OpenAI never sends a Claude credential or
starts an attribution Workflow. Deployment credentials remain Claude-only
and are unavailable when `PUBLIC_BYOK_ONLY` is enabled.

OpenAI uses GPT-6 Luna for triage and GPT-6.2 Sol for reasoning.
Operators can set `OPENAI_TRIAGE_MODEL` and `OPENAI_REASONING_MODEL`
to Responses models that support `none` and `medium` reasoning effort,
respectively. If an override model rejects `reasoning.effort`, set
`OPENAI_TRIAGE_EFFORT` and `OPENAI_REASONING_EFFORT` to `omit` to leave the
field out; other accepted values are `none`, `minimal`, `low`, `medium`,
`high` and `xhigh` (defaults `none` and `medium`). OpenAI requests set `store: false`. On the OpenAI gateway
route, requests also ask Cloudflare to skip the cache and omit prompt and
response payloads from its logs. Provider retention policies still apply.

**Response `200`**: `{ investigationId, pair_count, provider, credential_source, runs: [...] }` for inline runs.
A run with a provider transport error has `transport_failure: true` and
an `insufficient` confidence band.
A pair with zero scoped signals includes `warning: "no_scoped_signals"`.
The stored run summary also records this warning.

**Response `202`** (VPC with attribution executor, server credentials only):
`{ investigationId, jobId, status, mode: "async" }`. Poll
`GET /investigations/:id/attribution-jobs/:job_id` for completion. BYOK
requests and environments without the executor use the synchronous `200` path.

### `GET /investigations/:id/attribution-jobs/:job_id`

Requires capability token.

Poll async attribution job status.

**Response `200`**: `{ job: { status, pair_count, error_message, … } }`
(`error_message` is sanitized; SQL/driver strings are replaced with a generic line.)

`pair_count` is the number of rows the job wrote, counted at the end. It is not
the number of planned pairs. A job over `n` accounts plans `n(n-1)/2` pairs; if
`pair_count` is lower, some pairs have no row.

A job stops as `failed` when the account set or the manifest changes while it
runs, when it has no stored pair plan (it was planned before an upgrade), or when
its stored options cannot be read. Rows already written stay. Start attribution
again.

### `GET /investigations/:id/runs`

Requires capability token.

List attribution runs (summary fields only).

Alias: `GET /investigations/:id/attribution-runs`

### `GET /investigations/:id/runs/:run_id`

Requires capability token.

Single attribution run with parsed `output` object (claims, alternatives,
declined pairs, triage, methodology metadata). Does not include raw
`output_json` string.

When the Worker declines a pair because a model response failed a check, or
because the model call failed, the stored reason is a fixed text and a code in
parentheses, for example `(response_not_json)`. The codes are in
`implementation/reason-codes.ts`. The reason holds no text from the response or
from the gateway. The reasons that the model writes in a response that passes
the checks (claims, declined pairs and triage) are model text.

Runs, signed packets and failed extractor runs from before this change keep
their old texts. An old text can hold part of a model response or of an error
message. The Worker does not rewrite them.

---

## Evidence packet (§8.1)

### `GET /investigations/:id/packet`

Requires capability token.

Build an investigation-level evidence packet from the **latest** attribution
run (convenience route; same JSON shape as the per-run packet below).

| Query | Response |
|-------|----------|
| _(default)_ | JSON packet |
| `format=markdown` | `text/markdown` body |
| `practitioner` | Practitioner identity string for cover metadata |
| `redact=false` | Disable control-account pseudonymization |
| `redact_account` | Repeatable; redact specific account handles |

**Response `404`**: no attribution runs exist for this investigation.

### `GET /investigations/:id/packet/:run_id`

Requires capability token.

Build an evidence packet for one attribution run.

| Query | Response |
|-------|----------|
| _(default)_ | JSON packet (`format_version`, `cover`, `narrative`, `signal_appendix`, `manifest_extract`, `methodology_metadata`, `markdown`, `packet_signature`, …) |
| `format=markdown` | `text/markdown` body |
| `format=pdf` | `application/pdf` (rendered with PDF/A-2b settings by `containers/pdf-worker/`; conformance is not guaranteed, see [PDF-A.md](PDF-A.md); requires `PDF_WORKER_URL` on VPC) |

**Response `503`** for `format=pdf` when PDF container is not configured.

The hosted container tier is suspended, so `format=pdf` on the hosted API is not available. A self-hosted deploy still returns 503 when its own PDF container is not configured.

The `markdown` field is the canonical form of the packet; PDF is a derived view.
Pair and investigation packets list cited signals whose rows could not be
loaded in `missing_signal_ids` and in the Markdown appendix.
`manifest_signature_status` follows the same rule as `GET /verify`:
`valid_signatures` counts only records that verify, match the manifest hash
stored at seal (`matches_seal`) and are by the trusted key.
`untrusted_signatures` counts valid records by any other key, `key_checked` says
whether a trusted key was known, and `key_error` reports a malformed key.

Per §8.1.3, when a signing key (`SIGNER_PRIVATE_KEY`) is configured the default
JSON packet also carries a **detached Ed25519 signature** over that canonical
Markdown in `packet_signature` (`{ algorithm, publicKey, packetSha256, signedAt,
signerId?, signature }`); when no key is configured `packet_signature` is `null`
and the Markdown can be signed offline with `npm run sign:packet -- --key
key.txt packet.json` (same `packet_signature` shape as the Worker). Verify an
exported or offline-signed packet with
`npm run verify:packet -- packet.json` (or pipe the JSON on stdin); it recomputes
the Markdown SHA-256 and checks the signature with no archive or Worker access.
The `format=markdown` and `format=pdf` responses are derived views; verify the
signature against the canonical Markdown in the JSON packet (a reproducible PDF
pipeline is required to verify against the PDF, per §8.1.3).

---

## Archive

### `GET /manifest`

List manifest entries for one investigation. Requires capability token.

| Query | Description |
|-------|-------------|
| `investigation` | Investigation ID (**required**) |

### `GET /signatures`

List manifest signature records for one investigation. Requires capability token.
The Worker writes a record when an investigation is sealed (or when a packet is
built for a sealed investigation) and `SIGNER_PRIVATE_KEY` is set. Without that
key, or when the manifest changed after seal, the list is empty unless an operator signed the manifest with
`ManifestSigner` (`implementation/archive/signing.ts`).

| Query | Description |
|-------|-------------|
| `investigation` | Investigation ID (**required**) |

### `GET /verify`

Verify manifest signatures for one investigation. Requires capability token.

Each signature is checked against the manifest as it is now. A record counts
(`validSignatures`) only when all of these hold:

1. It verifies against the current manifest bytes.
2. The current manifest hash equals the hash stored at seal
   (`investigations.sealed_manifest_sha256`, in MySQL, outside the bucket).
   `matchesSeal` reports this. A row with no stored hash (sealed before
   migration 0025, or not sealed) counts nothing; a repeat seal stores it. This
   stops a bucket writer from copying another investigation's manifest and
   sidecar over this one.
3. When a trusted key is known, it is by that key.

The trusted key is the public key of `SIGNER_PRIVATE_KEY`; with no usable
private key it is `SIGNER_PUBLIC_KEY`. `keyChecked` is `true` when one is
known. A valid record by another key is `untrustedSignatures` (for example one
a bucket writer added). With neither key set, `keyChecked` is `false`: nothing
is compared, any self-consistent record that matches the seal counts, and you
must compare `publicKey` in `GET /signatures` to the signer's published key
yourself. A key that is set but malformed is reported as `keyError: true`; it
is never read as "no key". `reasons` lists each record and why it does not
count.

`allValid` is `true` when `matchesSeal` is true, at least one record counts,
and every other record verifies but is by another key (old-key records after a
rotation). It is `false` when there are no signatures, which is the state of an
active investigation and of a sealed one on a deployment with no
`SIGNER_PRIVATE_KEY`, and when the manifest changed after seal or a record does
not verify. It does not check the archived artifact bytes.

| Query | Description |
|-------|-------------|
| `investigation` | Investigation ID (**required**) |

---

## Debug

Development visibility endpoints; not part of the methodology deliverable.

### `GET /debug/ingest?investigation=:id`

Requires capability token.

Extractor visibility vs manifest entries for an investigation.

### `GET /debug/manifest?investigation=:id`

Requires capability token.

Raw manifest breakdown (with/without `account` field).

---

## VPC container endpoints

Not called directly in normal operation; invoked by the Worker over Workers VPC.
The ingest container and the remote manifest append route were removed in #379
(PR B2); ingest is a Workflow.

### PDF container (`containers/pdf-worker/`)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Health check |
| `POST` | `/render` | HTML → PDF with PDF/A-2b settings (`PdfRenderHandoff`; conformance not guaranteed) |

Configured via `PDF_WORKER_URL` (e.g. `http://json-pdf:8081/render`) and
`VPC_PDF` binding (`common-thread-pdf`). Auth: `PDF_SECRET` (required).

See `containers/pdf-worker/README.md`.

---

## Not implemented

| Route | Notes |
|-------|-------|
| Token recovery / rotation | Lost tokens cannot be reset; create a new investigation |

---

## Secrets and bindings

| Name | Purpose |
|------|---------|
| `DB` | Hyperdrive → MySQL |
| `ARCHIVE` | R2 archive bucket |
| `INGEST_WORKFLOW` | Workflow → `IngestWorkflow` (needs `MANIFEST_COORDINATOR`) |
| `VPC_PDF` | Workers VPC → PDF container (`json-pdf`) |
| `AI_GATEWAY_URL` | Attribution (secret; optional if users BYOK) |
| `ANTHROPIC_API_KEY` | Attribution (secret; optional if users BYOK) |
| `WORKFLOW_HANDOFF_SECRET` | Wraps the investigation key in Workflow params (secret; encrypted ingest and attribution) |
| `PDF_SECRET` | PDF container auth (secret; required for `?format=pdf`) |
| `SIGNER_PUBLIC_KEY` | The trusted public key for `GET /verify` and packets when there is no usable `SIGNER_PRIVATE_KEY`. Without either key, any self-consistent record counts |
| `SIGNER_PRIVATE_KEY` | In-Worker Ed25519 signing (secret; optional): evidence packets (§8.1.3) and the manifest of a sealed investigation (§3.1.3). `GET /verify` trusts only records by its public key (and only those matching the manifest hash stored at seal). When unset, packets export unsigned, no manifest signature is written, and `GET /verify` does not check the key |
| `SIGNER_ID` | Optional signer identity recorded in packet and manifest signatures (var) |

Vars: `PDF_WORKER_URL`, `TRIAGE_MODEL`, `REASONING_MODEL`,
`CORS_ALLOWED_ORIGINS`.
