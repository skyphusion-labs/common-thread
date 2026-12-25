import { afterEach, expect, it, vi } from 'vitest';
import { findLoginMaterial } from '../../implementation/ingest/apify-run-import';
import worker, { type Env } from '../../implementation/workers/index';
import { createIngestOps } from '../../implementation/ingest/workflow-ops';
import type { IngestWorkflowParams } from '../../implementation/ingest/workflow-steps';
import { fakeCoordinatorNamespace, gatedBucket } from '../helpers/fake-coordinator';
import { investigationManifestPath } from '../../implementation/archive/paths';
import { ManifestStore } from '../../implementation/archive/manifest';
import { openArchiveStore } from '../../implementation/archive/store';
import { addSeedAccount, createInvestigation } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';

const run = {
  id: 'FixtureRun', actId: 'WAJfBnZBYR9mJrk5d', status: 'SUCCEEDED',
  buildId: 'FixtureBuild', defaultDatasetId: 'FixtureDataset',
  finishedAt: '2026-12-05T12:00:00Z', defaultKeyValueStoreId: 'FixtureStore',
};
const token = 'fixture-scoped-apify-token';
const input = { runId: run.id, start: '2026-12-01', end: '2026-12-08' };

const handle = 'example.bsky.social';
const uri = (id: string) => `at://did:plc:fixture/app.bsky.feed.post/${id}`;

function post(id: string, authorHandle = handle, createdAt = '2026-12-03T12:00:00Z') {
  return {
    authorHandle, authorDid: 'did:plc:fixture', uri: uri(id), text: 'Public post', createdAt,
    privateField: 'do not archive',
  };
}

