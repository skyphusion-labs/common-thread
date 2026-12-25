/**
 * Common Thread Worker entry point.
 *
 * Uses Hyperdrive (MySQL) for relational storage. See implementation/db.ts.
 *
 * Routing (issue #75): requests dispatch through a single ROUTES table walked
 * once, rather than a linear chain of `if (method && path.match(...))` blocks.
 * Each route declares its method, an anchored pattern (capture groups become
 * `ctx.params`), an optional handler, and an optional `auth` funnel. When
 * `auth` is present the dispatcher resolves the investigation id (from the
 * first capture group, or from the `?investigation=` query for the manifest/
 * signature/verify/debug routes) and runs `authorizeOrRespond` before the
 * handler, exactly as the old inline blocks did. Routes that must validate
 * input before authorizing (single run, packet: `run_id` is 400-checked ahead
 * of the token check) omit `auth` and call `authorizeOrRespond` themselves, so
 * the original ordering of status codes is preserved.
 */

import { ManifestStore } from '../archive/manifest';
import { resolveArchiveBucket } from '../archive/dual-write';
// Durable Object that serializes manifest appends per investigation (issue #70).
// Must be exported from the Worker entrypoint so wrangler can bind the class.
export { ManifestCoordinator } from '../archive/manifest-coordinator';
// Workflow that runs server-key attribution (#379). Must be exported from the
// Worker entrypoint so wrangler can bind the class.
export { AttributionWorkflow } from '../attribution/workflow';
// Workflow that runs ingest (#379). Same export rule.
export { IngestWorkflow } from '../ingest/workflow';
import { ManifestSigner, classifyManifestSignatures, shownSignerId } from '../archive/signing';
import { execute, query, queryOne, readCommittedRow, resolveDatabase } from '../db';
import type { InvestigationRow } from '../schema/db-types';
import {
  accessErrorStatus,
  authorizeInvestigation,
  extractAccessToken,
  generateAccessToken,
  hashAccessToken,
  InvestigationAccessError,
  publicInvestigationView,
} from '../investigations/access';
import {
  CRYPTO_VERSION,
  computeKeyCheck,
  deriveInvestigationKey,
} from '../crypto/investigation-key';
import {
  assertInvestigationActiveForWrite,
  insertSeedIfActive,
  softDeleteSeedIfActive,
  updateInvestigationMetadataIfActive,
  lockActiveInvestigation,
} from '../investigations/write-guard';
import { purgeInvestigation } from '../investigations/purge';
import { sealInvestigation } from '../investigations/seal';
import {
  ManifestBusyError,
  ManifestClosedError,
} from '../archive/manifest-coordinator-client';
import { isExtractorPlatform } from '../extractors/platform';
import {
  canonicalPairCount,
  ingestCapExceeded,
  pairCapExceeded,
  resolveResourceCaps,
  seedCapExceeded,
} from './resource-caps';
import { flattenIngestItems } from '../ingest/collect-limit';
import {
  ApifyRunImportError, loadApifyImportScope, MAX_APIFY_IMPORT_ITEMS,
  parseApifyRunRequest, prepareCompletedApifyRun,
} from '../ingest/apify-run-import';
import { readRequestBytes } from './request-body';
import { isValidInvestigationId, packetPdfFilename } from '../archive/paths';
import { checkInvestigationCreateCap } from './create-cap';
import { publicJobErrorMessage } from './job-error';
import { packTextCell, readTextCell } from '../crypto/feature-cells';
import {
  mergeInvestigationMetadata,
  publicMetadataView,
  serializeInvestigationMetadata,
  validateMetadataPatch,
  type InvestigationMetadataPatch,
} from '../investigations/metadata';
import {
  EncryptedIngestKeyRequiredError,
  EmptyApifyIngestError,
  ApifyPlatformMismatchError,
  ingestApify,
  resolveCompletedApifyJob,
  ingestApifyPlatform,
  TWITTER_ACCOUNT_EXTRACTORS,
  TWITTER_PAIR_EXTRACTORS,
} from '../ingest/apify-ingest';
import { APIFY_PLATFORMS } from '../ingest/platform-adapters';
import { resolveAttributionCredentials, parseAllowedGatewayHosts } from '../reasoner/credentials';
import {
  OPENAI_REASONING_MODEL,
  OPENAI_TRIAGE_MODEL,
  parseOpenAiEffort,
} from '../reasoner/openai-responses';
import { runAttribution } from '../reasoner/runner';
import { listAttributionRuns, getAttributionRun } from '../attribution/query';
import { AttributionKeyRequiredError, enqueueAttributionJob } from '../attribution/enqueue';
import type { AttributionWorkflowParams } from '../attribution/workflow-steps';
import type { IngestWorkflowParams } from '../ingest/workflow-steps';
import { shouldRunAttributionAsync } from '../attribution/dispatch';
import {
  parseFeaturesQueryParams,
  queryInvestigationFeatures,
} from '../features/query';
import { buildEvidencePacket, buildInvestigationEvidencePacket } from '../reporting/evidence-packet';
import { packetDocumentTitle, packetMarkdownToHtml } from '../reporting/packet-html';
// Single source of truth for the version (issue #43); resolveJsonModule inlines
// this at build time, matching the evidence packet (#32).
import pkg from '../../package.json';
import { dispatchPdfRender, vpcPdfEnabled } from '../reporting/pdf-dispatch';
import {
  assertBrowserOriginAllowed,
  corsPreflightResponse,
  withCors,
} from './cors';
import {
  HOSTED_API_CONTACT_EMAIL,
  HOSTED_API_CONTACT_NOTICE,
} from './contact';
// Driver-error fields that are safe to log (no message, no stack, no err.sql).
import { errorCodes } from '../error-codes';
import { FeatureBatchWriteError } from '../extractors/feature-batch';
import { recoverStalledJobs } from './job-recovery';

export interface Env {
  DB: Hyperdrive;
  ARCHIVE: R2Bucket;
  /**
   * Optional second R2 bucket for synchronous dual-write (§5.4.4 / #154).
   * Used only when ARCHIVE_DUAL_WRITE is "true" or "1".
   */
  ARCHIVE_REPLICA?: R2Bucket;
  /** Enable dual-write to ARCHIVE_REPLICA ("true" / "1"). Default: off. */
  ARCHIVE_DUAL_WRITE?: string;
  /** Optional Durable Object namespace that serializes manifest appends per
   * investigation (issue #70). When bound, ManifestStore routes appends here to
   * close the last-write-wins race; when absent, appends fall back to inline. */
  MANIFEST_COORDINATOR?: DurableObjectNamespace;
  /**
   * Longest time, in ms, that a write holds the investigation row lock and that
   * seal or purge waits for the coordinator (#376). Default 10000. A seal or a
   * purge that waits longer answers 503 `busy_retry`.
   */
  MANIFEST_LOCK_BOUND_MS?: string;
  ENVIRONMENT: string;
  TRIAGE_MODEL?: string;
  REASONING_MODEL?: string;
  OPENAI_TRIAGE_MODEL?: string;
  OPENAI_REASONING_MODEL?: string;
  /** none|minimal|low|medium|high|xhigh|omit. Default none. omit drops reasoning.effort. */
  OPENAI_TRIAGE_EFFORT?: string;
  /** none|minimal|low|medium|high|xhigh|omit. Default medium. omit drops reasoning.effort. */
  OPENAI_REASONING_EFFORT?: string;
  AI_GATEWAY_URL?: string;
  ANTHROPIC_API_KEY?: string;
  /** Cloudflare AI Gateway token for keyless Unified Billing (#111). When set,
   * server-side attribution authenticates with cf-aig-authorization and omits
   * x-api-key; takes precedence over ANTHROPIC_API_KEY. Per-request BYOK is
   * unaffected. */
  CF_AIG_TOKEN?: string;
  /** Comma-separated hostnames allowed for AI Gateway URLs (BYOK + server secret). */
  AI_GATEWAY_ALLOWED_HOSTS?: string;
  /**
   * BYOK-only enforcement for the public hosted Worker (#187). When "true"/"1",
   * resolveAttributionCredentials ignores ALL server-side AI credentials and
   * requires visitor BYOK, so a mistakenly-set AI secret cannot be ridden by an
   * anonymous caller. Credential-less attribution then returns 400 byok_required.
   */
  PUBLIC_BYOK_ONLY?: string;
  HOSTED_MAINTENANCE?: string | number | boolean;
  SIGNER_PUBLIC_KEY?: string;
  /** In-Worker Ed25519 signing key (base64 seed) for detached evidence-packet
   * signing (§8.1.3) and for the manifest signature written when an
   * investigation is sealed (§3.1.3). Optional: when unset, packets export
   * unsigned and no manifest signature is written. Provide
   * via `wrangler secret put SIGNER_PRIVATE_KEY`, never a tracked file. */
  SIGNER_PRIVATE_KEY?: string;
  /** Optional signer identity recorded in packet and manifest signatures. It
   * names the deployment operator, not whoever collected the evidence. */
  SIGNER_ID?: string;
  INVESTIGATION_NAMESPACE?: string;
  /** Comma-separated browser origins permitted to call the API (empty = browser blocked). */
  CORS_ALLOWED_ORIGINS?: string;
  /**
   * Wraps the investigation key for Workflow params (#379). Its own secret and
   * HKDF label (wrangler secret put WORKFLOW_HANDOFF_SECRET). Required for
   * encrypted ingest and attribution through Workflows; never reuse another
   * secret here.
   */
  WORKFLOW_HANDOFF_SECRET?: string;
  /**
   * Workflow binding for ingest (#379, `[[workflows]]`). When bound, an upload
   * returns 202 and runs as an IngestWorkflow instance. Needs MANIFEST_COORDINATOR
   * (a replayed append is deduped there) and the recovery Cron Trigger.
   */
  INGEST_WORKFLOW?: Workflow<IngestWorkflowParams>;
  /** Workers VPC binding to the PDF/A renderer (common-thread-pdf / json-pdf). */
  VPC_PDF?: Fetcher;
  /** PDF/A renderer on VPC, e.g. http://json-pdf:8081/render */
  PDF_WORKER_URL?: string;
  /** Required for `?format=pdf` packet export (wrangler secret put PDF_SECRET). */
  PDF_SECRET?: string;
  /**
   * Workflow binding for server-key attribution (#379, `[[workflows]]`). When
   * bound, POST /attribute with server credentials returns 202 and runs as an
   * AttributionWorkflow instance. BYOK requests never use it. The recovery Cron
   * Trigger is REQUIRED with this binding (see wrangler.toml.example).
   */
  ATTRIBUTION_WORKFLOW?: Workflow<AttributionWorkflowParams>;
  /**
   * Hard caps for host-funded resource surfaces (#189). Positive integers as
   * wrangler string vars; unset → public-safe defaults in resource-caps.ts.
   */
  MAX_SEED_ACCOUNTS?: string;
  MAX_INGEST_ITEMS?: string;
  MAX_ATTRIBUTION_PAIRS?: string;
  MAX_INVESTIGATION_CREATES_PER_WINDOW?: string;
  INVESTIGATION_CREATE_WINDOW_SECONDS?: string;
}

