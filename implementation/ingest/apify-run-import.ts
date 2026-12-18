import { sha256 } from '../archive/hash';
import { readTextCell } from '../crypto/feature-cells';
import type { TransactionHandle } from '../db';
import { parseInvestigationMetadata } from '../investigations/metadata';
import { readRequestBytes } from '../workers/request-body';
import { apifyRunActor, normalizeApifySeed, type RunPlatform } from './apify-run-actors';
import { DEFAULT_MAX_JSON_BODY_BYTES } from './collect-limit';
import { isRecord } from './platform-detect';

const API_ORIGIN = 'https://api.apify.com';
const PLATFORMS: readonly RunPlatform[] = ['instagram', 'reddit', 'bluesky', 'mastodon', 'tiktok', 'youtube', 'facebook'];
const PAGE_SIZE = 100;
export const MAX_APIFY_IMPORT_ITEMS = 500;
// X Actors the import used to accept. Refused by ID so the reason is clear. See docs/APIFY-PLATFORM-POLICY.md.
const X_ACTOR_IDS: ReadonlySet<string> = new Set(['nfp1fpt5gUlBwPcor', 'V38PZzpEgOfeeWvZY']);
const X_NOT_SUPPORTED = 'Common Thread does not connect to X collection because of the X terms of service; run the scrape yourself in Apify and upload the exported JSON.';
// The run INPUT must carry no login material. The read is capped; a larger INPUT is unverifiable.
const INPUT_BYTE_LIMIT = 64 * 1024;
const INPUT_MAX_DEPTH = 32;
// Declared login fields, per pinned Actor. The generic rule below also catches a rename.
// No pinned Actor needs an entry now: trudax/reddit-scraper-lite was dropped because it needs a
// sessionToken to read a user profile (measured 2026-12-18, common-thread#501).
const DECLARED_LOGIN_FIELDS: Readonly<Record<string, readonly string[]>> = {};
// Exact names (after lowercasing and removing - _ and spaces) that mean login material.
const LOGIN_KEY_EXACT: ReadonlySet<string> = new Set([
  'cookie', 'cookies', 'session', 'sessiontoken', 'sessionid', 'login', 'password', 'passwd', 'auth',
  'authorization', 'bearer', 'token', 'accesstoken', 'credentials', 'apikey', 'csrf', 'sid',
]);
// Compound names such as csrfToken, authToken, sessionCookie, userPassword, xApiKey.
const LOGIN_KEY_PART = /cookie|password|passwd|sessionid|sessiontoken|accesstoken|authtoken|apikey|csrf|bearer|authorization|credential|authheader/;
// Names that end in a login word: reddit_session, refreshToken, clientSecret, jwt, pwd.
const LOGIN_KEY_SUFFIX = /(?:token|session|secret|jwt|pwd)$/;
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
  const platform = body.platform;
  if (platform === 'twitter') throw new ApifyRunImportError('apify_x_not_supported', 422, X_NOT_SUPPORTED);
  if (typeof platform !== 'string' || !PLATFORMS.includes(platform as RunPlatform)) {
    throw new ApifyRunImportError('unsupported_apify_platform', 400, 'Select a supported Apify platform.');
  }
  return { runId: body.runId, platform: platform as RunPlatform, start, end, previewDigest: digest };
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
    throw new ApifyRunImportError('no_apify_seeds', 400, 'Add an active seed for the selected platform before importing a run.');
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

function isLoginKey(name: string, declared: readonly string[]): boolean {
  if (declared.includes(name)) return true;
  const key = name.toLowerCase().replace(/[-_\s]/g, '');
  return LOGIN_KEY_EXACT.has(key) || LOGIN_KEY_PART.test(key) || LOGIN_KEY_SUFFIX.test(key);
}

function hasValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return value === true;
}

function inputUnverifiable() {
  return new ApifyRunImportError('apify_input_unverifiable', 422,
    'Common Thread could not read and verify the input of this run, so it cannot confirm the run did not log in.');
}

/**
 * Return the path of the first key in a run INPUT that carries login material, or null.
 * It matches key NAMES only, never string values. It returns key names only, never values.
 * A key name that could itself hold a secret shows as "?". It skips the user-chosen keys under customLabels.
 * An INPUT deeper than INPUT_MAX_DEPTH throws apify_input_unverifiable (fail closed).
 */