function provide(
  rows: unknown[], metadata: Omit<typeof run, 'defaultKeyValueStoreId'> & { defaultKeyValueStoreId?: string; stats?: unknown } = run, datasetStatus = 200, runInput: unknown = { handles: [handle] },
  modifiedAt = '2026-12-05T12:00:20Z', storeModifiedAt = modifiedAt,
) {
  const fetcher = vi.fn(async (url: URL, options: RequestInit) => {
    expect(url.origin).toBe('https://api.apify.com');
    expect(url.href).not.toContain(token);
    expect(options.headers).toMatchObject({ Authorization: `Bearer ${token}` });
    expect(options.redirect).toBe('manual');
    if (url.pathname === '/v2/actor-runs/FixtureRun') return Response.json({ data: metadata });
    if (url.pathname === '/v2/datasets/FixtureDataset') return Response.json({ data: { modifiedAt } });
    if (url.pathname === '/v2/key-value-stores/FixtureStore') return Response.json({ data: { modifiedAt: storeModifiedAt } });
    if (url.pathname === '/v2/key-value-stores/FixtureStore/records/INPUT') {
      return typeof runInput === 'function' ? runInput() : Response.json(runInput);
    }
    expect(url.pathname).toBe('/v2/datasets/FixtureDataset/items');
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    return Response.json(rows.slice(offset, offset + limit), { status: datasetStatus });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

async function setup(opts: {
  encrypted?: boolean; status?: 'sealed'; bounded?: boolean; platform?: string; account?: string;
} = {}) {
  const db = testDb();
  const id = 'apify-run-' + crypto.randomUUID();
  const { accessToken, encKey } = await createInvestigation(db, {
    id, encrypted: opts.encrypted, status: opts.status,
  });
  await addSeedAccount(db, {
    investigationId: id, platform: opts.platform ?? 'bluesky', account: opts.account ?? (opts.platform ? 'example' : handle),
  });
  if (opts.bounded) {
    const res = await worker.fetch(new Request(`http://local/investigations/${id}/metadata`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        time_bounds: { start: '2026-12-03T00:00:00Z', end: '2026-12-04T00:00:00Z', justification: 'Fixture' },
      }),
    }), env);
    expect(res.status).toBe(200);
  }
  const dispatch = (previewDigest?: string, overrides: Partial<Env> = {}) =>
    worker.fetch(new Request(`http://local/investigations/${id}/ingest/apify-run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json',
        'X-Apify-Api-Token': token,
      },
      body: JSON.stringify({ ...input, platform: opts.platform ?? 'bluesky', previewDigest }),
    }), { ...env, ...overrides });
  const jobs = () => db.prepare('SELECT job_id, raw_file_hashes FROM ingest_jobs WHERE investigation_id = ?')
    .bind(id).all<{ job_id: string; raw_file_hashes: string }>();
  return { id, db, encKey, accessToken, dispatch, jobs };
}

afterEach(() => vi.unstubAllGlobals());

it('previews without writes, archives scoped provenance and runs one encrypted ingest under concurrent confirmation', async () => {
  const { id, encKey, dispatch, jobs } = await setup({ encrypted: true, bounded: true });
  const fetcher = provide([post('1'), post('2', 'outsider.bsky.social'), post('3', handle, '2026-12-05T12:00:00Z')]);
  const preview = await dispatch();
  expect(preview.status).toBe(200);
  expect(preview.headers.get('Cache-Control')).toBe('no-store');
  const result = await preview.json();
  expect(result.provenance).toMatchObject({
    run_id: run.id, actor_id: run.actId, build_id: run.buildId, dataset_id: run.defaultDatasetId,
    scanned: 3, accepted: 1, excluded: 2, coverage: 'partial', truncated: false,
    time_bounds: { start: '2026-12-03T00:00:00.000Z', end: '2026-12-04T00:00:00.000Z' },
  });
  expect((await jobs()).results).toEqual([]);

  const responses = await Promise.all([dispatch(result.previewDigest), dispatch(result.previewDigest)]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  const ingested = await Promise.all(responses.map((response) => response.json()));
  const [job] = (await jobs()).results!;
  expect(ingested.map((item) => item.jobId)).toEqual([job.job_id, job.job_id]);
  expect(ingested.filter((item) => item.replayed)).toHaveLength(1);

  fetcher.mockClear();
  const replay = await dispatch(result.previewDigest);
  expect(await replay.json()).toMatchObject({ jobId: job.job_id, status: 'completed', replayed: true });
  expect(fetcher).not.toHaveBeenCalled();
  expect((await jobs()).results).toHaveLength(1);

  const [hash] = JSON.parse(job.raw_file_hashes);
  const archived = await openArchiveStore(env.ARCHIVE, id, encKey).get(hash, 'json');
  const text = new TextDecoder().decode(archived!.bytes);
  expect(JSON.parse(text)).toMatchObject({
    items: [{ uri: uri('1'), authorHandle: handle }],
    apify_run: result.provenance,
  });
  expect(text).not.toContain('privateField');
  expect(text).not.toContain('outsider');
  expect(text).not.toContain(token);

  const manifest = await new ManifestStore({ bucket: env.ARCHIVE, investigationId: id, encKey }).list();
  const source = manifest.filter((entry) => entry.source === 'apify-completed-run');
  expect(source).toHaveLength(1);
  expect(source[0].collectionMethod.config).toMatchObject(result.provenance);
  expect(manifest.find((entry) => entry.collectionMethod.tool === 'apify-bluesky-timeline')?.collectionMethod.config)
    .toMatchObject({ coverage: 'partial' });
});

it('uses the existing encrypted Workflow handoff and restores provenance from the archive', async () => {
  const { id, db, encKey, accessToken, dispatch } = await setup({ encrypted: true });
  provide([post('1')]);
  const { previewDigest } = await (await dispatch()).json();
  const create = vi.fn(async (_options: { id: string; params: IngestWorkflowParams }) => ({}));
  const overrides = {
    INGEST_WORKFLOW: { create } as unknown as Workflow,
    WORKFLOW_HANDOFF_SECRET: 'synthetic-workflow-key-for-test-fixture',
    MANIFEST_COORDINATOR: fakeCoordinatorNamespace(env.ARCHIVE),
  };
  const response = await dispatch(previewDigest, overrides);
  expect(response.status).toBe(202);
  const { jobId } = await response.json();
  const { params } = create.mock.calls[0][0];
  expect(Object.keys(params).sort()).toEqual(['investigationId', 'jobId', 'sealedKey']);
  expect(params.jobId).toBe(jobId);
  expect(JSON.stringify(params)).not.toContain(accessToken);
  expect(JSON.stringify(params)).not.toContain(token);

  const ops = createIngestOps(db, { ARCHIVE: env.ARCHIVE, ...overrides });
  const clock = await ops.claim(params);
  expect(await ops.plan(params)).toEqual({ platforms: ['bluesky'] });
  const batch = { index: 0, platform: 'bluesky', stepName: 'archive-bluesky' };
  const archived = await ops.archive(params, clock, batch);
  await ops.extract(params, clock, { ...batch, stepName: 'extract-bluesky' }, archived);
  await ops.finish(params, 1);
  const manifest = await new ManifestStore({ bucket: env.ARCHIVE, investigationId: id, encKey }).list();
  expect(manifest.find((entry) => entry.source === 'apify-completed-run')?.collectionMethod.config)
    .toMatchObject({ run_id: run.id, dataset_id: run.defaultDatasetId });
});

it('refuses the archive write when an investigation seals after the preview', async () => {
  const { id, db, dispatch, jobs } = await setup();
  const simpleFetch = provide([post('1')]);
  const { previewDigest } = await (await dispatch()).json();
  vi.stubGlobal('fetch', async (url: URL, options: RequestInit) => {
    const response = await simpleFetch(url, options);
    if (url.pathname.startsWith('/v2/datasets/')) {
      await db.prepare("UPDATE investigations SET status = 'sealed' WHERE id = ?").bind(id).run();
    }
    return response;
  });

  expect((await dispatch(previewDigest)).status).toBe(403);
  expect((await jobs()).results).toEqual([]);
});

it('marks the row cap as partial and reads pages with a bounded lookahead', async () => {
  const { dispatch } = await setup();
  const fetcher = provide(Array.from({ length: 501 }, (_, i) => post(String(i + 1))));
  const response = await dispatch();
  expect(await response.json()).toMatchObject({ provenance: { scanned: 500, accepted: 500, truncated: true } });
  expect(fetcher.mock.calls.filter(([url]) => url.pathname.endsWith('/items')).map(([url]) => url.searchParams.get('limit'))).toEqual(['100', '100', '100', '100', '100', '1']);
});

it('rejects changed dataset contents after preview', async () => {
  const { dispatch, jobs } = await setup();
  provide([post('1')]);
  const { previewDigest } = await (await dispatch()).json();
  provide([post('2')]);
  const response = await dispatch(previewDigest);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'stale_apify_preview' });
  expect((await jobs()).results).toEqual([]);
});

it('refuses a sealed investigation before contacting Apify', async () => {
  const { dispatch } = await setup({ status: 'sealed' });
  const fetcher = provide([post('1')]);
  expect((await dispatch()).status).toBe(403);
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  [{ ...run, actId: 'OtherActor' }, 200, 422, 'unsupported_apify_run', 1],
  [{ ...run, status: 'RUNNING' }, 200, 409, 'apify_run_incomplete', 1],
  [run, 403, 403, 'apify_access_denied', 5],
] as const)('refuses unusable runs or datasets (%s, dataset %s)', async (metadata, datasetStatus, status, code, calls) => {
  const { dispatch, jobs } = await setup();
  const fetcher = provide([post('1')], metadata, datasetStatus);
  const response = await dispatch();
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ code });
  expect(fetcher).toHaveBeenCalledTimes(calls);
  expect((await jobs()).results).toEqual([]);
});

it('refuses a trudax/reddit-scraper-lite run: it cannot read user profiles without a login', async () => {
  const { dispatch, jobs } = await setup({ platform: 'reddit' });
  const fetcher = provide([{
    username: 'example', dataType: 'post', id: 't3_abc', createdAt: date, title: prose,
    communityName: 'r/release', url: 'https://www.reddit.com/r/release/comments/abc/test/',
  }], { ...run, actId: 'oAuCIx3ItNrs2okjQ' }, 200, { startUrls: [{ url: 'https://www.reddit.com/user/example/' }], maxItems: 50 });
  const response = await dispatch();
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: 'unsupported_apify_run' });
  expect(fetcher.mock.calls.some(([url]) => url.pathname.endsWith('/items'))).toBe(false);
  expect((await jobs()).results).toEqual([]);
});

const date = '2026-12-03T12:00:00Z';
const prose = 'This is a public note about the same release. It contains text for our archive fixture.';
const channel = 'UC1234567890123456789012';

it.each([
  {
    platform: 'instagram', actor: 'nH2AHrwxeTRJoN5hX', account: 'example', tool: 'apify-instagram-timeline',
    row: { ownerUsername: 'example', ownerId: '27', caption: prose, id: '21', timestamp: date, url: 'https://www.instagram.com/p/abc/' },
    excluded: { ownerUsername: 'outsider' },
    runInput: { username: ['example'], resultsLimit: 50, onlyPostsNewerThan: '2026-12-01' },
  },
  {
    platform: 'reddit', actor: 'UaMkJSpiRgiJDWVML', account: 'example', tool: 'apify-reddit-listing',
    row: { username: 'example', dataType: 'post', id: 't3_abc', createdAt: date, title: prose, communityName: 'r/release', url: 'https://www.reddit.com/r/release/comments/abc/test/' },
    excluded: { createdAt: undefined, scrapedAt: date },
    runInput: { startUrls: [{ url: 'https://www.reddit.com/user/example/' }], maxItems: 50 },
  },
  {
    platform: 'bluesky', actor: 'WAJfBnZBYR9mJrk5d', account: 'example.bsky.social', tool: 'apify-bluesky-timeline',
    row: { authorHandle: 'example.bsky.social', authorDid: 'did:plc:fixture', uri: 'at://did:plc:fixture/app.bsky.feed.post/123', text: prose, createdAt: date },
    excluded: { isRepost: true },
    runInput: { author: 'example.bsky.social', feedFilter: 'posts_no_replies', resolveAuthors: true, proxyConfiguration: { useApifyProxy: true } },
  },
  {
    platform: 'mastodon', actor: 'mm751dQreQaigh0aR', account: 'example@social.example', tool: 'apify-mastodon-timeline',
    row: { author: { acct: 'example@social.example' }, uri: 'https://social.example/users/example/statuses/10', url: 'https://social.example/@example/10', id: '10', text: prose, createdAt: date },
    excluded: { author: { acct: 'example@other.example' } },
    runInput: { accounts: ['example@social.example'], maxPosts: 50 },
  },
  {
    platform: 'tiktok', actor: '0FXVyOXXEmdGcV88a', account: 'example', tool: 'apify-tiktok-timeline',
    row: { authorMeta: { name: 'example', id: '27' }, id: '100', text: prose, createTimeISO: date, webVideoUrl: 'https://www.tiktok.com/@example/video/100' },
    excluded: { webVideoUrl: 'https://www.tiktok.com/@outsider/video/100' },
    runInput: { profiles: ['example'], scrapeAdditionalAuthorMeta: false, shouldDownloadAvatars: false, proxyCountryCode: 'None' },
  },
  {
    platform: 'youtube', actor: 'h7sDV53CddomktSi5', account: 'example', tool: 'apify-youtube-timeline',
    row: { channelUsername: '@example', channelId: channel, title: prose, text: 'A video description.', id: 'abcdefghijk', date, url: 'https://www.youtube.com/watch?v=abcdefghijk' },
    excluded: { channelUsername: '@outsider' },
    runInput: { startUrls: [{ url: 'https://www.youtube.com/@example' }], maxResults: 20 },
  },
  {
    platform: 'youtube', actor: 'Dmwhbpqwqy1xWKw4t', account: channel, tool: 'apify-youtube-timeline',
    row: { authorChannelId: channel, author: '@display', channelId: 'UCunsupported', comment: prose, id: 'Uabc', videoId: 'abcdefghijk', publishedAt: date },
    excluded: { authorChannelId: 'UCabcdefghijklmnopqrstuv', channelId: channel },
    runInput: { startUrls: [{ url: 'https://www.youtube.com/watch?v=abcdefghijk' }], maxComments: 20 },
  },
  {
    platform: 'facebook', actor: 'KoJrdxJCTtpon81KY', account: '42', tool: 'apify-facebook-timeline',
    row: { user: { id: '42', name: 'Same name' }, facebookId: '42', facebookUrl: 'https://www.facebook.com/example', topLevelUrl: 'https://www.facebook.com/42/posts/9', postId: '9', url: 'https://www.facebook.com/example/posts/pfbid123', time: date, text: prose },
    excluded: { user: { id: '55', name: 'Same name' } },
    runInput: { startUrls: [{ url: 'https://www.facebook.com/example' }], resultsLimit: 20 },
  },
])('imports scoped $platform rows from $actor and emits timeline features', async ({ platform, actor, account, row, excluded, tool, runInput }) => {
  const { id, db, dispatch, jobs } = await setup({ platform, account });
  provide([{ ...row, ...excluded }], { ...run, actId: actor }, 200, runInput);
  const excludedPreview = await dispatch();
  expect(excludedPreview.status).toBe(200);
  expect(await excludedPreview.json()).toMatchObject({ provenance: { accepted: 0, excluded: 1 } });
  const fetcher = provide([
    { ...row, privateField: 'omit me' },
    { ...row, ...excluded },
    row,
  ], { ...run, actId: actor }, 200, runInput);
  const preview = await dispatch();
  expect(preview.status).toBe(200);
  const { previewDigest, provenance } = await preview.json();
  expect(provenance).toMatchObject({ platform, accepted: 1, scanned: 3, excluded: 2, coverage: 'partial' });
  expect((await jobs()).results).toEqual([]);
  expect((await dispatch(previewDigest)).status).toBe(200);
  expect(fetcher).toHaveBeenCalledTimes(10);
  const [job] = (await jobs()).results!;
  const [hash] = JSON.parse(job.raw_file_hashes);
  const archived = await openArchiveStore(env.ARCHIVE, id, null).get(hash, 'json');
  expect(new TextDecoder().decode(archived!.bytes)).not.toContain('omit me');
  const manifest = await new ManifestStore({ bucket: env.ARCHIVE, investigationId: id }).list();
  expect(manifest.find((entry) => entry.collectionMethod.tool === tool)).toMatchObject({
    account, collectionMethod: { platform, config: { coverage: 'partial' } },
  });
  expect(manifest.find((entry) => entry.collectionMethod.tool === 'apify-run-import')?.collectionMethod.config)
    .toMatchObject(provenance);
  const features = await db.prepare('SELECT DISTINCT feature_category FROM account_features WHERE investigation_id = ? AND platform = ? AND account_identifier = ?')
    .bind(id, platform, account).all<{ feature_category: string }>();
  expect(features.results?.map(({ feature_category }) => feature_category)).toEqual(expect.arrayContaining(['stylometric', 'temporal']));
});

it('archives an encrypted Reddit profile through the same Workflow and extracts its metadata', async () => {
  const { id, db, encKey, dispatch } = await setup({ encrypted: true, platform: 'reddit' });
  provide([{
    dataType: 'user_profile', username: 'example', profileUrl: 'https://www.reddit.com/user/example/',
    linkKarma: 42, commentKarma: 51, createdAt: '2018-05-10T00:00:00Z', hasVerifiedEmail: true,
  }], { ...run, actId: 'UaMkJSpiRgiJDWVML' });
  const { previewDigest, provenance } = await (await dispatch()).json();
  expect(provenance.accepted).toBe(1);
  const create = vi.fn(async (_options: { id: string; params: IngestWorkflowParams }) => ({}));
  const overrides = {
    INGEST_WORKFLOW: { create } as unknown as Workflow,
    WORKFLOW_HANDOFF_SECRET: 'synthetic-workflow-key-for-test-fixture',
    MANIFEST_COORDINATOR: fakeCoordinatorNamespace(env.ARCHIVE),
  };
  expect((await dispatch(previewDigest, overrides)).status).toBe(202);
  const { params } = create.mock.calls[0][0];
  const ops = createIngestOps(db, { ARCHIVE: env.ARCHIVE, ...overrides });
  const clock = await ops.claim(params);
  expect(await ops.plan(params)).toEqual({ platforms: ['reddit'] });
  const batch = { index: 0, platform: 'reddit', stepName: 'archive-reddit' };
  const archived = await ops.archive(params, clock, batch);
  expect(archived.seedsRegistered).toBe(0);
  await ops.extract(params, clock, { ...batch, stepName: 'extract-reddit' }, archived);
  await ops.finish(params, 1);
  const manifest = await new ManifestStore({ bucket: env.ARCHIVE, investigationId: id, encKey }).list();
  expect(manifest.find((entry) => entry.collectionMethod.tool === 'apify-reddit-profile')?.account).toBe('example');
  const features = await db.prepare("SELECT feature_name FROM account_features WHERE investigation_id = ? AND feature_category = 'account_metadata'")
    .bind(id).all<{ feature_name: string }>();
  expect(features.results?.map(({ feature_name }) => feature_name)).toContain('link_karma');
});

const X_ACTORS = ['nfp1fpt5gUlBwPcor', 'V38PZzpEgOfeeWvZY'];

it.each(X_ACTORS)('refuses X Actor %s with a clear code before reading anything else', async (actId) => {
  const { dispatch, jobs } = await setup();
  const fetcher = provide([post('1')], { ...run, actId });
  const response = await dispatch();
  expect(response.status).toBe(422);
  const body = await response.json();
  expect(body).toMatchObject({ code: 'apify_x_not_supported' });
  expect(body.error).toContain('X terms of service');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect((await jobs()).results).toEqual([]);
});

it('refuses the X platform and a missing platform before contacting Apify', async () => {
  const { id, accessToken } = await setup();
  const fetcher = provide([post('1')]);
  const send = (platform?: string) => worker.fetch(new Request(`http://local/investigations/${id}/ingest/apify-run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'X-Apify-Api-Token': token },
    body: JSON.stringify({ ...input, platform }),
  }), env);
  const x = await send('twitter');
  expect(x.status).toBe(422);
  expect(await x.json()).toMatchObject({ code: 'apify_x_not_supported' });
  const missing = await send();
  expect(missing.status).toBe(400);
  expect(await missing.json()).toMatchObject({ code: 'unsupported_apify_platform' });
  expect(fetcher).not.toHaveBeenCalled();
});

