import { sha256 } from '../archive/hash';
import { readTextCell } from '../crypto/feature-cells';
import type { TransactionHandle } from '../db';
import { parseInvestigationMetadata } from '../investigations/metadata';
import { readRequestBytes } from '../workers/request-body';
import { apifyRunActor, normalizeApifySeed, twitterUserScope, type TwitterUserScope } from './apify-run-actors';
import { DEFAULT_MAX_JSON_BODY_BYTES } from './collect-limit';
import { isRecord, type DetectedPlatform } from './platform-detect';

const API_ORIGIN = 'https://api.apify.com';
const PLATFORMS: readonly DetectedPlatform[] = ['twitter', 'instagram', 'reddit', 'bluesky', 'mastodon', 'tiktok', 'youtube', 'facebook'];
const PAGE_SIZE = 100;
export const MAX_APIFY_IMPORT_ITEMS = 500;
// Apify updates storage metadata around the end of a run; later changes are not the Actor's.
const STORAGE_MODIFIED_GRACE_MS = 60_000;

export class ApifyRunImportError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9]{1,128}$/.test(value);
}

function dateBoundary(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value + 'T') ? time : NaN;
}

export function parseApifyRunRequest(body: unknown) {
  if (!isRecord(body) || !validId(body.runId)) {
    throw new ApifyRunImportError('invalid_run_id', 400, 'Enter an Apify run ID.');
  }
  const start = dateBoundary(body.start);
  const end = dateBoundary(body.end);
  if (!(start < end)) {
    throw new ApifyRunImportError('invalid_window', 400, 'Enter a UTC start date and a later end date.');
  }
  const digest = body.previewDigest;
  if (digest !== undefined && (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) {
    throw new ApifyRunImportError('invalid_preview', 400, 'Review the import preview first.');
  }
  const platform = body.platform === undefined ? 'twitter' : body.platform;
  if (typeof platform !== 'string' || !PLATFORMS.includes(platform as DetectedPlatform)) {
    throw new ApifyRunImportError('unsupported_apify_platform', 400, 'Select a supported Apify platform.');
  }
  return { runId: body.runId, platform: platform as DetectedPlatform, start, end, previewDigest: digest };
}

export type ApifyRunSelection = ReturnType<typeof parseApifyRunRequest>;

export async function loadApifyImportScope(
  tx: TransactionHandle, investigationId: string, encKey: CryptoKey | null, selection: Pick<ApifyRunSelection, 'platform' | 'start' | 'end'>
) {
  const { platform } = selection;
  const seedRows = await tx.prepare(
    "SELECT account_identifier FROM seed_accounts WHERE investigation_id = ? AND platform = ? AND removed_at IS NULL"
  ).bind(investigationId, platform).all<{ account_identifier: string }>();
  const handles = new Set((seedRows.results ?? []).map((row) => normalizeApifySeed(platform, row.account_identifier)).filter(Boolean));
  if (!handles.size) {
    throw new ApifyRunImportError(
      platform === 'twitter' ? 'no_twitter_seeds' : 'no_apify_seeds', 400,
      'Add an active seed for the selected platform before importing a run.',
    );
  }

  const row = await tx.prepare('SELECT metadata_json FROM investigations WHERE id = ?')
    .bind(investigationId).first<{ metadata_json: string | null }>();
  const metadata = await readTextCell(row?.metadata_json ?? null, {
    key: encKey, investigationId, column: 'investigations.metadata_json',
  });
  const bounds = parseInvestigationMetadata(metadata).time_bounds;
  const start = bounds?.start ? Math.max(selection.start, Date.parse(bounds.start)) : selection.start;
  const end = bounds?.end ? Math.min(selection.end, Date.parse(bounds.end)) : selection.end;
  if (!(start < end)) {
    throw new ApifyRunImportError('outside_investigation_window', 400, 'The dates fall outside the investigation window.');
  }
  return {
    platform, handles, start, end,
    identity: JSON.stringify([platform, [...handles].sort(), start, end]),
  };
}

type Scope = Awaited<ReturnType<typeof loadApifyImportScope>>;

function isRedirect(response: Response): boolean {
  return (response.type as string) === 'opaqueredirect' || response.status === 0 || (response.status >= 300 && response.status < 400);
}

async function readApify(path: string, token: string, signal: AbortSignal, byteLimit: number) {
  try {
    const response = await fetch(new URL(path, API_ORIGIN), {
      headers: {
        Authorization: `Bearer ${token}`, Accept: 'application/json',
        'X-Apify-Integration-Platform': 'Common Thread',
      },
      // 'error' throws on Workers without the fetch_redirect_error flag; reject 3xx explicitly instead.
      redirect: 'manual',
      cache: 'no-store',
      signal,
    });
    if (isRedirect(response)) {
      await response.body?.cancel().catch(() => undefined);
      throw new ApifyRunImportError('apify_unavailable', 502, 'Apify could not return this run or dataset.');
    }
    if ([401, 403, 404].includes(response.status)) {
      throw new ApifyRunImportError('apify_access_denied', 403, 'Apify did not grant access to this run or dataset.');
    }
    if (!response.ok) {
      throw new ApifyRunImportError('apify_unavailable', 502, 'Apify could not return this run or dataset.');
    }
    const bytes = await readRequestBytes(response, byteLimit);
    if (bytes instanceof Response) {
      throw new ApifyRunImportError('apify_dataset_too_large', 413, 'The Apify response exceeded the byte limit.');
    }
    return { data: JSON.parse(new TextDecoder().decode(bytes)) as unknown, byteLength: bytes.byteLength };
  } catch (error) {
    if (error instanceof ApifyRunImportError) throw error;
    throw new ApifyRunImportError('apify_unavailable', 502, 'Apify did not return a usable response.');
  }
}

function assertUnmodifiedSinceFinish(info: unknown, finishedAt: number, label: string): string {
  const modified = isRecord(info) && isRecord(info.data) && typeof info.data.modifiedAt === 'string'
    ? Date.parse(info.data.modifiedAt) : NaN;
  if (!Number.isFinite(modified)) {
    throw new ApifyRunImportError('apify_provenance_unverifiable', 422, `Apify did not report when the run ${label} last changed.`);
  }
  if (modified > finishedAt + STORAGE_MODIFIED_GRACE_MS) {
    throw new ApifyRunImportError('apify_storage_modified', 409,
      `The run ${label} changed after the run finished, so its rows may not come from the Actor. Use a fresh run.`);
  }
  return new Date(modified).toISOString();
}

export async function prepareCompletedApifyRun(runId: string, token: string, scope: Scope, maxItems: number) {
  const signal = AbortSignal.timeout(20_000);
  const { data: response } = await readApify(`/v2/actor-runs/${runId}`, token, signal, DEFAULT_MAX_JSON_BODY_BYTES);
  const run = isRecord(response) ? response.data : null;
  const actor = isRecord(run) ? apifyRunActor(run.actId) : undefined;
  if (!isRecord(run) || run.id !== runId || !actor || actor.platform !== scope.platform
      || !validId(run.actId) || !validId(run.buildId) || !validId(run.defaultDatasetId)) {
    throw new ApifyRunImportError('unsupported_apify_run', 422, 'This run does not match an approved Actor for the selected platform.');
  }
  if (run.status !== 'SUCCEEDED') {
    throw new ApifyRunImportError('apify_run_incomplete', 409, 'Use a run that completed successfully in Apify.');
  }

  let userScope: TwitterUserScope | undefined;
  if (run.actId === 'V38PZzpEgOfeeWvZY') {
    if (!validId(run.defaultKeyValueStoreId)) {
      throw new ApifyRunImportError('unsupported_apify_run', 422, 'The X user run has no verifiable input.');
    }
    const { data: input } = await readApify(
      `/v2/key-value-stores/${run.defaultKeyValueStoreId}/records/INPUT`, token, signal, 64 * 1024,
    );
    userScope = twitterUserScope(input, scope.handles) ?? undefined;
    if (!userScope) {
      throw new ApifyRunImportError('unsupported_apify_input', 422,
        'Use one active X seed and explicitly select a profile, followers, or following run with retweeters disabled.');
    }
  }

  // Apify lets the token holder append to a finished run's dataset and overwrite its INPUT.
  // Refuse storage changed after the run finished: its rows or input may not be the Actor's.
  const finishedAt = typeof run.finishedAt === 'string' ? Date.parse(run.finishedAt) : NaN;
  if (!Number.isFinite(finishedAt)) {
    throw new ApifyRunImportError('apify_provenance_unverifiable', 422, 'Apify did not report when this run finished.');
  }
  const { data: datasetInfo } = await readApify(`/v2/datasets/${run.defaultDatasetId}`, token, signal, 64 * 1024);
  const datasetModifiedAt = assertUnmodifiedSinceFinish(datasetInfo, finishedAt, 'dataset');
  let storeModifiedAt: string | undefined;
  if (userScope) {
    const { data: storeInfo } = await readApify(`/v2/key-value-stores/${run.defaultKeyValueStoreId}`, token, signal, 64 * 1024);
    storeModifiedAt = assertUnmodifiedSinceFinish(storeInfo, finishedAt, 'input store');
  }

  // Read one item beyond the cap to distinguish a full page from truncation.
  // The byte budget stops the read and marks partial coverage instead of failing the import.
  const rows: unknown[] = [];
  let remainingBytes = DEFAULT_MAX_JSON_BODY_BYTES;
  let pageLimit = PAGE_SIZE;
  let byteBudgetReached = false;
  while (rows.length <= maxItems && !byteBudgetReached) {
    let limit = Math.min(pageLimit, maxItems + 1 - rows.length);
    let page: Awaited<ReturnType<typeof readApify>> | undefined;
    while (!page) {
      const query = new URLSearchParams({ format: 'json', offset: String(rows.length), limit: String(limit) });
      try {
        page = await readApify(`/v2/datasets/${run.defaultDatasetId}/items?${query}`, token, signal, remainingBytes);
      } catch (error) {
        if (!(error instanceof ApifyRunImportError) || error.code !== 'apify_dataset_too_large') throw error;
        if (limit === 1) { byteBudgetReached = true; break; }
        // Retry a smaller page so the rows that fit are kept; later pages stay small.
        limit = Math.ceil(limit / 2);
        pageLimit = limit;
      }
    }
    if (!page) break;
    remainingBytes -= page.byteLength;
    if (!Array.isArray(page.data) || page.data.length > limit) {
      throw new ApifyRunImportError('invalid_apify_dataset', 502, 'Apify returned an invalid dataset page.');
    }
    rows.push(...page.data);
    if (page.data.length < limit) break;
  }

  const scanned = rows.slice(0, maxItems);
  const items: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const row of scanned) {
    if (!isRecord(row) || row.error || row.noResults) continue;
    const post = actor.project(row, scope.handles, finishedAt, userScope);
    if (!post || !scope.handles.has(post.account) || !(post.at >= scope.start && post.at < scope.end)
        || seen.has(post.id)) continue;
    seen.add(post.id);
    items.push(post.row);
  }
  const provenance = {
    platform: scope.platform,
    actor_id: run.actId, build_id: run.buildId, run_id: runId, dataset_id: run.defaultDatasetId,
    time_bounds: { start: new Date(scope.start).toISOString(), end: new Date(scope.end).toISOString() },
    coverage: 'partial' as const,
    ...(userScope ? { snapshot_kind: userScope.mode } : {}),
    scanned: scanned.length, accepted: items.length, excluded: scanned.length - items.length,
    truncated: rows.length > maxItems || byteBudgetReached,
    ...(byteBudgetReached ? { truncated_reason: 'byte_budget' as const }
      : rows.length > maxItems ? { truncated_reason: 'item_cap' as const } : {}),
    // The run was unmodified after it finished, within a grace window. This does not prove the Actor's output is correct.
    run_finished_at: new Date(finishedAt).toISOString(),
    dataset_modified_at: datasetModifiedAt,
    ...(storeModifiedAt ? { input_store_modified_at: storeModifiedAt } : {}),
  };
  const digest = await sha256(new TextEncoder().encode(JSON.stringify({ items, provenance, scope: scope.identity })));
  return { items, provenance: { ...provenance, preview_sha256: digest }, digest };
}

export type ApifyImportProvenance = Awaited<ReturnType<typeof prepareCompletedApifyRun>>['provenance'];