export default {
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    try {
      const recovered = await recoverStalledJobs(resolveDatabase(env.DB));
      if (recovered) console.log('Recovered stalled jobs: %d', recovered);
    } catch (err) {
      console.error('Could not recover stalled jobs:', JSON.stringify(errorCodes(err)));
      throw new Error('Stalled job recovery failed.');
    }
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    // Optional §5.4.4 dual-write: when enabled, wrap ARCHIVE so every put/delete
    // mirrors to ARCHIVE_REPLICA. Default deploys leave the flag unset.
    const runtimeEnv: Env = {
      ...env,
      ARCHIVE: resolveArchiveBucket(env) as R2Bucket,
    };
    try {
      const preflight = corsPreflightResponse(request, runtimeEnv);
      if (preflight) return preflight;

      const corsDenied = assertBrowserOriginAllowed(request, runtimeEnv);
      if (corsDenied) return corsDenied;

      const response = await handle(request, runtimeEnv);
      return withCors(response, request, runtimeEnv);
    } catch (err) {
      // Log the detail server-side; never return raw error strings (which can
      // carry SQL/driver internals) to clients on a public API (#67).
      // Codes only: a mysql2 error carries err.sql with the values interpolated,
      // and the message/stack can carry connection detail. Never log the object.
      console.error('Unhandled error in worker fetch:', JSON.stringify(errorCodes(err)));
      return withCors(
        jsonResponse({ error: 'Internal server error', code: 'internal_error' }, 500),
        request,
        runtimeEnv
      );
    }
  },
};

// ---------------------------------------------------------------------------
// Route table + dispatcher (issue #75)
// ---------------------------------------------------------------------------

/** Per-request context handed to every route handler. */
interface RouteContext {
  env: Env;
  request: Request;
  url: URL;
  /** Regex capture groups from the matched pattern, in order. */
  params: string[];
  /**
   * Investigation id resolved by the dispatcher for authed routes (from a
   * capture group or the `?investigation=` query). Empty string for routes
   * without an `auth` funnel; those handlers derive their own id from params.
   */
  investigationId: string;
  /** Authorized investigation row, set only when the route declares `auth`. */
  auth?: InvestigationRow;
  /**
   * Per-investigation encryption key (§3.5), derived from the presented token
   * for an encrypted investigation (crypto_version set); null/undefined for a
   * legacy plaintext investigation. Lives only for the request; never stored.
   */
  encKey?: CryptoKey | null;
}

type RouteHandler = (ctx: RouteContext) => Promise<Response> | Response;

interface AuthConfig {
  /** Require a write-capable token (mutating routes). Default false. */
  requireWrite?: boolean;
  /** Admit a half-purged (`purging`) row so DELETE can finish the purge (#376). */
  allowPurging?: boolean;
  /**
   * Where the investigation id comes from. 'param' (default) reads capture
   * group `idParamIndex` (default 0); 'query' reads `?investigation=` and
   * returns the standard 400 when it is missing.
   */
  idFrom?: 'param' | 'query';
  idParamIndex?: number;
}

interface Route {
  method: string;
  /** Anchored pattern; capture groups surface as ctx.params. */
  pattern: RegExp;
  /** When present, the dispatcher authorizes before invoking the handler. */
  auth?: AuthConfig;
  handler: RouteHandler;
}

/**
 * Encryption at rest (§3.5): derive the in-memory investigation key from the
 * already-validated request token when the investigation is encrypted
 * (crypto_version set); return null for a legacy plaintext investigation. The
 * token matched the stored auth hash, so the derived key is necessarily the
 * one used at creation. Used both by the auth funnel and by handlers that
 * authorize themselves (single-run, per-run packet).
 */
async function resolveEncKey(
  request: Request,
  url: URL,
  row: InvestigationRow,
  investigationId: string
): Promise<CryptoKey | null> {
  if (!row.crypto_version) return null;
  const token = extractAccessToken(request, url);
  // Fail closed: encrypted investigation without a token must not proceed with
  // encKey=null (would write/read plaintext into enc:1 columns). Auth funnel
  // already required a token; this guards self-authorize handlers and regressions.
  if (!token) {
    throw new InvestigationAccessError(
      'missing_token',
      'Encrypted investigation requires an access token to derive the encryption key'
    );
  }
  return deriveInvestigationKey(token, investigationId);
}

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method;
  const path = url.pathname;

  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const m = route.pattern.exec(path);
    if (!m) continue;

    const ctx: RouteContext = {
      env,
      request,
      url,
      params: m.slice(1),
      investigationId: '',
    };

    if (route.auth) {
      if (route.auth.idFrom === 'query') {
        const q = url.searchParams.get('investigation');
        if (!q) {
          return jsonResponse({ error: 'Missing ?investigation= parameter' }, 400);
        }
        ctx.investigationId = q;
      } else {
        ctx.investigationId = ctx.params[route.auth.idParamIndex ?? 0] ?? '';
      }

      const authed = await authorizeOrRespond(
        env,
        request,
        url,
        ctx.investigationId,
        route.auth.requireWrite ?? false,
        route.auth.allowPurging ?? false
      );
      if (authed instanceof Response) return authed;
      ctx.auth = authed;
      ctx.encKey = await resolveEncKey(request, url, authed, ctx.investigationId);
    }

    return route.handler(ctx);
  }

  return jsonResponse({ error: `Not found: ${method} ${path}` }, 404);
}