it('rejects a known Actor for the wrong platform before reading the dataset', async () => {
  const { dispatch } = await setup({ platform: 'reddit' });
  const fetcher = provide([post('1')]);
  const response = await dispatch();
  expect(response.status).toBe(422);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('retries a failed import with a fresh job and still dedupes live ones', async () => {
  const { db, id, dispatch, jobs } = await setup();
  provide([post('1')]);
  const { previewDigest } = await (await dispatch()).json();
  const first = await (await dispatch(previewDigest)).json();
  await db.prepare("UPDATE ingest_jobs SET status = 'failed' WHERE investigation_id = ?").bind(id).run();

  const preview = await (await dispatch()).json();
  expect(preview.replayed).toBeUndefined();
  expect(preview.previewDigest).toBe(previewDigest);
  const retry = await (await dispatch(previewDigest)).json();
  expect(retry.jobId).not.toBe(first.jobId);
  expect(retry.replayed).toBe(false);
  expect((await jobs()).results).toHaveLength(2);

  const again = await (await dispatch(previewDigest)).json();
  expect(again).toMatchObject({ jobId: retry.jobId, replayed: true });
  expect((await jobs()).results).toHaveLength(2);
});

it('stops at the byte budget and records partial coverage with a reason', async () => {
  const { dispatch } = await setup();
  const big = (id: string) => ({ ...post(id), text: 'x'.repeat(3 * 1024 * 1024) });
  provide([big('1'), big('2'), big('3'), big('4')]);
  const response = await dispatch();
  expect(response.status).toBe(200);
  const { provenance } = await response.json();
  expect(provenance).toMatchObject({ truncated: true, truncated_reason: 'byte_budget', coverage: 'partial' });
  expect(provenance.scanned).toBeGreaterThan(0);
  expect(provenance.scanned).toBeLessThan(4);
});

it('records the item cap as the truncation reason', async () => {
  const { dispatch } = await setup();
  provide(Array.from({ length: 501 }, (_, i) => post(String(i + 1))));
  expect((await (await dispatch()).json()).provenance).toMatchObject({ truncated: true, truncated_reason: 'item_cap' });
});

it('records the unmodified-storage check and refuses a dataset changed after the run finished', async () => {
  const { dispatch, jobs } = await setup();
  provide([post('1')]);
  expect((await (await dispatch()).json()).provenance).toMatchObject({
    run_finished_at: '2026-12-05T12:00:00.000Z', dataset_modified_at: '2026-12-05T12:00:20.000Z',
  });
  provide([post('1')], run, 200, undefined, '2026-12-06T09:00:00Z');
  const response = await dispatch();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'apify_storage_modified' });
  expect((await jobs()).results).toEqual([]);
});

