/**
 * Vitest config for Common Thread (two projects).
 *
 * The DB layer (implementation/db.ts -> mysql2/promise) fails to LOAD under
 * @cloudflare/vitest-plugin: the pool force-injects nodejs_compat v1,
 * where mysql2's `lru.min` does not resolve (Cannot destructure createLRU).
 * This is a TEST-HARNESS limitation, NOT a prod issue -- in production the
 * worker reaches MySQL via Hyperdrive using mysql2 with `disableEval: true` +
 * query() (Cloudflare's supported mysql2-in-Workers path) at the real compat
 * date, where it loads fine. So here, suites that touch the DB run in a NODE
 * project against a real MySQL (TEST_MYSQL_URL, a service container in CI); the
 * pure Workers-runtime suites stay in the workers pool. See issues #30, #46.
 *
 * The DB-backed suites that ALSO used `cloudflare:test` primitives were once
 * dark in both projects (#46). They now run in the node project: `env.ARCHIVE`
 * is an in-memory fake R2 (tests/helpers/fake-r2.ts), `fetchMock` is an undici
 * MockAgent shim (tests/helpers/undici-mock.ts), and `worker.fetch(req, env)`
 * is a direct handler call with a plain Node env (tests/helpers/test-env.ts).
 * Tradeoff: the fake R2 loses real R2-binding fidelity; it is the only path
 * that runs these suites at all and it recovers the real DB coverage. If a
 * subset ever needs real-R2 fidelity, run that subset in the workers pool as a
 * separate follow-up (#46).
 *
 * This file uses the `.mts` extension so Node/Vite load it as ESM.
 * `@cloudflare/vitest-plugin` is ESM-only and fails when the config is
 * bundled as CommonJS (vitest.config.ts without "type": "module").
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

// The image decoder is a Rust build (npm run build:image-decoder). A file that
// never decodes an image should not need it to LOAD (#518). Only when the build
// is absent do the projects below resolve `#image-decoder-wasm` to an inert
// stand-in, so non-decoder suites load and decoder suites fail at the first
// decode with a clear error. CI always builds the decoder first and must never
// run against the stand-in, so it refuses to start without the build.
const imageDecoderWasm = fileURLToPath(
  new URL(
    './implementation/collection/image-decoder/target/wasm32-unknown-unknown/release/ct_image_decoder.wasm',
    import.meta.url,
  ),
);
const imageDecoderBuilt = existsSync(imageDecoderWasm);
if (!imageDecoderBuilt && process.env.CI) {
  throw new Error(`Image decoder wasm not built (CI requires it): ${imageDecoderWasm}`);
}
const imageDecoderResolve = imageDecoderBuilt
  ? {}
  : {
      resolve: {
        alias: {
          '#image-decoder-wasm': fileURLToPath(new URL('./tests/helpers/image-decoder-unbuilt.ts', import.meta.url)),
        },
      },
    };

const testMysqlUrl =
  process.env.TEST_MYSQL_URL ?? 'mysql://root@127.0.0.1:3306/common_thread_test';

/** Miniflare Hyperdrive emulation requires a `user:password@` URL. */
function hyperdriveLocalConnectionString(url: string): string {
  const parsed = new URL(url);
  if (!parsed.password) {
    parsed.password = 'local';
  }
  return parsed.toString();
}

// Hyperdrive binding in wrangler.toml requires a local MySQL URL for Miniflare.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB ??=
  hyperdriveLocalConnectionString(testMysqlUrl);

