import { parseApifyTwitterItems } from '../implementation/ingest/apify-twitter-parser';
import { isRecord } from '../implementation/ingest/platform-detect';
import { readRequestBytes } from '../implementation/workers/request-body';

const APIFY_ORIGIN = 'https://api.apify.com';
const TWITTER_ACTOR = 'apidojo~twitter-scraper-lite';
const SAMPLE_LIMIT = 100;
const APIFY_ID = /^[A-Za-z0-9]{1,128}$/;

export class InspectionError extends Error {}

function readId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !APIFY_ID.test(value)) {
    throw new InspectionError(`Invalid ${field}.`);
  }
  return value;
}

async function readApifyJson(
  path: string,
  token: string,
  fetcher: typeof fetch
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(new URL(path, APIFY_ORIGIN), {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new InspectionError('Could not read from the Apify API.');
  }
  if (!response.ok) throw new InspectionError(`Apify API returned HTTP ${response.status}.`);

  // Reuse the ingest byte limit for the upstream response stream.
  const body = await readRequestBytes(response);
  if (body instanceof Response) throw new InspectionError('Apify response exceeded the byte limit.');
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new InspectionError('Apify returned invalid JSON.');
  }
}

function metadata(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.data)) throw new InspectionError('Apify metadata is missing.');
  return value.data;
}

/** Check one completed run without writing posts, credentials, or evidence. */
export async function inspectApifyRun(run: string, token: string, fetcher: typeof fetch = fetch) {
  const runId = readId(run, 'run ID');
  if (!token.trim()) throw new InspectionError('Set APIFY_TOKEN before inspecting a completed run.');

  const actor = metadata(await readApifyJson(`/v2/actors/${TWITTER_ACTOR}`, token, fetcher));
  const runInfo = metadata(await readApifyJson(`/v2/actor-runs/${runId}`, token, fetcher));
  if (runInfo.actId !== readId(actor.id, 'Actor ID')) {
    throw new InspectionError('Run belongs to a different Actor.');
  }
  if (runInfo.status !== 'SUCCEEDED') throw new InspectionError('Run did not complete successfully.');
  const datasetId = readId(runInfo.defaultDatasetId, 'dataset ID');

  const query = new URLSearchParams({ format: 'json', limit: String(SAMPLE_LIMIT + 1) });
  const rows = await readApifyJson(`/v2/datasets/${datasetId}/items?${query}`, token, fetcher);
  if (!Array.isArray(rows)) throw new InspectionError('Apify dataset is not a JSON array.');
  const sample = rows.slice(0, SAMPLE_LIMIT);
  return {
    sampledRows: sample.length,
    parsedTweets: parseApifyTwitterItems(sample).length,
    sampleTruncated: rows.length > SAMPLE_LIMIT,
  };
}