const secret = 'planted-secret-value-9f3a';
const stores = (error: unknown) => JSON.stringify(error);

it.each([
  ['top-level sessionToken', run.actId, { startUrls: [], sessionToken: secret }], // gitleaks:allow synthetic planted value for the no-echo test
  ['nested cookie header', run.actId, { handles: [handle], options: { headers: { Cookie: secret } } }],
  ['cookies array inside startUrls', run.actId, { startUrls: [{ url: 'https://example.com', cookies: [{ name: 'a', value: secret }] }] }],
  ['login flag', run.actId, { login: true }],
  ['password', run.actId, { handles: [handle], credentials: { user: 'u', password: secret } }],
] as const)('refuses a logged-in run: %s, without echoing the value', async (_label, actId, runInput) => {
  const { dispatch, jobs } = await setup({ platform: actId === run.actId ? undefined : 'reddit' });
  const fetcher = provide([post('1')], { ...run, actId }, 200, runInput);
  const response = await dispatch();
  expect(response.status).toBe(422);
  const text = await response.text();
  expect(JSON.parse(text)).toMatchObject({ code: 'apify_logged_in_run' });
  expect(text).not.toContain(secret);
  expect(fetcher.mock.calls.some(([url]) => url.pathname.endsWith('/items'))).toBe(false);
  expect((await jobs()).results).toEqual([]);
});

