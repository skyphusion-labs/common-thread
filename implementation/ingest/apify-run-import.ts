import { sha256 } from '../archive/hash';
import { readTextCell } from '../crypto/feature-cells';
import type { TransactionHandle } from '../db';
import { parseInvestigationMetadata } from '../investigations/metadata';
import { readRequestBytes } from '../workers/request-body';
import { normalizeTwitterHandle, tweetId, tweetText } from './apify-tweet-fields';
import { parseApifyTwitterItems } from './apify-twitter-parser';
import { DEFAULT_MAX_JSON_BODY_BYTES } from './collect-limit';
import { isRecord } from './platform-detect';

const API_ORIGIN = 'https://api.apify.com';
const TWITTER_ACTOR_ID = 'nfp1fpt5gUlBwPcor'; // apidojo~twitter-scraper-lite
const PAGE_SIZE = 100;
export const MAX_APIFY_IMPORT_ITEMS = 500;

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
  return { runId: body.runId, start, end, previewDigest: digest };
}

type Selection = ReturnType<typeof parseApifyRunRequest>;

export async function loadApifyImportScope(
  tx: TransactionHandle, investigationId: string, encKey: CryptoKey | null, selection: Pick<Selection, 'start' | 'end'>
) {
  const seedRows = await tx.prepare(
    "SELECT account_identifier FROM seed_accounts WHERE investigation_id = ? AND platform = 'twitter' AND removed_at IS NULL"
  ).bind(investigationId).all<{ account_identifier: string }>();
  const handles = new Set((seedRows.results ?? []).map((row) => normalizeTwitterHandle(row.account_identifier)));
  handles.delete(null);
  if (!handles.size) {
    throw new ApifyRunImportError('no_twitter_seeds', 400, 'Add an active X seed before importing a run.');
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
    handles, start, end,
    identity: JSON.stringify([[...handles].sort(), start, end]),
  };
}

type Scope = Awaited<ReturnType<typeof loadApifyImportScope>>;

async function readApify(path: string, token: string, signal: AbortSignal, byteLimit: number) {
  try {
    const response = await fetch(new URL(path, API_ORIGIN), {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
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

function sourcePostUrl(value: unknown, account: string, id: string): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com'].includes(url.host)
        || url.username || url.password || url.pathname.toLowerCase() !== `/${account}/status/${id}`) return null;
    return url.origin + url.pathname;
  } catch {
    return null;
  }
}

function projectRows(rows: unknown[], scope: Scope) {
  return parseApifyTwitterItems(rows).flatMap(({ account, collectedAt, tweet }) => {
    const id = tweetId(tweet);
    const at = typeof collectedAt === 'string' ? Date.parse(collectedAt) : NaN;
    if (!id || !/^\d{1,32}$/.test(id) || !scope.handles.has(account) || !(at >= scope.start && at < scope.end)) {
      return [];
    }
    const url = sourcePostUrl(tweet.url ?? tweet.twitterUrl, account, id);
    if (!url) return [];
    const text = tweetText(tweet);
    return [{
      type: 'tweet' as const, id, url, createdAt: new Date(at).toISOString(),
      ...(typeof text === 'string' ? { text } : {}),
      author: { userName: account },
    }];
  });
}

export async function prepareCompletedApifyRun(runId: string, token: string, scope: Scope, maxItems: number) {
  const signal = AbortSignal.timeout(20_000);
  const { data: response } = await readApify(`/v2/actor-runs/${runId}`, token, signal, DEFAULT_MAX_JSON_BODY_BYTES);
  const run = isRecord(response) ? response.data : null;
  if (!isRecord(run) || run.id !== runId || run.actId !== TWITTER_ACTOR_ID
      || !validId(run.buildId) || !validId(run.defaultDatasetId)) {
    throw new ApifyRunImportError('unsupported_apify_run', 422, 'This run does not match the supported X Actor.');
  }
  if (run.status !== 'SUCCEEDED') {
    throw new ApifyRunImportError('apify_run_incomplete', 409, 'Use a run that completed successfully in Apify.');
  }

  // Read one item beyond the cap to distinguish a full page from truncation.
  const rows: unknown[] = [];
  let remainingBytes = DEFAULT_MAX_JSON_BODY_BYTES;
  while (rows.length <= maxItems) {
    const limit = Math.min(PAGE_SIZE, maxItems + 1 - rows.length);
    const query = new URLSearchParams({ format: 'json', offset: String(rows.length), limit: String(limit) });
    const page = await readApify(`/v2/datasets/${run.defaultDatasetId}/items?${query}`, token, signal, remainingBytes);
    remainingBytes -= page.byteLength;
    if (!Array.isArray(page.data) || page.data.length > limit) {
      throw new ApifyRunImportError('invalid_apify_dataset', 502, 'Apify returned an invalid dataset page.');
    }
    rows.push(...page.data);
    if (page.data.length < limit) break;
  }

  const scanned = rows.slice(0, maxItems);
  const items = projectRows(scanned, scope);
  const provenance = {
    actor_id: TWITTER_ACTOR_ID, build_id: run.buildId, run_id: runId, dataset_id: run.defaultDatasetId,
    time_bounds: { start: new Date(scope.start).toISOString(), end: new Date(scope.end).toISOString() },
    coverage: 'partial' as const,
    scanned: scanned.length, accepted: items.length, excluded: scanned.length - items.length,
    truncated: rows.length > maxItems,
  };
  const digest = await sha256(new TextEncoder().encode(JSON.stringify({ items, provenance, scope: scope.identity })));
  return { items, provenance: { ...provenance, preview_sha256: digest }, digest };
}

export type ApifyImportProvenance = Awaited<ReturnType<typeof prepareCompletedApifyRun>>['provenance'];