export function findLoginMaterial(actorId: string, input: unknown): string | null {
  const declared = DECLARED_LOGIN_FIELDS[actorId] ?? [];
  const ancestor = (name: string) => (/^[A-Za-z]{1,40}$/.test(name) && !isLoginKey(name, []) ? name : '?');
  const leaf = (name: string) => (/^[A-Za-z_-]{1,40}$/.test(name) ? name : '?');
  const stack: Array<{ value: unknown; path: string; depth: number }> = [{ value: input, path: '', depth: 0 }];
  while (stack.length) {
    const { value, path, depth } = stack.pop()!;
    if (typeof value !== 'object' || value === null) continue;
    if (depth > INPUT_MAX_DEPTH) throw inputUnverifiable();
    if (Array.isArray(value)) {
      value.forEach((item, index) => stack.push({ value: item, path: `${path}[${index}]`, depth: depth + 1 }));
      continue;
    }
    for (const [name, child] of Object.entries(value)) {
      if (isLoginKey(name, declared) && hasValue(child)) return (path ? path + '.' : '') + leaf(name);
      const here = (path ? path + '.' : '') + ancestor(name);
      if (name === 'customLabels') continue; // user-chosen label keys; not login fields
      if (name === 'startUrls' && Array.isArray(child)) {
        for (const [index, item] of child.entries()) {
          for (const field of ['headers', 'payload']) {
            if (isRecord(item) && hasValue(item[field])) return `${here}[${index}].${field}`;
          }
        }
      }
      stack.push({ value: child, path: here, depth: depth + 1 });
    }
  }
  return null;
}

async function readApify(
  path: string, token: string, signal: AbortSignal, byteLimit: number, unverifiable?: ApifyRunImportError,
) {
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
    if (unverifiable && response.status === 404) throw unverifiable;
    if ([401, 403, 404].includes(response.status)) {
      throw new ApifyRunImportError('apify_access_denied', 403, 'Apify did not grant access to this run or dataset.');
    }
    if (!response.ok) {
      throw new ApifyRunImportError('apify_unavailable', 502, 'Apify could not return this run or dataset.');
    }
    const bytes = await readRequestBytes(response, byteLimit);
    if (bytes instanceof Response) {
      if (unverifiable) throw unverifiable;
      throw new ApifyRunImportError('apify_dataset_too_large', 413, 'The Apify response exceeded the byte limit.');
    }
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
      if (unverifiable) throw unverifiable;
      throw error;
    }
    return { data, byteLength: bytes.byteLength };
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

/** Why a dataset row did not become an imported item. */
export type ApifyRowRejection = 'skipped' | 'not_a_post' | 'account_not_in_seeds' | 'outside_window' | 'duplicate';

/** Project each row, then keep the rows that belong to a seed, fall in the window and are not repeats. */
export function acceptApifyRunRows(
  actor: NonNullable<ReturnType<typeof apifyRunActor>>, rows: readonly unknown[],
  scope: { handles: ReadonlySet<string>; start: number; end: number }, collectedAt: number,
) {
  const items: Record<string, unknown>[] = [];
  const rejected: Array<{ index: number; reason: ApifyRowRejection }> = [];
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    if (!isRecord(row) || row.error || row.noResults) return void rejected.push({ index, reason: 'skipped' });
    const post = actor.project(row, scope.handles, collectedAt);
    if (!post) return void rejected.push({ index, reason: 'not_a_post' });
    if (!scope.handles.has(post.account)) return void rejected.push({ index, reason: 'account_not_in_seeds' });
    if (!(post.at >= scope.start && post.at < scope.end)) return void rejected.push({ index, reason: 'outside_window' });
    if (seen.has(post.id)) return void rejected.push({ index, reason: 'duplicate' });
    seen.add(post.id);
    items.push(post.row);
  });
  return { items, rejected };
}