it('does not refuse an empty sessionToken or a false login flag', async () => {
  const { dispatch } = await setup({ platform: 'reddit' });
  provide([{
    username: 'example', dataType: 'post', id: 't3_abc', createdAt: date, title: prose,
    communityName: 'r/release', url: 'https://www.reddit.com/r/release/comments/abc/test/',
  }], { ...run, actId: 'UaMkJSpiRgiJDWVML' }, 200, { sessionToken: '', login: false, cookies: [], proxyConfiguration: { useApifyProxy: true } });
  const response = await dispatch();
  expect(response.status).toBe(200);
  expect((await response.json()).provenance).toMatchObject({ accepted: 1, input_store_modified_at: '2026-12-05T12:00:20.000Z' });
});

it.each([
  ['missing INPUT', () => new Response('{}', { status: 404 }), run],
  ['array INPUT', () => Response.json([1]), run],
  ['string INPUT', () => Response.json('x'), run],
  ['null INPUT', () => Response.json(null), run],
  ['unparseable INPUT', () => new Response('not json{', { status: 200 }), run],
  ['oversize INPUT', () => Response.json({ pad: 'x'.repeat(70 * 1024) }), run],
  ['no key-value store id', () => Response.json({}), { ...run, defaultKeyValueStoreId: undefined }],
] as const)('refuses a run whose input cannot be verified: %s', async (_label, runInput, metadata) => {
  const { dispatch, jobs } = await setup();
  const fetcher = provide([post('1')], metadata, 200, runInput);
  const response = await dispatch();
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: 'apify_input_unverifiable' });
  expect(fetcher.mock.calls.some(([url]) => url.pathname.endsWith('/items'))).toBe(false);
  expect((await jobs()).results).toEqual([]);
});

