# TODO

Planned and queued work for Common Thread. Items grouped by area; within each area, roughly ordered by priority. Session-by-session context (what got done when, what's mid-flight) lives in commit messages and the working notes, not here. This file is the durable backlog.

## Implementation

### Test coverage, extractor layer

The reasoner module has full coverage in `tests/reasoner/`. Extractor integration suites exist for account-metadata-pair, engagement, engagement-parse, priority-features, runner, apify-tweet-fields, and twitter-scrapes (see `tests/extractors/`). Per-extractor checkbox coverage below reflects what is still missing beyond those suites.

- [x] Stylometric account extractor: `tests/extractors/stylometric-twitter.test.ts` (+ burrows delta in `pair-extractors.test.ts`)
- [x] Temporal extractors: burst, cadence-jsd, active-hour-jsd, quiet-period (partial; see `tests/extractors/`)
- [x] Network extractors: follower-overlap, mutual-follow (partial; see engagement + runner suites)
- [x] Visual extractors: profile, banner, posted (`profile-banner-visual.test.ts`); color-palette via ingest wiring in sprint tests
- [x] Cross-platform extractors: `tests/extractors/cross-platform-pairs.test.ts`
- [x] Metadata-leakage extractors: `tests/extractors/metadata-leakage-pairs.test.ts`

### Worker HTTP API

Implemented in `implementation/workers/index.ts`. Full reference:
`docs/API.md`.

- [x] `POST` / `GET` / soft-`DELETE` `/investigations/:id/seeds`
- [x] `GET /investigations/:id/features` (account, pair, category, scope filters)
- [x] `POST /investigations/:id/attribute`
- [x] `GET /investigations/:id/runs` and `GET /investigations/:id/runs/:run_id`
- [x] `GET /investigations/:id/packet/:run_id` (JSON, `?format=markdown`, `?format=pdf`)
- [x] Apify Twitter ingest + ingest job status
- [x] Apify Instagram + Reddit ingest (`POST /ingest/apify` auto-detect; dedicated `/apify-instagram` and `/apify-reddit`).
- [x] Apify Bluesky ingest (`/apify-bluesky`; stylometric + temporal).
- [x] Apify Mastodon ingest (`/apify-mastodon`; stylometric + temporal; `mastodon.social` + acct/instance hints).
- [x] Apify TikTok ingest (`/apify-tiktok`; stylometric + temporal; clockworks caption/timestamp/author).
- [x] Apify YouTube ingest (`/apify-youtube`; stylometric + temporal; titles, descriptions, and comments as text).
- [x] Apify Facebook public-page ingest (`/apify-facebook`; stylometric + temporal; no cookies). LinkedIn / Telegram / Discord stay `400 unsupported_export`.
- [x] Manifest, signatures, verify, debug endpoints

Still queued:

- [x] `DELETE /investigations/:id` (active only; MySQL graph + manifest sidecars; retains sha256/ blobs)
- [x] Detached Ed25519 signing on evidence-packet export route (§8.1.3) (issue #71: `SIGNER_PRIVATE_KEY` opt-in; verify via `npm run verify:packet`)

### Paper §8 evidence packet builder

- [x] v1 builder: `implementation/reporting/evidence-packet.ts` (JSON + Markdown)
- [x] PDF/A-2b via self-hosted `containers/pdf-worker/` (wkhtmltopdf + Ghostscript)
- [x] veraPDF validation in CI (`npm run validate:pdfa`, job `pdfa-validation`)
- [x] Court-specific PDF/A profile variants documented (`docs/PDF-A.md`; v1 ships 2b only)

### Paper §4.4.3 / §4.4.4 engagement signals

Implemented: event extractors derive reply/repost/quote engagements from
per-account timeline artifacts; co-engagement and amplification pair
extractors run on the default Apify Twitter ingest when ≥2 accounts are
present. Likes/favorites are not collected in v1. See paper §6.4.6.

### Response latency (§4.2.2)

Active when `investigations.metadata_json` includes `triggering_events`
(API + web UI shipped in Sprint 6, #121).

### Color palette (§4.5.6)

Active: ingest builds `application/x-color-palette-corpus` artifacts
(Sprint 6, #120).

### Same-identifier cross-platform pairs (#153)

- [x] Migration 0011: tuple CHECK on `pair_features` / `attribution_runs`
- [x] `canonicalPlatformedPair` + seed resolution keep distinct platforms

## Tooling

### CI and type checking

- [x] Add `tsc --noEmit` step alongside `npm test` (`.github/workflows/typecheck.yml`)
- [x] GitHub Actions workflow for `npm test` and `tsc --noEmit` on push (`.github/workflows/ci.yml`)

### Docs maintenance

- [x] Windows docs removed; macOS/Linux only (`docs/SETUP.md`)

## Paper implementation gaps

Canonical audit + crew lanes: **`docs/PAPER-GAPS.md`**. Issues #139-#154
(label `paper-gap`). Intentionally excluded: open-world discovery, real-time
monitoring, per-language calibration datasets, empirical validation harness,
inter-rater tooling, red-team procedures, block/mute lists, visible emails,
share-card crawling, likes/favorites collection.

| Issue | Paper § |
|-------|---------|
| #139 | §4.3.4 code-switching / register patterns (**done**) |
| #140 | §4.3.5 typo and error patterns (**done**) |
| #141 | §4.5.1 / §6.2.5 pHash (**done**) |
| #142 | §6.2.3 pairwise JSD (sentence/punct/caps) (**done**) |
| #143 | §4.3.2-3 background TF-IDF / novelty n-grams (**done**) |
| #144 | §6.2.6 rarity-weighted bio / URL overlap (**done**) |
| #145 | §4.4.4 amplification vs control baseline (**done**) |
| #146 | §4.1.6 location geocoding (**done**) |
| #147 | §4.5.5 AI-generated face detector (**deferred** -- Workers cannot host model; see issue comment) |
| #148 | §4.5.4 image source_class (**done**) |
| #149 | §4.7.4 link shortener fingerprint (**done**) |
| #150 | §5.2.1 enforce time_bounds at ingest (**done**) |
| #151 | §5.5 re-collection and tombstones (**partial**, see #399) |
| #152 | §6.1.2 extractor version overwrite guard (**done**) |
| #153 | §4.5.3 / §4.6 same-identifier cross-platform pairs | done (migration 0011) |
| #154 | §5.4.4 optional archive dual-write | done (ARCHIVE_REPLICA + flag) |

### Methodology paper

- [x] §9 synthetic worked example (`examples/synthetic-network-case-study.md`); author's reserved case study remains in `paper/09-case-study-placeholder.md`
- [ ] §11.8 open problems pulled forward into this file as separate items if any become work this project will own.

### Implementation docs

- [x] Prompt version registry (`docs/PROMPT-VERSIONS.md`)
- [x] Schema migrations changelog (`mysql-migrations/README.md`; incremental scripts begin at 0007)

## Audience and outreach

### v1 stabilization

Checklist: **`docs/PUBLICATION.md`**.

- [ ] External reviewer pass on the methodology paper before arxiv / Zenodo submission → [PUBLICATION.md §2](docs/PUBLICATION.md#2-external-reviewer-pass)
- [x] Community maintainer transition plan (`docs/MAINTENANCE.md`; seeking named volunteers)
- [ ] Zenodo DOI for the methodology paper → [PUBLICATION.md §3](docs/PUBLICATION.md#3-zenodo-deposit-required)

(Items in this section are deliberately light. v1 is bring-it-to-the-finish-line work, not feature creep.)