export async function prepareCompletedApifyRun(runId: string, token: string, scope: Scope, maxItems: number) {
  const signal = AbortSignal.timeout(20_000);
  const { data: response } = await readApify(`/v2/actor-runs/${runId}`, token, signal, DEFAULT_MAX_JSON_BODY_BYTES);
  const run = isRecord(response) ? response.data : null;
  if (isRecord(run) && typeof run.actId === 'string' && X_ACTOR_IDS.has(run.actId)) {
    throw new ApifyRunImportError('apify_x_not_supported', 422, X_NOT_SUPPORTED);
  }
  const actor = isRecord(run) ? apifyRunActor(run.actId) : undefined;
  if (!isRecord(run) || run.id !== runId || !actor || actor.platform !== scope.platform
      || !validId(run.actId) || !validId(run.buildId) || !validId(run.defaultDatasetId)) {
    throw new ApifyRunImportError('unsupported_apify_run', 422, 'This run does not match an approved Actor for the selected platform.');
  }
  if (run.status !== 'SUCCEEDED') {
    throw new ApifyRunImportError('apify_run_incomplete', 409, 'Use a run that completed successfully in Apify.');
  }

  // Refuse a logged-in run. Read the run INPUT for every Actor, and fail closed.
  const unverifiable = inputUnverifiable();
  // A resurrected run restarted after it finished; its INPUT may have been replaced since the first run.
  if (isRecord(run.stats) && typeof run.stats.resurrectCount === 'number' && run.stats.resurrectCount > 0) throw unverifiable;
  if (!validId(run.defaultKeyValueStoreId)) throw unverifiable;
  const { data: runInput } = await readApify(
    `/v2/key-value-stores/${run.defaultKeyValueStoreId}/records/INPUT`, token, signal, INPUT_BYTE_LIMIT, unverifiable,
  );
  if (!isRecord(runInput)) throw unverifiable;
  const loginKey = findLoginMaterial(run.actId, runInput);
  if (loginKey !== null) {
    throw new ApifyRunImportError('apify_logged_in_run', 422,
      `This run's input has a login field (${loginKey}). Common Thread imports only logged-out runs. Run the Actor again without login material.`);
  }

  // Apify lets the token holder append to a finished run's dataset and overwrite its INPUT.
  // Refuse storage changed after the run finished: its rows or input may not be the Actor's.
  const finishedAt = typeof run.finishedAt === 'string' ? Date.parse(run.finishedAt) : NaN;
  if (!Number.isFinite(finishedAt)) {
    throw new ApifyRunImportError('apify_provenance_unverifiable', 422, 'Apify did not report when this run finished.');
  }
  const { data: datasetInfo } = await readApify(`/v2/datasets/${run.defaultDatasetId}`, token, signal, 64 * 1024);
  const datasetModifiedAt = assertUnmodifiedSinceFinish(datasetInfo, finishedAt, 'dataset');
  const { data: storeInfo } = await readApify(`/v2/key-value-stores/${run.defaultKeyValueStoreId}`, token, signal, 64 * 1024);
  const storeModifiedAt = assertUnmodifiedSinceFinish(storeInfo, finishedAt, 'input store');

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
  const items = acceptApifyRunRows(actor, scanned, scope, finishedAt).items;
  const provenance = {
    platform: scope.platform,
    actor_id: run.actId, build_id: run.buildId, run_id: runId, dataset_id: run.defaultDatasetId,
    time_bounds: { start: new Date(scope.start).toISOString(), end: new Date(scope.end).toISOString() },
    coverage: 'partial' as const,
    scanned: scanned.length, accepted: items.length, excluded: scanned.length - items.length,
    truncated: rows.length > maxItems || byteBudgetReached,
    ...(byteBudgetReached ? { truncated_reason: 'byte_budget' as const }
      : rows.length > maxItems ? { truncated_reason: 'item_cap' as const } : {}),
    // The run was unmodified after it finished, within a grace window. This does not prove the Actor's output is correct.
    run_finished_at: new Date(finishedAt).toISOString(),
    dataset_modified_at: datasetModifiedAt,
    input_store_modified_at: storeModifiedAt,
  };
  const digest = await sha256(new TextEncoder().encode(JSON.stringify({ items, provenance, scope: scope.identity })));
  return { items, provenance: { ...provenance, preview_sha256: digest }, digest };
}

export type ApifyImportProvenance = Awaited<ReturnType<typeof prepareCompletedApifyRun>>['provenance'];