it('keeps an Apify 5xx on the input read as a 502', async () => {
  const { dispatch } = await setup();
  provide([post('1')], run, 200, () => new Response('{}', { status: 503 }));
  const response = await dispatch();
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({ code: 'apify_unavailable' });
});

it('refuses any Actor whose input store changed after the run finished', async () => {
  const { dispatch, jobs } = await setup();
  provide([post('1')], run, 200, undefined, '2026-12-05T12:00:20Z', '2026-12-06T09:00:00Z');
  const response = await dispatch();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'apify_storage_modified' });
  expect((await jobs()).results).toEqual([]);
});

it('detects login material by rule and stays silent on every pinned Actor input key', () => {
  for (const key of ['cookie', 'Cookies', 'session', 'sessionToken', 'SessionId', 'login', 'password', 'passwd', 'auth',
    'authorization', 'Bearer', 'token', 'accessToken', 'credentials', 'apiKey', 'api_key', 'csrf', 'csrfToken', 'sid', 'x-auth-token']) {
    expect(findLoginMaterial('OtherActor', { deep: [{ nest: { [key]: 'v' } }] }), key).not.toBeNull();
  }
  expect(findLoginMaterial('OtherActor', { sessionToken: 'v' })).toBe('sessionToken');
  expect(findLoginMaterial('OtherActor', { cookies: {} })).toBeNull();
  expect(findLoginMaterial('OtherActor', { sid: '' })).toBeNull();
  expect(findLoginMaterial('OtherActor', { login: false })).toBeNull();
  const harmless = {
    wantsHelp: true, isOwner: true, isVendor: true, hasPain: true, featureRequest: 'x', willingToPay: true,
    author: 'a', feedFilter: 'f', resolveAuthors: true, accounts: ['a@b.c'],
    scrapeAdditionalAuthorMeta: true, shouldDownloadAvatars: true, proxyCountryCode: 'US',
    proxyConfiguration: { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'US' },
    startUrls: [{ url: 'https://example.com', method: 'GET' }], maxItems: 5, maxTokens: 5,
  };
  expect(findLoginMaterial('OtherActor', harmless)).toBeNull();
});