// Suites that run in the NODE project. Everything that needs node:fs or the
// mysql2 DB layer, neither of which works in the workers pool:
//   - api-routes: the pure-helper unit suite.
//   - twitter-scrapes: reads a committed synthetic fixture corpus off disk with
//     node:fs; touches no DB (the node-db globalSetup is a harmless no-op for
//     it).
//   - the DB-backed suites recovered from the old cloudflare:test hybrid block
//     (#46), now using the node harness helpers (fake R2, undici MockAgent,
//     direct worker.fetch) instead of `cloudflare:test`.
const nodeSuites = [
  'tests/investigation/api-routes.test.ts',
  // bench/ schema splitter and scripts/lib TLS parsing (node:fs)
  'tests/bench/schema-split.test.ts',
  'tests/bench/error-codes.test.ts',
  'tests/containers/pdf-worker.test.ts',
  'tests/bench/admin-sql.test.ts',
  'tests/extractors/twitter-scrapes.test.ts',
  'tests/extractors/engagement.test.ts',
  // Run state of inputs and platformed accounts (#546, #561).
  'tests/extractors/input-state.test.ts',
  'tests/extractors/runner.test.ts',
  // Keyed extractor runs for replayed Workflow steps (#379, B2).
  'tests/extractors/keyed-run.test.ts',
  // One run row for each attempt of a step (#543, #539).
  'tests/extractors/run-attempts.test.ts',
  // The supersede step with many unread accounts (#553).
  'tests/extractors/supersede-bounds.test.ts',
  'tests/schema/extractor-run-attempts-migration.test.ts',
  // The failure record of an extractor run (#529).
  'tests/extractors/run-failure.test.ts',
  // Batched feature and provenance writes (#378).
  'tests/extractors/feature-batch.test.ts',
  'tests/extractors/pair-provenance.test.ts',
  'tests/extractors/platform-selection.test.ts',
  // §6.1.2 extractor version overwrite guard (#152)
  'tests/extractors/feature-write-policy.test.ts',
  // The collation report of the migration script (#536).
  'tests/schema/collation-report.test.ts',
  // §4.5.3 / §4.6 same-identifier pair ordering (#153)
  'tests/schema/canonical-platformed-pair.test.ts',
  // §5.4.4 optional archive dual-write (#154)
  'tests/archive/dual-write.test.ts',
  'tests/archive/manifest-corruption.test.ts',
  'tests/ingest/apify-artifacts-ingest.test.ts',
  'tests/ingest/apify-run-import.test.ts',
  // A second registration of active seeds, in its own database (#574).
  'tests/ingest/seed-recollection.test.ts',
  // Ingest against a manifest append past its time limit (#543).
  'tests/ingest/busy-retry.test.ts',
  'tests/ingest/apify-timeline-ingest.test.ts',
  'tests/ingest/instagram-reddit-ingest.test.ts',
  'tests/ingest/platform-detect.test.ts',
  'tests/ingest/apify-auto-http.test.ts',
  'tests/ingest/job-failures.test.ts',
  'tests/ingest/bluesky-ingest.test.ts',
  'tests/ingest/mastodon-ingest.test.ts',
  'tests/ingest/tiktok-ingest.test.ts',
  'tests/ingest/youtube-ingest.test.ts',
  'tests/ingest/facebook-ingest.test.ts',
  // §5.5 re-collection tombstones (#151)
  'tests/ingest/recollection.test.ts',
  'tests/investigation/access.test.ts',
  'tests/investigation/create-hygiene.test.ts',
  'tests/investigation/seed-uniqueness.test.ts',
  // Seal enforced at write time against a stale-active cache read (§3.1).
  'tests/investigation/seal-enforcement.test.ts',
  // Worker signs the manifest at seal (paper 3.1.3).
  'tests/investigation/manifest-signing.test.ts',
  'tests/investigation/delete-investigation.test.ts',
  // Order of manifest append, seal and purge across MySQL, R2 and the coordinator (#376).
  'tests/investigation/manifest-ordering.test.ts',
  // Each guard of an overtaken DELETE, one at a time (#543).
  'tests/investigation/purge-guards.test.ts',
  'tests/reasoner/ai-gateway.test.ts',
  'tests/reasoner/reasoner.test.ts',
  'tests/reasoner/runner.test.ts',
  // Stored, returned and signed reason texts hold fixed text and codes (#537).
  'tests/reporting/stored-reasons.test.ts',
  // A seed write waits for a seal in progress (#540).
  'tests/investigation/seed-seal-lock.test.ts',
  'tests/reporting/missing-signal-appendix.test.ts',
  // Encryption-at-rest round trip (§3.5): seeds MySQL via the mysql2 helpers,
  // so it belongs to the node-db project, not the workers pool.
  'tests/reasoner/encryption-roundtrip.test.ts',
  // #228 feature/basis encryption pack/read
  'tests/crypto/encrypt-features-basis.test.ts',
  'tests/reasoner/triage.test.ts',
  // Worker error-hygiene e2e (#67): drives worker.fetch, which imports the
  // mysql2 DB layer and so cannot run in the workers pool.
  'tests/workers/error-hygiene.test.ts',
  // #189 resource-cap HTTP reject paths (worker.fetch + MySQL).
  'tests/workers/resource-caps-http.test.ts',
  // Dual-mode AI Gateway auth (#111).
  'tests/reasoner/dual-mode-auth.test.ts',
  // Writer/reader archive-key round trip (#108).
  'tests/extractors/artifact-key-roundtrip.test.ts',
  // Async attribution jobs (#69): DB-backed + worker.fetch, node project.
  'tests/attribution/jobs.test.ts',
  'tests/workers/job-recovery.test.ts',
  'tests/workflows/mysql-batch.test.ts',
  'tests/workflows/handoff-expiry.test.ts',
  // Attribution Workflow steps against real MySQL with a replaying fake step (#379, exit criterion 3).
  'tests/workflows/attribution-steps.test.ts',
  // Ingest Workflow steps against real MySQL, replaying fake step, fault injection (#379, B2).
  'tests/workflows/ingest-steps.test.ts',
  // POST /ingest/apify: Workflow start, create-after-auth-and-seal, no usable blob refuses (#379, B2).
  'tests/ingest/workflow-handler.test.ts',
  // POST /attribute: Workflow start, BYOK stays inline, create-after-auth-and-seal (#379).
  'tests/attribution/workflow-handler.test.ts',
  // Workflow-ready wrangler.toml.example: cron required with the binding (#379).
  'tests/deploy/wrangler-example-workflow.test.ts',
  // Workflow key handoff: salt in MySQL, dead after job end, seal and purge (#379).
  'tests/crypto/workflow-handoff.test.ts',
  // Pure unit suites that import ingest/archive modules (avoid workers-pool mysql2 load).
  'tests/extractors/profile-banner-visual.test.ts',
  // Web worker is plain JS with node:vm; workers pool cannot load node:fs.
  'tests/web/hosted-maintenance.test.ts',
  'tests/web/proxy-body-limit.test.ts',
  // Deploy-gate matrix (#340): shells out to the gate script with
  // node:child_process, which the workers pool cannot do.
  'tests/deploy/require-wrangler-flag.test.ts',
  'tests/deploy/is-release-tag.test.ts',
  // No redirect: 'error' in server-side Worker code (#499): reads sources with node:fs.
  'tests/guards/no-redirect-error.test.ts',
  // deploy.yml policy on the parsed YAML (#398, #504): reads the workflow with node:fs.
  'tests/deploy/workflow-policy.test.ts',
  // Pure stylometric unit suites (no Workers runtime / wrangler bindings).
  'tests/extractors/jsd-distributions.test.ts',
  'tests/extractors/code-switching.test.ts',
  'tests/extractors/typo-error.test.ts',
  'tests/extractors/background-novelty.test.ts',
  'tests/sprint/signal-parity-2.test.ts',
  'tests/sprint/reasoning-reporting.test.ts',
  'tests/sprint/extractor-ops.test.ts',
];

