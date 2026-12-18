# Common Thread components

A map of every distributable component: what it is, how you install/run it, its
license, and when you'd reach for it. Companion to the hosted-release readiness
report (`docs/PUBLIC-RELEASE.md`) and the deep-dive tracked in
[#188](https://github.com/skyphusion-labs/common-thread/issues/188).

Common Thread is dual-licensed: the methodology paper (`paper/`) is **CC-BY-4.0**,
the reference implementation (`implementation/`) is **AGPL-3.0** (see `NOTICE`).
The offline evidence toolchain is carved out as **MIT** so courts, journalists,
and OSINT practitioners can verify packets without adopting the AGPL network
service.

## Offline evidence toolchain (third-party facing)

These let a stranger validate a Common Thread evidence packet with no clone, no
Worker, no database -- just Node ≥ 18.

| Component | Install / run | License | When to use |
|---|---|---|---|
| `@skyphusion/common-thread-verify` | `npx @skyphusion/common-thread-verify <packet.json>` | MIT | Verify a signed evidence packet's Ed25519 signature offline. The canonical third-party path (courts, journalists). |
| `scripts/verify-packet.mjs` | `node scripts/verify-packet.mjs <packet.json>` (repo) / `npm run verify:packet` | AGPL repo, MIT-mirrored logic | Monorepo twin of the package; same output. For repo devs. |
| `scripts/keygen.mjs` | `npm run keygen` (repo) | git-only | Generate an Ed25519 signer keypair (32-byte base64 seed + public key). |
| `scripts/sign-packet.mjs` | `node scripts/sign-packet.mjs --key <seed> <packet.json>` (repo) | git-only | Offline-sign a packet's `packet_signature` with a held private key. |

**Verifier contract** (`bin/common-thread-verify.mjs`): reads packet JSON from a
path or stdin; recomputes SHA-256 over the packet's canonical `markdown`;
verifies the detached Ed25519 `packet_signature` over the canonical-JSON payload.
Exit codes: **0** valid, **2** invalid/unsigned, **1** usage error. Never prints
or requires a private key. The verifier checks the signature against the
`publicKey` inside the packet. It does not compare that key to a trusted one:
check `publicKey` against the signer's published key yourself. The signature
covers the `markdown` field only; other JSON fields are not covered.

**Parity guarantee.** `packages/common-thread-verify/lib/crypto.mjs`,
`scripts/verify-packet.mjs`, and `implementation/archive/signing.ts` share one
canonical-JSON encoding and one signed-payload shape. Verified end-to-end
(keygen → sign → verify) across the repo script and the package bin, plus the
three negative cases (tampered / unsigned / bad-signature); fixtures live in
`packages/common-thread-verify/test/fixtures/`.

**Registry status (2026-08-04):** **published**
[`@skyphusion/common-thread-verify@0.1.0`](https://www.npmjs.com/package/@skyphusion/common-thread-verify)
via tag `verify-v0.1.0` (provenance-attested). Third-party path:

```bash
npx @skyphusion/common-thread-verify packet.json
```

Further package bumps use the same `verify-v*` tag workflow.

## Reference implementation (self-host / adopt the service)

AGPL-3.0. Deploy from git + wrangler; not npm libraries.

| Component | Path | Notes |
|---|---|---|
| Backend Worker | `implementation/workers/` | HTTP surface (`docs/API.md`); capability-token auth; archive → extract → reason pipeline. |
| Web UI | `web/` | Vanilla JS/HTML/CSS planner; BYOK attribution (visitor-supplied Anthropic key / AI Gateway). |
| Deterministic extractors | `implementation/extractors/` | Stylometric, temporal, network, visual, metadata-leakage, cross-platform, account-metadata. No LLM. |
| Attribution reasoner | `implementation/reasoner/` | §7 triage + reasoning; citation-required; declines rather than guesses. |
| Archive / signing | `implementation/archive/` | Content-addressed R2 store; append-only manifest; Ed25519 packet signing in the Worker when `SIGNER_PRIVATE_KEY` is set. `ManifestSigner` can sign and verify a manifest, but no Worker route signs one. |
| MySQL schema | `mysql-schema.sql`, `mysql-migrations/` | Applied via `npm run db:migrate`. |

## Containers (deploy-from-git, GHCR)

Private image, not npm. `containers/pdf-worker` -- VPC-reached from the Worker
(`VPC_PDF`), bearer-authed. Ingest and server-key attribution are not containers:
they run as the `IngestWorkflow` and `AttributionWorkflow` Cloudflare Workflows
(`implementation/ingest/workflow.ts`, `implementation/attribution/workflow.ts`).
The ingest container, its image, its bearer secret and the remote manifest append
route were removed in #379 (PR B2); manifest appends now go through the
`ManifestCoordinator` Durable Object with an idempotency key. Adopters need the
PDF container only for `?format=pdf`; the inline Worker path runs ingest without a
Workflow binding for small exports.

## Explicit non-publish (unless Conrad expands scope)

- Full Worker / web UI / MySQL schema -- git + wrangler (AGPL network service).
- Apify scrapers / `twitter_scrapes` fixtures -- not npm libraries.
- Container images -- GHCR, not npm.

If multiple CLIs come to need shared types (packet schema, canonical hash), the
right move is a small `@skyphusion/common-thread-packet` MIT library rather than
publishing the `implementation/` tree.

## #188 status

| Workstream | Status |
|---|---|
| A1 inventory (`docs/COMPONENTS.md`) | **done** |
| A2 verifier tests + clean-room lint + parity | **done** (package suite; CI `verify-package`) |
| B1 publish `@skyphusion/common-thread-verify` | **done** `0.1.0` / `verify-v0.1.0` |
| B2 keygen / sign-packet npm packages | **parked** (git-only CLIs remain; open a new issue if adopters need `npx` for sign) |

B1 closes the original "publish the offline verifier" goal. B2 is optional product
expansion, not a public-announce blocker for #187.