it('refuses a resurrected run, whose INPUT may have been replaced after the first finish', async () => {
  const { dispatch, jobs } = await setup();
  const fetcher = provide([post('1')], { ...run, stats: { resurrectCount: 1 } });
  const response = await dispatch();
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: 'apify_input_unverifiable' });
  expect(fetcher.mock.calls.some(([url]) => url.pathname.endsWith('/items'))).toBe(false);
  expect((await jobs()).results).toEqual([]);
  provide([post('1')], { ...run, stats: { resurrectCount: 0 } });
  expect((await dispatch()).status).toBe(200);
});

it('matches compound and suffix login key names and keeps the pinned keys clean', () => {
  for (const key of ['reddit_session', 'userSession', 'refreshToken', 'userToken', 'msToken', 'secret', 'clientSecret',
    'jwt', 'pwd', 'authHeader', 'X-Session']) {
    expect(findLoginMaterial('OtherActor', { [key]: 'v' }), key).toBe(key === 'X-Session' ? 'X-Session' : key);
  }
  for (const key of ['sessions', 'tokenizer', 'maxTokens', 'secretary', 'pwdx', 'author', 'authorHandle', 'jwtx']) {
    expect(findLoginMaterial('OtherActor', { [key]: 'v' }), key).toBeNull();
  }
});