const missingNodeSuites = nodeSuites.filter((suite) => !existsSync(suite));
if (missingNodeSuites.length > 0) {
  throw new Error(`Missing node-db test files:\n${missingNodeSuites.join('\n')}`);
}

// Note: the two apify ingest suites read the twitter_scrapes/ phatadvert probe,
// which is NOT part of the committed synthetic corpus, so their fixture-reading
// tests skip visibly via it.skipIf (helpers/fixtures.ts) while their
// non-fixture coverage runs. Nothing is silently excluded from either project.

export default defineConfig({
  test: {
    // Coverage (issue #72). One unified istanbul report across BOTH projects:
    // vitest merges per-file coverage maps, so a line exercised by EITHER the
    // workers pool OR the node-db project counts as covered (union semantics).
    // Scoped to implementation/** (the shipped Worker source); tests/, scripts/
    // and config are not the subject under measurement. istanbul (not v8) is
    // required because the v8 provider does not instrument code inside the
    // @cloudflare/vitest-plugin (workerd) runtime; istanbul does, and it
    // is already the installed devDependency.
    //
    // Thresholds are a deliberately MODEST floor set just under the current
    // measured union over implementation/** (statements ~47.9, branches ~34.8,
    // functions ~54.2, lines ~51.4), so CI stays green with a few points of
    // headroom and the floor can be ratcheted up later. The goal is a real
    // number that cannot silently regress, not a target to chase.
    coverage: {
      provider: 'istanbul',
      reporter: ['text', 'text-summary', 'cobertura'],
      include: ['implementation/**/*.ts'],
      thresholds: {
        statements: 45,
        branches: 30,
        functions: 50,
        lines: 48,
      },
    },
    projects: [
      // --- Pure Workers-runtime suites (no mysql2, no node:fs, no DB env) ---
      {
        ...imageDecoderResolve,
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.toml' },
            miniflare: {
              r2Buckets: ['ARCHIVE'],
              bindings: {
                AI_GATEWAY_URL: 'https://gateway.test',
                ANTHROPIC_API_KEY: 'sk-test-key',
              },
            },
          }),
        ],
        test: {
          name: 'workers',
          pool: 'workers',
          include: ['tests/**/*.test.ts'],
          // Node-only suites do not belong in the workers pool.
          exclude: [...nodeSuites, 'tests/workflows/**'],
        },
      },
      {
        ...imageDecoderResolve,
        plugins: [cloudflareTest({ wrangler: { configPath: './tests/workflows/wrangler.test.toml' } })],
        test: {
          name: 'workflows-proof',
          pool: 'workers',
          include: ['tests/workflows/ingest-proof.test.ts'],
        },
      },
      // --- Node suites (real MySQL via mysql2; fake R2 + undici MockAgent) ---
      {
        ...imageDecoderResolve,
        plugins: [cloudflareTest({ wrangler: { configPath: './tests/workflows/attribution/wrangler.test.toml' } })],
        test: {
          name: 'workflows-attribution',
          pool: 'workers',
          include: ['tests/workflows/attribution/*.test.ts'],
        },
      },
      {
        ...imageDecoderResolve,
        plugins: [cloudflareTest({ wrangler: { configPath: './tests/workflows/ingest/wrangler.test.toml' } })],
        test: {
          name: 'workflows-ingest',
          pool: 'workers',
          include: ['tests/workflows/ingest/*.test.ts'],
        },
      },
      {
        // The Worker entrypoint re-exports AttributionWorkflow, which imports the
        // workerd-only modules; the node project gets inert stand-ins.
        resolve: {
          alias: {
            ...imageDecoderResolve.resolve?.alias,
            'cloudflare:workers': fileURLToPath(new URL('./tests/helpers/cloudflare-runtime-stub.ts', import.meta.url)),
            'cloudflare:workflows': fileURLToPath(new URL('./tests/helpers/cloudflare-runtime-stub.ts', import.meta.url)),
          },
        },
        test: {
          name: 'node-db',
          environment: 'node',
          include: [...nodeSuites, 'tests/collection/image-decode.test.ts'],
          globalSetup: ['./tests/global-setup.ts'],
        },
      },
    ],
  },
});