const ROUTES: Route[] = [
  // Health check
  { method: 'GET', pattern: /^\/$/, handler: handleHealth },

  // Investigations are capability-gated; there is no public listing.
  { method: 'GET', pattern: /^\/investigations$/, handler: handleListingDisabled },

  // Create investigation (returns capability token once)
  { method: 'POST', pattern: /^\/investigations$/, handler: handleCreateInvestigation },

  // Get investigation metadata (requires capability token)
  { method: 'GET', pattern: /^\/investigations\/([^/]+)$/, auth: {}, handler: handleGetInvestigation },

  // Hard-delete an active investigation (MySQL graph + manifest sidecars)
  {
    method: 'DELETE',
    pattern: /^\/investigations\/([^/]+)$/,
    auth: { requireWrite: true, allowPurging: true },
    handler: handleDeleteInvestigation,
  },

  // Update investigation metadata (triggering events, time bounds; §4.2.2, §5.2.1)
  {
    method: 'PATCH',
    pattern: /^\/investigations\/([^/]+)\/metadata$/,
    auth: { requireWrite: true },
    handler: handlePatchInvestigationMetadata,
  },

  // Seal investigation (read-only thereafter; requires capability token).
  // No requireWrite: a repeat call on a sealed row is idempotent and finishes
  // closing the manifest if an earlier seal stopped part way (#376).
  { method: 'POST', pattern: /^\/investigations\/([^/]+)\/seal$/, auth: {}, handler: handleSeal },

  // List seed accounts
  { method: 'GET', pattern: /^\/investigations\/([^/]+)\/seeds$/, auth: {}, handler: handleListSeeds },

  // Summary
  { method: 'GET', pattern: /^\/investigations\/([^/]+)\/summary$/, auth: {}, handler: handleSummary },

  // List manifest entries (requires capability token and investigation scope)
  { method: 'GET', pattern: /^\/manifest$/, auth: { idFrom: 'query' }, handler: handleListManifest },

  // List signatures for one investigation's manifest
  { method: 'GET', pattern: /^\/signatures$/, auth: { idFrom: 'query' }, handler: handleListSignatures },

  // Verify signatures for one investigation's manifest
  { method: 'GET', pattern: /^\/verify$/, auth: { idFrom: 'query' }, handler: handleVerify },

  // === DEBUG: Ingest / Extractor visibility ===
  { method: 'GET', pattern: /^\/debug\/ingest$/, auth: { idFrom: 'query' }, handler: handleDebugIngest },

  // === DEBUG: Raw manifest inspection ===
  { method: 'GET', pattern: /^\/debug\/manifest$/, auth: { idFrom: 'query' }, handler: handleDebugManifest },

  // Add seed account
  { method: 'POST', pattern: /^\/investigations\/([^/]+)\/seeds$/, auth: { requireWrite: true },
    handler: retryOnLockConflict(handleAddSeed, 'The database was busy with another write. Nothing was stored. Retry the request.') },

  // Soft-delete seed account (§5.1; preserves row for audit trail)
  { method: 'DELETE', pattern: /^\/investigations\/([^/]+)\/seeds$/, auth: { requireWrite: true },
    handler: retryOnLockConflict(handleDeleteSeed, 'The database was busy with another write. Nothing was removed. Retry the request.') },

  // Investigation features (§6.3)
  { method: 'GET', pattern: /^\/investigations\/([^/]+)\/features$/, auth: {}, handler: handleFeatures },

  // Run attribution
  { method: 'POST', pattern: /^\/investigations\/([^/]+)\/attribute$/, auth: { requireWrite: true }, handler: handleAttribute },

  // List attribution runs (canonical + legacy path)
  { method: 'GET', pattern: /^\/investigations\/([^/]+)\/(?:runs|attribution-runs)$/, auth: {}, handler: handleListRuns },

  // Single attribution run with full output (validates run_id before auth)
  { method: 'GET', pattern: /^\/investigations\/([^/]+)\/runs\/([^/]+)$/, handler: handleSingleRun },

  // Investigation-level evidence packet (§8.1.1)
  { method: 'GET', pattern: /^\/investigations\/([^/]+)\/packet$/, auth: {}, handler: handleInvestigationPacket },

  // Evidence packet for an attribution run (§8.1; validates run_id before auth)
  { method: 'GET', pattern: /^\/investigations\/([^/]+)\/packet\/([^/]+)$/, handler: handlePacket },

  // === Apify ingest (Twitter, Instagram, Reddit) ===
  {
    method: 'POST',
    pattern: /^\/investigations\/([^/]+)\/ingest\/apify-run$/,
    auth: { requireWrite: true },
    handler: handleCompletedApifyRun,
  },
  { method: 'POST', pattern: /^\/investigations\/([^/]+)\/ingest\/apify$/, auth: { requireWrite: true }, handler: handleIngestApifyAuto },
  ...APIFY_PLATFORMS.map((platform): Route => ({
    method: 'POST',
    pattern: new RegExp(`^/investigations/([^/]+)/ingest/apify-${platform}$`),
    auth: { requireWrite: true },
    handler: (ctx) => runIngestUpload(ctx, ingestApifyPlatform.bind(null, platform)),
  })),

  // Ingest job status
  { method: 'GET', pattern: /^\/investigations\/([^/]+)\/ingest-jobs\/([^/]+)$/, auth: {}, handler: handleIngestJobStatus },

  // Async attribution job status (#69)
  { method: 'GET', pattern: /^\/investigations\/([^/]+)\/attribution-jobs\/([^/]+)$/, auth: {}, handler: handleAttributionJobStatus },
];

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

function handleHealth(ctx: RouteContext): Response {
  const { env } = ctx;
  const body: Record<string, unknown> = {
    name: 'common-thread',
    version: pkg.version,
    environment: env.ENVIRONMENT,
    status: 'ok',
  };
  if (env.ENVIRONMENT === 'production') {
    body.hosted_api_notice = HOSTED_API_CONTACT_NOTICE;
    body.contact = HOSTED_API_CONTACT_EMAIL;
  }
  return jsonResponse(body);
}

function handleListingDisabled(): Response {
  return jsonResponse(
    {
      error:
        'Investigation listing is not available. Create an investigation (POST /investigations) and retain the access_token returned once.',
      code: 'listing_disabled',
    },
    404
  );
}