it('refuses headers or payload on a startUrls item and nothing else on startUrls', () => {
  const url = 'https://example.com';
  expect(findLoginMaterial('OtherActor', { startUrls: [{ url }, { url, headers: { 'X-A': 'b' } }] })).toBe('startUrls[1].headers');
  expect(findLoginMaterial('OtherActor', { startUrls: [{ url, payload: 'a=b' }] })).toBe('startUrls[0].payload');
  expect(findLoginMaterial('OtherActor', { startUrls: [{ url, headers: {}, payload: '', method: 'GET', userData: { label: 'x' } }] })).toBeNull();
  expect(findLoginMaterial('OtherActor', { startUrls: [{ url, userData: { cookie: 'v' } }] })).toBe('startUrls[0].userData.cookie');
});

it('counts a number or any non-empty value under a login key, but not zero or false', () => {
  expect(findLoginMaterial('OtherActor', { sessionToken: 12345 })).toBe('sessionToken');
  expect(findLoginMaterial('OtherActor', { sid: -1 })).toBe('sid');
  expect(findLoginMaterial('OtherActor', { sessionToken: 0 })).toBeNull();
  expect(findLoginMaterial('OtherActor', { sessionToken: false })).toBeNull();
  expect(findLoginMaterial('OtherActor', { sessionToken: null })).toBeNull();
});

it('treats a too-deep INPUT as unverifiable, not as a login', async () => {
  let deep: unknown = { x: 1 };
  for (let i = 0; i < 40; i += 1) deep = { n: deep };
  expect(() => findLoginMaterial('OtherActor', deep)).toThrowError(expect.objectContaining({ code: 'apify_input_unverifiable' }));
  const { dispatch } = await setup();
  provide([post('1')], run, 200, deep);
  const response = await dispatch();
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: 'apify_input_unverifiable' });
});

it('never echoes a secret-shaped ancestor key, and skips user-chosen customLabels keys', () => {
  const found = findLoginMaterial('OtherActor', { 'sk_live_4242abcd': { inner: { password: 'v' } } });
  expect(found).toBe('?.inner.password');
  expect(findLoginMaterial('OtherActor', { options: { 'userToken9': { password: 'v' } } })).toBe('options.?.password');
  const labels = { customLabels: [{ name: 'mentions_password_reset', keywords: ['password reset'] }], customLabels2: 1 };
  expect(findLoginMaterial('UaMkJSpiRgiJDWVML', labels)).toBeNull();
  expect(findLoginMaterial('UaMkJSpiRgiJDWVML', { customLabels: { password_reset: 'x', token_expired: 'y' } })).toBeNull();
});

// The inline ingest bound is 10 s and no setting changes it.
it('answers 503 busy_retry when the manifest append passes its time limit', async () => {
  const { id, db, dispatch } = await setup();
  provide([post('1')]);
  const { previewDigest } = await (await dispatch()).json();
  const gate = gatedBucket(env.ARCHIVE, { holdPutOf: investigationManifestPath(id) });

  const lines = () => new ManifestStore({ bucket: env.ARCHIVE, investigationId: id }).list();

  const response = await dispatch(previewDigest, { MANIFEST_COORDINATOR: fakeCoordinatorNamespace(gate.bucket) });
  expect(response.status).toBe(503);
  const body = await response.json<{ error: string; code: string }>();
  expect(body.code).toBe('busy_retry');
  expect(body.error).not.toMatch(/nothing changed/i);
  expect(await db.prepare('SELECT status FROM ingest_jobs WHERE investigation_id = ?').bind(id).first())
    .toMatchObject({ status: 'failed' });
  expect(await lines()).toEqual([]);

  gate.release();
  await expect.poll(async () => (await lines()).length).toBe(1);
}, 40_000);