async function handleCreateInvestigation(ctx: RouteContext): Promise<Response> {
  const { env, request } = ctx;
  if (isHostedCreationClosed(env)) {
    // Paper §3.1: reject new investigations before writing any investigation state.
    return jsonResponse(
      { error: 'New hosted investigations are temporarily unavailable', code: 'hosted_maintenance' },
      503
    );
  }
  const body = await parseJsonBody<{
    id?: string;
    name?: string;
    description?: string;
  }>(request);
  if (body instanceof Response) return body;

  if (!body.id || !body.name) {
    return jsonResponse({ error: 'id and name are required' }, 400);
  }
  if (!isValidInvestigationId(body.id)) {
    return jsonResponse(
      {
        error:
          'id must be 1-64 characters, start with a letter or digit, and contain only letters, digits, ".", "_" or "-"',
        code: 'invalid_investigation_id',
      },
      400
    );
  }

  const cap = await checkInvestigationCreateCap(request, env);
  if (!cap.allowed) {
    return jsonResponse(cap.body, 429);
  }

  const now = new Date().toISOString();
  const accessToken = generateAccessToken();
  const accessTokenHash = await hashAccessToken(accessToken);

  // Encryption at rest (§3.5): every new investigation is encrypted. The key is
  // derived from the access token (never stored); key_check lets a later request
  // prove its token derives the right key. Losing the token = unrecoverable.
  const encKey = await deriveInvestigationKey(accessToken, body.id);
  const keyCheck = await computeKeyCheck(encKey);

  // Give each creation its own archive identity for paper sections 3.1.1 and 3.1.2.
  // A later investigation that uses the same public id must have a new identity.
  const archiveGeneration = crypto.randomUUID();
  await execute(
    env.DB,
    `INSERT INTO investigations (
       id, name, description, status, created_at, updated_at, access_token_hash,
       crypto_version, key_check, archive_generation
     ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
    [
      body.id,
      body.name,
      body.description ?? null,
      now,
      now,
      accessTokenHash,
      CRYPTO_VERSION,
      keyCheck,
      archiveGeneration,
    ]
  );

  return jsonResponse(
    {
      id: body.id,
      name: body.name,
      description: body.description,
      status: 'active',
      created_at: now,
      access_token: accessToken,
      access_notice:
        'Store access_token securely. It is shown only at creation and cannot be recovered.',
    },
    201
  );
}

function handleGetInvestigation(ctx: RouteContext): Response {
  return jsonResponse({
    investigation: publicInvestigationView(ctx.auth!),
    metadata: publicMetadataView(ctx.auth!.metadata_json),
  });
}

async function handleDeleteInvestigation(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const investigationId = ctx.investigationId;

  try {
    const result = await purgeInvestigation(
      env.DB, env.ARCHIVE, investigationId, ctx.auth!.access_token_hash,
      { coordinator: env.MANIFEST_COORDINATOR, lockBoundMs: lockBoundMs(env) }
    );
    return jsonResponse({
      investigationId,
      deleted: true,
      tables_purged: result.tablesPurged,
      archive_keys_deleted: result.archiveKeysDeleted,
      archive_policy:
        'Encrypted artifacts under investigations/{id}/artifacts/ are deleted. Legacy sha256/ blobs are retained.',
    });
  } catch (err) {
    if (err instanceof InvestigationAccessError) {
      return jsonResponse({ error: err.message, code: err.code }, accessErrorStatus(err.code));
    }
    const retry = retryLaterResponse(err);
    if (retry) return retry;
    // The coordinator refuses the generation of this row, so a repeat gets the
    // same answer. Only the fixed code goes out: no generation value (#529).
    if (err instanceof ManifestClosedError) {
      console.error('Purge refused by the manifest coordinator:', err.code);
      return jsonResponse(
        {
          error:
            'Purge cannot finish: the manifest coordinator does not accept this investigation. The investigation stays purging and read-only. A repeat DELETE gets the same answer. See the purge runbook in docs/DEPLOYMENT.md.',
          code: 'purge_manifest_conflict',
        },
        409
      );
    }
    // The row stays `purging` after a partial failure: nothing can seal or
    // write it. Repeat DELETE with the same token to finish (#376).
    console.error('Purge interrupted:', JSON.stringify(errorCodes(err)));
    return jsonResponse(
      {
        error: 'Purge did not finish. The investigation is purging and read-only. Repeat DELETE to finish.',
        code: 'purge_incomplete',
      },
      500
    );
  }
}

async function handlePatchInvestigationMetadata(ctx: RouteContext): Promise<Response> {
  const { env, request } = ctx;
  const investigationId = ctx.investigationId;
  const body = await parseJsonBody<InvestigationMetadataPatch>(request);
  if (body instanceof Response) return body;

  const validationError = validateMetadataPatch(body);
  if (validationError) {
    return jsonResponse({ error: validationError }, 400);
  }

  try {
    await assertInvestigationActiveForWrite(env.DB, investigationId);

    const row = await queryOne<{ metadata_json: string | null }>(
      env.DB,
      'SELECT metadata_json FROM investigations WHERE id = ?',
      [investigationId]
    );

    const existingPlain = await readTextCell(row?.metadata_json ?? null, {
      key: ctx.encKey ?? null,
      investigationId,
      column: 'investigations.metadata_json',
    });
    const merged = mergeInvestigationMetadata(existingPlain, body);
    const serialized = serializeInvestigationMetadata(merged);
    const metadataJson =
      serialized.length > 0
        ? await packTextCell(serialized, {
            key: ctx.encKey ?? null,
            investigationId,
            column: 'investigations.metadata_json',
          })
        : null;
    const now = new Date().toISOString();

    const updated = await updateInvestigationMetadataIfActive(
      env.DB,
      investigationId,
      metadataJson,
      now
    );
    if (!updated) {
      return readOnlyResponse();
    }

    return jsonResponse({
      investigation: {
        ...publicInvestigationView(ctx.auth!),
        updated_at: now,
      },
      metadata: merged,
    });
  } catch (err) {
    if (err instanceof InvestigationAccessError) {
      return jsonResponse({ error: err.message, code: err.code }, accessErrorStatus(err.code));
    }
    throw err;
  }
}

/**
 * Sign the manifest of a sealed investigation with the Worker's own key
 * (paper 3.1.3). No key set: nothing is written. Never throws and never logs
 * the key: a failure is reported as a status and the seal or packet goes on.
 */
export type ManifestSigningStatus =
  | 'signed'
  | 'already_signed'
  | 'no_manifest'
  | 'no_key'
  | 'no_anchor'
  | 'manifest_changed'
  | 'failed';

async function signSealedManifest(
  env: Env,
  investigationId: string,
  anchor: string | null | undefined
): Promise<ManifestSigningStatus> {
  if (!env.SIGNER_PRIVATE_KEY) return 'no_key';
  // No hash stored at seal (a row sealed before migration 0025): sign nothing
  // here. A repeat seal stores the hash and signs.
  if (!anchor) return 'no_anchor';
  try {
    const result = await new ManifestSigner({ bucket: env.ARCHIVE, investigationId }).signCurrent(
      env.SIGNER_PRIVATE_KEY,
      { signerId: env.SIGNER_ID },
      anchor
    );
    return result.outcome;
  } catch (err) {
    // Name only: an error message could echo input.
    console.error('manifest signing failed', err instanceof Error ? err.name : 'error');
    return 'failed';
  }
}

async function handleSeal(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const auth = ctx.auth!;
  const investigationId = ctx.investigationId;
  const now = new Date().toISOString();

  // Seal in one transaction under the row lock: close the manifest through the
  // coordinator, then set the status. The UPDATE only fires when the row is
  // still active at the origin, so a stale-active cache read (the requireWrite
  // guard reads status through Hyperdrive's query cache) can neither re-seal nor
  // mutate an already-sealed investigation. Repeating the call finishes a seal
  // that stopped after the manifest closed (#376; §3.1 chain of custody; §3.1.1).
  let outcome;
  try {
    outcome = await sealInvestigation(env.DB, investigationId, auth.access_token_hash, now, {
      coordinator: env.MANIFEST_COORDINATOR,
      lockBoundMs: lockBoundMs(env),
      archive: env.ARCHIVE,
    });
  } catch (err) {
    if (err instanceof InvestigationAccessError) {
      return jsonResponse({ error: err.message, code: err.code }, accessErrorStatus(err.code));
    }
    if (err instanceof ManifestClosedError) return manifestClosedResponse(err);
    const retry = retryLaterResponse(err);
    if (retry) return retry;
    throw err;
  }

  if (!outcome.sealed) {
    if (outcome.status !== 'sealed') return readOnlyResponse();
    // A repeat seal signs too: it covers a key added after the first seal.
    const manifestSignature = await signSealedManifest(env, investigationId, outcome.manifestSha256);
    return jsonResponse({
      manifest_signature: manifestSignature,
      investigation: {
        ...publicInvestigationView(auth),
        status: outcome.status as InvestigationRow['status'],
        updated_at: outcome.updatedAt,
      },
      message: 'Investigation is already sealed (read-only).',
    });
  }

  const manifestSignature = await signSealedManifest(env, investigationId, outcome.manifestSha256);
  return jsonResponse({
    manifest_signature: manifestSignature,
    investigation: {
      ...publicInvestigationView(auth),
      status: 'sealed',
      updated_at: now,
    },
    message:
      'Investigation sealed. Data remains readable with the access token; ingest and attribution are disabled.',
  });
}

async function handleListSeeds(ctx: RouteContext): Promise<Response> {
  const { env, url } = ctx;
  const investigationId = ctx.investigationId;
  const includeRemoved = url.searchParams.get('includeRemoved') === 'true';

  const rows = await query(
    env.DB,
    `SELECT * FROM seed_accounts 
     WHERE investigation_id = ?
       ${includeRemoved ? '' : 'AND removed_at IS NULL'}
     ORDER BY added_at DESC`,
    [investigationId]
  );

  const seeds = [];
  for (const row of rows as Array<Record<string, unknown>>) {
    const basis = await readTextCell(
      typeof row.basis_statement === 'string' ? row.basis_statement : null,
      {
        key: ctx.encKey ?? null,
        investigationId,
        column: 'seed_accounts.basis_statement',
      }
    );
    const removed = await readTextCell(
      typeof row.removed_reason === 'string' ? row.removed_reason : null,
      {
        key: ctx.encKey ?? null,
        investigationId,
        column: 'seed_accounts.removed_reason',
      }
    );
    seeds.push({
      ...row,
      basis_statement: basis,
      removed_reason: removed,
    });
  }

  return jsonResponse({ investigationId, seeds, count: seeds.length });
}

async function handleSummary(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const investigationId = ctx.investigationId;

  const seedResult = await queryOne<{ count: number }>(
    env.DB,
    `SELECT COUNT(*) as count FROM seed_accounts
     WHERE investigation_id = ? AND removed_at IS NULL`,
    [investigationId]
  );

  const manifest = new ManifestStore({
    bucket: env.ARCHIVE,
    investigationId,
    encKey: ctx.encKey ?? null,
  });
  const artifacts = await manifest.list();

  return jsonResponse({
    investigationId,
    seeds: seedResult?.count ?? 0,
    artifacts: artifacts.length,
  });
}

async function handleListManifest(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const investigationId = ctx.investigationId;
  const entries = await new ManifestStore({
    bucket: env.ARCHIVE,
    investigationId,
    encKey: ctx.encKey ?? null,
  }).list();
  return jsonResponse({ investigationId, entries, count: entries.length });
}

async function handleListSignatures(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const investigationId = ctx.investigationId;
  const signatures = await new ManifestSigner({
    bucket: env.ARCHIVE,
    investigationId,
  }).listSignatures();
  return jsonResponse({ investigationId, signatures, count: signatures.length });
}

async function handleVerify(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const investigationId = ctx.investigationId;
  // One read of the manifest: the records are checked against, and the seal
  // match uses, the hash of that same buffer (no second read; #514).
  const { results, manifestHash } = await new ManifestSigner({
    bucket: env.ARCHIVE,
    investigationId,
  }).verifyAllWithHash();

  // A record counts only if the current manifest hash equals the hash stored
  // at seal (MySQL, outside the bucket) and, when a key is known, it is by that
  // key (SIGNER_PRIVATE_KEY, else SIGNER_PUBLIC_KEY). See classifyManifestSignatures.
  const status = await classifyManifestSignatures(results, {
    privateKey: env.SIGNER_PRIVATE_KEY,
    publicKey: env.SIGNER_PUBLIC_KEY,
    currentManifestHash: manifestHash,
    sealedManifestHash: ctx.auth?.sealed_manifest_sha256,
  });

  return jsonResponse({
    investigationId,
    keyChecked: status.keyChecked,
    keyError: status.keyError,
    matchesSeal: status.matchesSeal,
    totalSignatures: results.length,
    validSignatures: status.trustedCount,
    untrustedSignatures: status.untrustedCount,
    allValid: status.allValid,
    reasons: results.map((r, i) => ({ signerId: shownSignerId(r.signature.signerId), valid: status.trusted[i], reason: status.reasons[i] })),
  });
}

async function handleDebugIngest(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const investigationId = ctx.investigationId;

  const manifest = new ManifestStore({
    bucket: env.ARCHIVE,
    investigationId,
    encKey: ctx.encKey ?? null,
  });
  const allEntries = await manifest.list();
  const entriesWithAccount = allEntries.filter((e) => e.account);

  const accountVisibility: Record<string, any> = {};
  const pairVisibility: Record<string, any> = {};

  for (const ex of TWITTER_ACCOUNT_EXTRACTORS) {
    const matching = entriesWithAccount.filter((e) => {
      try { return ex.filterEntry?.(e) ?? false; } catch { return false; }
    });
    accountVisibility[ex.name] = { count: matching.length };
  }

  for (const ex of TWITTER_PAIR_EXTRACTORS) {
    pairVisibility[ex.name] = { count: entriesWithAccount.length };
  }

  return jsonResponse({
    investigationId,
    totalEntries: allEntries.length,
    entriesWithAccount: entriesWithAccount.length,
    entriesWithoutAccount: allEntries.length - entriesWithAccount.length,
    sampleEntry: entriesWithAccount[0] || null,
    extractorVisibility: { account: accountVisibility, pair: pairVisibility },
  });
}

async function handleDebugManifest(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const investigationId = ctx.investigationId;

  const entries = await new ManifestStore({
    bucket: env.ARCHIVE,
    investigationId,
    encKey: ctx.encKey ?? null,
  }).list();
  const withAccount = entries.filter((e) => e.account);
  const withoutAccount = entries.filter((e) => !e.account);

  return jsonResponse({
    investigationId,
    total: entries.length,
    withAccount: withAccount.length,
    withoutAccount: withoutAccount.length,
    sampleWithAccount: withAccount.slice(0, 3),
    sampleWithoutAccount: withoutAccount.slice(0, 3),
  });
}

async function handleAddSeed(ctx: RouteContext): Promise<Response> {
  const { env, request } = ctx;
  const investigationId = ctx.investigationId;

  const body = await parseJsonBody<{
    platform?: string;
    account?: string;
    basis_statement?: string;
    basisStatement?: string;
    is_control?: boolean;
    added_by?: string;
  }>(request);
  if (body instanceof Response) return body;

  if (!body?.account || !body.platform) {
    return jsonResponse({ error: 'platform and account are required' }, 400);
  }

  const platform = typeof body.platform === 'string' ? body.platform.trim().toLowerCase() : '';
  if (!isExtractorPlatform(platform)) {
    return jsonResponse({ error: 'Unsupported seed account platform', code: 'unsupported_seed_platform' }, 400);
  }

  const caps = resolveResourceCaps(env);
  const activeCount = await queryOne<{ count: number }>(
    env.DB,
    `SELECT COUNT(DISTINCT platform, account_identifier) AS count FROM seed_accounts
     WHERE investigation_id = ? AND removed_at IS NULL`,
    [investigationId]
  );
  const current = Number(activeCount?.count ?? 0);
  if (current >= caps.maxSeedAccounts) {
    // Idempotent re-add of an existing active seed is not a new row; allow
    // insertSeedIfActive to no-op. Only block net-new accounts past the cap.
    const existing = await queryOne<{ count: number }>(
      env.DB,
      `SELECT COUNT(*) AS count FROM seed_accounts
       WHERE investigation_id = ?
         AND platform = ?
         AND account_identifier = ?
         AND removed_at IS NULL`,
      [investigationId, platform, body.account]
    );
    if (!existing?.count) {
      return jsonResponse(seedCapExceeded(caps.maxSeedAccounts, current), 400);
    }
  }

  const now = new Date().toISOString();
  const basisPlain = body.basis_statement ?? body.basisStatement ?? 'Added via API';
  const basis = await packTextCell(basisPlain, {
    key: ctx.encKey ?? null,
    investigationId,
    column: 'seed_accounts.basis_statement',
  });
  const isControl = body.is_control ? 1 : 0;

  // Gate the insert on committed active status (§3.1).
  const inserted = await insertSeedIfActive(env.DB, {
    investigationId,
    platform,
    account: body.account,
    basis,
    now,
    addedBy: body.added_by ?? 'api',
    isControl,
  });
  if (!inserted) {
    const existing = await readCommittedRow<{ added_at: string; is_control: number }>(
      env.DB,
      `SELECT s.added_at, s.is_control FROM seed_accounts s
       JOIN investigations i ON i.id = s.investigation_id
       WHERE i.id = ? AND i.status = 'active'
         AND s.platform = ? AND s.account_identifier = ? AND s.removed_at IS NULL
       ORDER BY s.id LIMIT 1 FOR UPDATE`,
      [investigationId, platform, body.account]
    );
    if (!existing) return readOnlyResponse();
    return jsonResponse({
      investigationId,
      platform,
      account: body.account,
      is_control: Boolean(existing.is_control),
      added_at: existing.added_at,
      already_present: true,
    });
  }

  return jsonResponse(
    {
      investigationId,
      platform,
      account: body.account,
      is_control: Boolean(isControl),
      added_at: now,
    },
    201
  );
}

async function handleDeleteSeed(ctx: RouteContext): Promise<Response> {
  const { env, request } = ctx;
  const investigationId = ctx.investigationId;

  const body = await parseJsonBody<{
    platform?: string;
    account?: string;
    removed_reason?: string;
    removedReason?: string;
  }>(request);
  if (body instanceof Response) return body;

  if (!body.account || !body.platform) {
    return jsonResponse({ error: 'platform and account are required' }, 400);
  }

  const active = await queryOne<{ count: number }>(
    env.DB,
    `SELECT COUNT(*) AS count FROM seed_accounts
     WHERE investigation_id = ?
       AND platform = ?
       AND account_identifier = ?
       AND removed_at IS NULL`,
    [investigationId, body.platform, body.account]
  );
  if (!active?.count) {
    return jsonResponse(
      {
        error: `Active seed not found: ${body.platform}:${body.account}`,
      },
      404
    );
  }

  const now = new Date().toISOString();
  const reasonPlain =
    body.removed_reason ?? body.removedReason ?? 'Removed via API';
  const reason = await packTextCell(reasonPlain, {
    key: ctx.encKey ?? null,
    investigationId,
    column: 'seed_accounts.removed_reason',
  });

  // The soft-delete UPDATE (§5.1) is gated on committed-active status via an
  // EXISTS predicate so a stale-active cache read cannot mutate a sealed
  // investigation (§3.1). The precheck above already confirmed an active seed
  // exists, so 0 rows changed here means the investigation was sealed/archived
  // at write time: refuse rather than silently no-op.
  const changes = await softDeleteSeedIfActive(env.DB, {
    investigationId,
    platform: body.platform,
    account: body.account,
    now,
    reason,
  });
  if (changes === 0) {
    return readOnlyResponse();
  }

  return jsonResponse({
    investigationId,
    platform: body.platform,
    account: body.account,
    removed_at: now,
    removed_reason: reasonPlain,
    removed_count: changes,
  });
}

async function handleFeatures(ctx: RouteContext): Promise<Response> {
  const { env, url } = ctx;
  const investigationId = ctx.investigationId;

  const parsed = parseFeaturesQueryParams(investigationId, url.searchParams);
  if ('error' in parsed) {
    return jsonResponse({ error: parsed.error }, 400);
  }

  const result = await queryInvestigationFeatures(env.DB, {
    ...parsed,
    encKey: ctx.encKey ?? null,
  });
  return jsonResponse(result);
}

async function handleAttribute(ctx: RouteContext): Promise<Response> {
  const { env, request, url } = ctx;
  const investigationId = ctx.investigationId;

  // Attribution has no single gating statement (it fans out into many writes,
  // or dispatches an async job), so re-check status at write time against an
  // uncached committed read before doing any work. A stale-active cache read
  // in the requireWrite guard must not launch a run on a sealed investigation
  // (§3.1 immutable archival; observed as a seal-then-attribute race).
  const guard = await guardWriteOrRespond(env, investigationId);
  if (guard) return guard;

  let body: Record<string, unknown> = {};
  if (request.body && request.headers.get('content-type')?.includes('application/json')) {
    const parsed = await parseJsonBody<Record<string, unknown> | null>(request);
    if (parsed instanceof Response) return parsed;
    body = parsed ?? {};
  } else {
    const bytes = await readRequestBytes(request);
    if (bytes instanceof Response) return bytes;
  }

  const accountFilterParam = url.searchParams.get('accountFilter');
  const accountFilter =
    (Array.isArray(body.account_filter) ? (body.account_filter as string[]) : undefined) ??
    (Array.isArray(body.accountFilter) ? (body.accountFilter as string[]) : undefined) ??
    (accountFilterParam ? accountFilterParam.split(',').map(s => s.trim()).filter(Boolean) : undefined);

  // Pair fan-out ceiling before credential work or LLM spend (#189).
  const caps = resolveResourceCaps(env);
  const accountCount = await countAttributionAccounts(
    env,
    investigationId,
    accountFilter
  );
  const pairs = canonicalPairCount(accountCount);
  if (pairs > caps.maxAttributionPairs) {
    return jsonResponse(pairCapExceeded(caps.maxAttributionPairs, pairs), 400);
  }

  const credentials = resolveAttributionCredentials({
    envAiGatewayUrl: env.AI_GATEWAY_URL,
    envAnthropicApiKey: env.ANTHROPIC_API_KEY,
    envCfAigToken: env.CF_AIG_TOKEN,
    requestHeaders: request.headers,
    body,
    allowedGatewayHosts: parseAllowedGatewayHosts(env.AI_GATEWAY_ALLOWED_HOSTS),
    publicByokOnly: isTruthyFlag(env.PUBLIC_BYOK_ONLY),
  });
  if ('error' in credentials) {
    // BYOK-only with no visitor credentials is a client precondition, not a
    // server fault: emit a stable machine-readable code (the web UI and API
    // clients branch on `error`, not the prose) with HTTP 400. All other
    // credential-resolution failures stay 503.
    if (credentials.code === 'byok_required') {
      return jsonResponse({ error: 'byok_required', message: credentials.error }, 400);
    }
    if (credentials.code === 'invalid_provider_credentials') {
      return jsonResponse({ error: credentials.error, code: credentials.code }, 400);
    }
    return jsonResponse({ error: credentials.error }, 503);
  }

  const skipTriage =
    url.searchParams.get('skipTriage') === 'true' || body.skipTriage === true;

  const maxRetriesRaw = body.maxRetries ?? body.max_retries;
  const maxRetries =
    typeof maxRetriesRaw === 'number' ? maxRetriesRaw : undefined;

  const randomizationSeed =
    typeof body.randomizationSeed === 'string'
      ? body.randomizationSeed
      : typeof body.randomization_seed === 'string'
        ? body.randomization_seed
        : undefined;

  // Async path (#69, #379): server-credentials-only runs start an
  // AttributionWorkflow instance and return 202 + a job id. BYOK requests
  // (credential source 'request') stay synchronous, so a user AI key never
  // reaches a Workflow. An encrypted investigation hands its key over as a
  // sealed blob in the instance params (migration 0022); with no usable blob
  // the job is refused, never run as plaintext writes.
  if (shouldRunAttributionAsync(env, credentials.source)) {
    let encryptedWith: { accessToken: string } | undefined;
    if (ctx.auth?.crypto_version) {
      const token = extractAccessToken(request, url);
      if (!ctx.encKey || !token || !env.WORKFLOW_HANDOFF_SECRET) {
        return jsonResponse(
          {
            error: 'encryption_key_required',
            message:
              'Encrypted async attribution requires the access token and WORKFLOW_HANDOFF_SECRET for the key handoff.',
          },
          400
        );
      }
      encryptedWith = { accessToken: token };
    }
    try {
      const { jobId, status } = await enqueueAttributionJob(
        env,
        investigationId,
        {
          accountFilter,
          skipTriage,
          maxRetries,
          randomizationSeed,
        },
        encryptedWith
      );
      return jsonResponse({ investigationId, jobId, status, mode: 'async' }, 202);
    } catch (err) {
      if (err instanceof InvestigationAccessError) {
        return jsonResponse({ error: err.message, code: err.code }, accessErrorStatus(err.code));
      }
      if (err instanceof AttributionKeyRequiredError) {
        return jsonResponse({ error: 'encryption_key_required', message: err.message }, 400);
      }
      throw err;
    }
  }

  const db = resolveDatabase(env.DB);
  const summaries = await runAttribution(
    {
      DB: db,
      ARCHIVE: env.ARCHIVE,
      AI_GATEWAY_URL: credentials.aiGatewayUrl,
      LLM_PROVIDER: credentials.provider,
      CF_AIG_TOKEN: credentials.cfAigToken,
      ...(credentials.provider === 'openai' ? {
        OPENAI_API_KEY: credentials.openaiApiKey,
        TRIAGE_MODEL: env.OPENAI_TRIAGE_MODEL ?? OPENAI_TRIAGE_MODEL,
        REASONING_MODEL: env.OPENAI_REASONING_MODEL ?? OPENAI_REASONING_MODEL,
        OPENAI_TRIAGE_EFFORT: parseOpenAiEffort(env.OPENAI_TRIAGE_EFFORT, 'none'),
        OPENAI_REASONING_EFFORT: parseOpenAiEffort(env.OPENAI_REASONING_EFFORT, 'medium'),
      } : {
        ANTHROPIC_API_KEY: credentials.anthropicApiKey,
        TRIAGE_MODEL: env.TRIAGE_MODEL ?? 'claude-haiku-4-5',
        REASONING_MODEL: env.REASONING_MODEL ?? 'claude-opus-4-8',
      }),
    },
    {
      investigationId,
      accountFilter,
      skipTriage,
      maxRetries,
      randomizationSeed,
      encKey: ctx.encKey ?? null,
      expectedAccessTokenHash: ctx.auth!.access_token_hash,
    }
  ).catch((err: unknown) => {
    if (err instanceof InvestigationAccessError) {
      return jsonResponse({ error: err.message, code: err.code }, accessErrorStatus(err.code));
    }
    throw err;
  });
  if (summaries instanceof Response) return summaries;

  return jsonResponse({
    investigationId,
    pair_count: summaries.length,
    credential_source: credentials.source,
    provider: credentials.provider ?? 'anthropic',
    runs: summaries,
    mode: 'sync',
  });
}

async function handleListRuns(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const investigationId = ctx.investigationId;
  const rows = await listAttributionRuns(env.DB, investigationId, ctx.encKey ?? null);
  return jsonResponse({ investigationId, runs: rows, count: rows.length });
}

async function handleSingleRun(ctx: RouteContext): Promise<Response> {
  const { env, request, url, params } = ctx;
  const investigationId = params[0] ?? '';
  const runId = Number(params[1]);

  if (!Number.isInteger(runId) || runId < 1) {
    return jsonResponse({ error: 'run_id must be a positive integer' }, 400);
  }

  const auth = await authorizeOrRespond(env, request, url, investigationId);
  if (auth instanceof Response) return auth;

  const encKey = await resolveEncKey(request, url, auth, investigationId);
  const run = await getAttributionRun(env.DB, investigationId, runId, encKey);
  if (!run) {
    return jsonResponse({ error: `Attribution run not found: ${runId}` }, 404);
  }

  return jsonResponse({ investigationId, run });
}

async function handleInvestigationPacket(ctx: RouteContext): Promise<Response> {
  const { env, request, url, params } = ctx;
  const investigationId = params[0] ?? '';

  const auth = await authorizeOrRespond(env, request, url, investigationId);
  if (auth instanceof Response) return auth;

  const practitioner = url.searchParams.get('practitioner')?.trim() || undefined;
  const redactParam = url.searchParams.get('redact');
  const practitionerRedactions = url.searchParams
    .getAll('redact_account')
    .map((v) => v.trim())
    .filter(Boolean);

  if (auth.status === 'sealed') await signSealedManifest(env, investigationId, auth.sealed_manifest_sha256);
  const encKey = await resolveEncKey(request, url, auth, investigationId);
  const packet = await buildInvestigationEvidencePacket(
    env.DB,
    env.ARCHIVE,
    investigationId,
    {
      practitionerIdentity: practitioner,
      redaction: {
        pseudonymizeControls: redactParam !== 'false',
        practitionerRedactions:
          practitionerRedactions.length > 0 ? practitionerRedactions : undefined,
      },
      packetSigner: env.SIGNER_PRIVATE_KEY
        ? { privateKey: env.SIGNER_PRIVATE_KEY, signerId: env.SIGNER_ID }
        : undefined,
      manifestTrust: { privateKey: env.SIGNER_PRIVATE_KEY, publicKey: env.SIGNER_PUBLIC_KEY },
    },
    encKey
  );

  if (!packet) {
    return jsonResponse(
      { error: 'No attribution runs found for investigation-level packet' },
      404
    );
  }

  if (url.searchParams.get('format') === 'markdown') {
    return new Response(packet.markdown + '\n', {
      status: 200,
      headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
    });
  }

  return jsonResponse(packet);
}

async function handlePacket(ctx: RouteContext): Promise<Response> {
  const { env, request, url, params } = ctx;
  const investigationId = params[0] ?? '';
  const runId = Number(params[1]);

  if (!Number.isInteger(runId) || runId < 1) {
    return jsonResponse({ error: 'run_id must be a positive integer' }, 400);
  }

  const auth = await authorizeOrRespond(env, request, url, investigationId);
  if (auth instanceof Response) return auth;

  if (auth.status === 'sealed') await signSealedManifest(env, investigationId, auth.sealed_manifest_sha256);
  const encKey = await resolveEncKey(request, url, auth, investigationId);
  const packet = await buildEvidencePacket(
    env.DB,
    env.ARCHIVE,
    investigationId,
    runId,
    env.SIGNER_PRIVATE_KEY
      ? { privateKey: env.SIGNER_PRIVATE_KEY, signerId: env.SIGNER_ID }
      : undefined,
    encKey,
    { privateKey: env.SIGNER_PRIVATE_KEY, publicKey: env.SIGNER_PUBLIC_KEY }
  );
  if (!packet) {
    return jsonResponse({ error: `Attribution run not found: ${runId}` }, 404);
  }

  if (url.searchParams.get('format') === 'markdown') {
    return new Response(packet.markdown + '\n', {
      status: 200,
      headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
    });
  }

  if (url.searchParams.get('format') === 'pdf') {
    if (!vpcPdfEnabled(env)) {
      return jsonResponse(
        {
          error: 'PDF rendering requires VPC_PDF, PDF_WORKER_URL, and PDF_SECRET',
          hint: 'Set PDF_SECRET via wrangler secret put PDF_SECRET and deploy containers/pdf-worker',
        },
        503
      );
    }

    const title = packetDocumentTitle(investigationId, runId);
    const html = await packetMarkdownToHtml(packet.markdown, title);
    const pdfResponse = await dispatchPdfRender(env, {
      investigationId,
      attributionRunId: runId,
      html,
      pdfaProfile: '2b',
    });

    if (!pdfResponse.ok) {
      // Paper §8.1.2: report a render failure without exposing container details.
      console.error('PDF renderer failed:', { status: pdfResponse.status });
      return jsonResponse({ error: 'PDF renderer failed', code: 'pdf_render_failed' }, 502);
    }

    const pdfBytes = await pdfResponse.arrayBuffer();
    const filename = packetPdfFilename(investigationId, String(runId));
    return new Response(pdfBytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'X-PDF-A-Profile': '2b',
      },
    });
  }

  return jsonResponse(packet);
}

/** Preview or import a bounded, scoped dataset from an existing Apify run (§3.1, §5.4, §5.5). */
async function handleCompletedApifyRun(ctx: RouteContext): Promise<Response> {
  const { env, request, investigationId } = ctx;
  const capHash = ctx.auth!.access_token_hash;
  const encKey = ctx.encKey ?? null;
  const send = (data: unknown, status = 200) => {
    const response = jsonResponse(data, status);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  };

  try {
    const body = await parseJsonBody<unknown>(request, 2048);
    if (body instanceof Response) return body;
    const selection = parseApifyRunRequest(body);
    const token = request.headers.get('X-Apify-Api-Token') ?? '';
    if (!/^[!-~]{1,2700}$/.test(token)) {
      return send({ code: 'apify_token_required', error: 'Enter an Apify token with access to the run and dataset.' }, 400);
    }
    const db = resolveDatabase(env.DB);
    const initial = await db.withTransaction(async (tx) => {
      const { generation } = await lockActiveInvestigation(tx, investigationId, capHash);
      const { jobId, existing } = await resolveCompletedApifyJob(tx, investigationId, generation, selection.runId);
      if (existing) return { jobId, status: existing.status };
      return { scope: await loadApifyImportScope(tx, investigationId, encKey, selection) };
    });
    if ('jobId' in initial) return send({ jobId: initial.jobId, status: initial.status, replayed: true });

    const limit = Math.min(resolveResourceCaps(env).maxIngestItems, MAX_APIFY_IMPORT_ITEMS);
    const { items, provenance, digest } = await prepareCompletedApifyRun(selection.runId, token, initial.scope, limit);
    if (!selection.previewDigest) return send({ provenance, previewDigest: digest });
    if (selection.previewDigest !== digest) {
      throw new ApifyRunImportError('stale_apify_preview', 409, 'The dataset or scope changed. Review the import again.');
    }
    if (!items.length) {
      throw new ApifyRunImportError('empty_apify_import', 422, 'No evidence rows matched the active seeds and selected dates.');
    }

    const result = await ingestApifyPlatform(selection.platform, env, investigationId, items, {
      encKey, expectedAccessTokenHash: capHash,
      accessToken: extractAccessToken(request, ctx.url) ?? undefined,
      completedApifyRun: { provenance, selection, scope: initial.scope.identity },
    });
    return send({
      jobId: result.jobId, replayed: result.replayed ?? false,
    }, result.delegatedToWorkflow ? 202 : 200);
  } catch (error) {
    if (error instanceof ApifyRunImportError) return send({ code: error.code, error: error.message }, error.status);
    return mapIngestError(error);
  }
}

async function handleIngestApifyAuto(ctx: RouteContext): Promise<Response> {
  return runIngestUpload(ctx, ingestApify);
}

async function runIngestUpload(
  ctx: RouteContext,
  ingest: typeof ingestApify
): Promise<Response> {
  const { env, request } = ctx;
  const investigationId = ctx.investigationId;
  const guard = await guardWriteOrRespond(env, investigationId);
  if (guard) return guard;

  const parsed = await parseIngestItems(request);
  if (parsed instanceof Response) return parsed;

  const caps = resolveResourceCaps(env);
  const flattened = flattenIngestItems(parsed, caps.maxIngestItems);
  if (flattened.truncated || flattened.items.length > caps.maxIngestItems) {
    return jsonResponse(
      ingestCapExceeded(
        caps.maxIngestItems,
        Math.max(flattened.items.length, caps.maxIngestItems + 1)
      ),
      400
    );
  }

  try {
    const result = await ingest(env, investigationId, flattened.items, {
      encKey: ctx.encKey ?? null,
      accessToken: extractAccessToken(ctx.request, ctx.url) ?? undefined,
      expectedAccessTokenHash: ctx.auth!.access_token_hash,
    });
    return jsonResponse(result, result.delegatedToWorkflow ? 202 : 200);
  } catch (err) {
    return mapIngestError(err);
  }
}

function mapIngestError(err: unknown): Response {
  if (err instanceof InvestigationAccessError) {
    return jsonResponse({ error: err.message, code: err.code }, accessErrorStatus(err.code));
  }
  if (err instanceof EncryptedIngestKeyRequiredError) {
    return jsonResponse(
      {
        error: 'encryption_key_required',
        message: err.message,
      },
      400
    );
  }
  if (err instanceof EmptyApifyIngestError || err instanceof ApifyPlatformMismatchError) {
    return jsonResponse({ error: 'unsupported_export', message: err.message }, 400);
  }
  // Paper §3.1: an append past its time limit can still land, and a lock error
  // can follow a stored artifact, so this text must not say that nothing
  // changed (docs/API.md, Ingest).
  if (err instanceof ManifestBusyError || isLockConflict(err)) {
    return busyRetryResponse(
      'The investigation is busy with another write. The ingest did not finish, and part of it can be stored. Read the manifest before you retry.'
    );
  }
  throw err;
}

const MAX_INGEST_FILES = 16;

async function parseIngestItems(request: Request): Promise<unknown[] | Response> {
  const contentType = request.headers.get('content-type') || '';
  if (contentType.toLowerCase().includes('multipart/form-data')) {
    const bytes = await readRequestBytes(request);
    if (bytes instanceof Response) return bytes;

    let formData: FormData;
    try {
      formData = await new Response(bytes, {
        headers: { 'Content-Type': contentType },
      }).formData();
    } catch {
      return jsonResponse({ error: 'Request body must be valid multipart form data', code: 'invalid_multipart_body' }, 400);
    }

    const fileEntries = formData.getAll('file').filter((entry): entry is File => typeof entry !== 'string');
    if (fileEntries.length > MAX_INGEST_FILES) {
      return jsonResponse(
        {
          error: 'Upload exceeds the ingest file count limit',
          code: 'too_many_files',
          limit: MAX_INGEST_FILES,
          attempted: fileEntries.length,
        },
        413
      );
    }

    const allItems: unknown[] = [];
    for (const file of fileEntries) {
      try {
        const parsed: unknown = JSON.parse(await file.text());
        for (const item of unwrapIngestItems(parsed)) allItems.push(item);
      } catch {
        return jsonResponse({ error: 'Invalid JSON in uploaded file' }, 400);
      }
    }

    if (allItems.length === 0) return jsonResponse({ error: 'No valid files uploaded' }, 400);
    return allItems;
  }

  const parsed = await parseJsonBody<unknown>(request);
  return parsed instanceof Response ? parsed : unwrapIngestItems(parsed);
}

function unwrapIngestItems(payload: unknown): unknown[] {
  const body = payload as { items?: unknown[]; data?: unknown[] } | null;
  return Array.isArray(payload)
    ? payload
    : Array.isArray(body?.items)
      ? body.items
      : Array.isArray(body?.data)
        ? body.data
        : [payload];
}

async function handleIngestJobStatus(ctx: RouteContext): Promise<Response> {
  const { env, params } = ctx;
  const investigationId = ctx.investigationId;
  const jobId = params[1] ?? '';

  const row = await readCommittedRow(
    env.DB,
    `SELECT job_id, investigation_id, provider, status, item_count,
            manifest_hashes, raw_file_hashes, container_name,
            started_at, completed_at, error_message, created_at
     FROM ingest_jobs
     WHERE job_id = ? AND investigation_id = ?`,
    [jobId, investigationId]
  );

  if (!row) {
    return jsonResponse({ error: `Ingest job not found: ${jobId}` }, 404);
  }

  return jsonResponse({
    job: { ...row, error_message: publicJobErrorMessage(row.error_message) },
  });
}

async function handleAttributionJobStatus(ctx: RouteContext): Promise<Response> {
  const { env, params } = ctx;
  const investigationId = ctx.investigationId;
  const jobId = params[1] ?? '';

  const row = await readCommittedRow(
    env.DB,
    `SELECT job_id, investigation_id, status, pair_count,
            container_name, started_at, completed_at, error_message, created_at
     FROM attribution_jobs
     WHERE job_id = ? AND investigation_id = ?`,
    [jobId, investigationId]
  );

  if (!row) {
    return jsonResponse({ error: `Attribution job not found: ${jobId}` }, 404);
  }

  return jsonResponse({
    job: { ...row, error_message: publicJobErrorMessage(row.error_message) },
  });
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

async function authorizeOrRespond(
  env: Env,
  request: Request,
  url: URL,
  investigationId: string,
  requireWrite = false,
  allowPurging = false
): Promise<InvestigationRow | Response> {
  try {
    return await authorizeInvestigation(env.DB, request, url, investigationId, {
      requireWrite,
      allowPurging,
    });
  } catch (err) {
    if (err instanceof InvestigationAccessError) {
      return jsonResponse({ error: err.message, code: err.code }, accessErrorStatus(err.code));
    }
    throw err;
  }
}

/**
 * Write-time seal enforcement for mutations that cannot be expressed as one
 * status-gated statement (attribution, ingest). Reads committed status through
 * an uncached transactional read; returns a 403 read_only Response when the
 * investigation is not active, or null to proceed (§3.1).
 */
async function guardWriteOrRespond(
  env: Env,
  investigationId: string
): Promise<Response | null> {
  try {
    await assertInvestigationActiveForWrite(env.DB, investigationId);
    return null;
  } catch (err) {
    if (err instanceof InvestigationAccessError) {
      return jsonResponse({ error: err.message, code: err.code }, accessErrorStatus(err.code));
    }
    throw err;
  }
}

/** Uniform 403 for a write refused because the investigation is not active. */
/**
 * A lock wait that ran past its bound is a retry, not a server fault (#376).
 * Covers the coordinator bound and a MySQL lock wait timeout (errno 1205).
 */
function retryLaterResponse(err: unknown): Response | null {
  const lockWait = errorCodes(err).errno === 1205;
  if (!(err instanceof ManifestBusyError) && !lockWait) return null;
  return busyRetryResponse('The investigation is busy with another write. Retry shortly.');
}

/**
 * MySQL lock wait timeout (errno 1205) or deadlock (errno 1213), by number only.
 * A feature batch error holds the number in `driver`.
 */
function isLockConflict(err: unknown): boolean {
  const { errno } = errorCodes(err instanceof FeatureBatchWriteError ? err.driver : err);
  return errno === 1205 || errno === 1213;
}

/** Answer 503 busy_retry when a lock conflict stops a handler. All other errors pass. */
function retryOnLockConflict(
  handler: (ctx: RouteContext) => Promise<Response>,
  message: string
): (ctx: RouteContext) => Promise<Response> {
  return async (ctx) => {
    try {
      return await handler(ctx);
    } catch (err) {
      if (isLockConflict(err)) return busyRetryResponse(message);
      throw err;
    }
  };
}

function busyRetryResponse(message: string): Response {
  return new Response(
    JSON.stringify({ error: message, code: 'busy_retry', retry_after_seconds: 5 }, null, 2) + '\n',
    { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '5' } }
  );
}

function lockBoundMs(env: Env): number | undefined {
  const value = Number(env.MANIFEST_LOCK_BOUND_MS);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function manifestClosedResponse(err: ManifestClosedError): Response {
  return jsonResponse({ error: 'The manifest is closed for this investigation.', code: err.code }, 409);
}

function readOnlyResponse(): Response {
  return jsonResponse(
    {
      error:
        'Investigation is not active (sealed or archived) and cannot be modified. Unseal is not supported; create a new investigation to continue work.',
      code: 'read_only',
    },
    accessErrorStatus('read_only')
  );
}

/** Parse a JSON request body with the shared size limit and typed errors. */
async function parseJsonBody<T>(request: Request, maxBytes?: number): Promise<T | Response> {
  const buf = await readRequestBytes(request, maxBytes);
  if (buf instanceof Response) return buf;
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as T;
  } catch {
    return jsonResponse(
      { error: 'Request body must be valid JSON', code: 'invalid_json_body' },
      400
    );
  }
}

/** Parse a Wrangler var as a boolean flag ("true"/"1", case-insensitive). */
function isTruthyFlag(value: string | number | boolean | undefined): boolean {
  const flag = String(value ?? '').trim().toLowerCase();
  return flag === 'true' || flag === '1';
}

/**
 * Hosted creation gate (#398). In production only an explicit "0" opens
 * creation; unset, empty and unknown values close it, so a hand deploy that
 * drops the var cannot reopen creation. Other environments keep the
 * self-host rule: only a truthy flag closes it. Keep in step with
 * web/worker.js isHostedCreationClosed.
 */
function isHostedCreationClosed(env: Pick<Env, 'ENVIRONMENT' | 'HOSTED_MAINTENANCE'>): boolean {
  if (env.ENVIRONMENT === 'production') {
    return String(env.HOSTED_MAINTENANCE ?? '').trim() !== '0';
  }
  return isTruthyFlag(env.HOSTED_MAINTENANCE);
}

/**
 * Count accounts that would enter the attribution pair loop (#189).
 * With accountFilter: the distinct (platform, account) set the runner's
 * resolveAccountPlatforms resolves, i.e. seeds of any removed_at, then the
 * account_features fallback for identifiers that are not seeds. Identifiers
 * that resolve to neither are not counted (the runner rejects them).
 * Without: all active seeds, matching loadSeedAccounts.
 */
async function countAttributionAccounts(
  env: Env,
  investigationId: string,
  accountFilter: string[] | undefined
): Promise<number> {
  if (accountFilter && accountFilter.length > 0) {
    const unique = [...new Set(accountFilter.map((s) => s.trim()).filter(Boolean))];
    if (unique.length === 0) return 0;
    const placeholders = unique.map(() => '?').join(', ');
    const seedRows = await query<{ account_identifier: string; platform: string }>(
      env.DB,
      `SELECT DISTINCT account_identifier, platform FROM seed_accounts
       WHERE investigation_id = ?
         AND account_identifier IN (${placeholders})`,
      [investigationId, ...unique]
    );
    const resolved = new Set<string>();
    const accounts = new Set<string>();
    for (const r of seedRows) {
      resolved.add(r.account_identifier);
      accounts.add(`${r.platform}\0${r.account_identifier}`);
    }
    const unresolved = unique.filter((a) => !resolved.has(a));
    if (unresolved.length > 0) {
      const fallbackRows = await query<{ account_identifier: string; platform: string }>(
        env.DB,
        `SELECT DISTINCT account_identifier, platform FROM account_features
         WHERE investigation_id = ?
           AND superseded_at IS NULL
           AND account_identifier IN (${unresolved.map(() => '?').join(', ')})`,
        [investigationId, ...unresolved]
      );
      for (const r of fallbackRows) {
        accounts.add(`${r.platform}\0${r.account_identifier}`);
      }
    }
    return accounts.size;
  }

  const row = await queryOne<{ count: number }>(
    env.DB,
    `SELECT COUNT(*) AS count FROM seed_accounts
     WHERE investigation_id = ? AND removed_at IS NULL`,
    [investigationId]
  );
  return Number(row?.count ?? 0);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2) + '\n', {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
