import { afterEach, expect, it, vi } from 'vitest';
import worker, { type Env } from '../../implementation/workers/index';
import { createIngestOps } from '../../implementation/ingest/workflow-ops';
import type { IngestWorkflowParams } from '../../implementation/ingest/workflow-steps';
import { fakeCoordinatorNamespace } from '../helpers/fake-coordinator';
import { ManifestStore } from '../../implementation/archive/manifest';
import { openArchiveStore } from '../../implementation/archive/store';
import { addSeedAccount, createInvestigation } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';

const run = {
  id: 'FixtureRun', actId: 'nfp1fpt5gUlBwPcor', status: 'SUCCEEDED',
  buildId: 'FixtureBuild', defaultDatasetId: 'FixtureDataset',
};
const token = 'fixture-scoped-apify-token';
const input = { runId: run.id, start: '2026-12-01', end: '2026-12-08' };

function post(id: string, userName = 'example', createdAt = '2026-12-03T12:00:00Z') {
  return {
    type: 'tweet', id, url: `https://x.com/${userName}/status/${id}`,
    author: { userName, privateField: 'do not archive' },
    createdAt, text: 'Public post',
  };
}

function provide(rows: unknown[], metadata: typeof run = run, datasetStatus = 200) {
  const fetcher = vi.fn(async (url: URL, options: RequestInit) => {
    expect(url.origin).toBe('https://api.apify.com');
    expect(url.href).not.toContain(token);
    expect(options.headers).toMatchObject({ Authorization: `Bearer ${token}` });
    expect(options.redirect).toBe('error');
    if (url.pathname === '/v2/actor-runs/FixtureRun') return Response.json({ data: metadata });
    expect(url.pathname).toBe('/v2/datasets/FixtureDataset/items');
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    return Response.json(rows.slice(offset, offset + limit), { status: datasetStatus });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

async function setup(opts: { encrypted?: boolean; status?: 'sealed'; bounded?: boolean } = {}) {
  const db = testDb();
  const id = 'apify-run-' + crypto.randomUUID();
  const { accessToken, encKey } = await createInvestigation(db, {
    id, encrypted: opts.encrypted, status: opts.status,
  });
  await addSeedAccount(db, { investigationId: id, platform: 'twitter', account: 'example' });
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
      body: JSON.stringify({ ...input, previewDigest }),
    }), { ...env, ...overrides });
  const jobs = () => db.prepare('SELECT job_id, raw_file_hashes FROM ingest_jobs WHERE investigation_id = ?')
    .bind(id).all<{ job_id: string; raw_file_hashes: string }>();
  return { id, db, encKey, accessToken, dispatch, jobs };
}

afterEach(() => vi.unstubAllGlobals());

it('previews without writes, archives scoped provenance and runs one encrypted ingest under concurrent confirmation', async () => {
  const { id, encKey, dispatch, jobs } = await setup({ encrypted: true, bounded: true });
  const fetcher = provide([post('1'), post('2', 'outsider'), post('3', 'example', '2026-12-05T12:00:00Z')]);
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
    items: [{ id: '1', author: { userName: 'example' } }],
    apify_run: result.provenance,
  });
  expect(text).not.toContain('privateField');
  expect(text).not.toContain('outsider');
  expect(text).not.toContain(token);

  const manifest = await new ManifestStore({ bucket: env.ARCHIVE, investigationId: id, encKey }).list();
  const source = manifest.filter((entry) => entry.source === 'apify-completed-run');
  expect(source).toHaveLength(1);
  expect(source[0].collectionMethod.config).toMatchObject(result.provenance);
  expect(manifest.find((entry) => entry.source.endsWith('/timeline'))?.collectionMethod.config)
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
  expect(await ops.plan(params)).toEqual({ platforms: ['twitter'] });
  const batch = { index: 0, platform: 'twitter', stepName: 'archive-twitter' };
  const archived = await ops.archive(params, clock, batch);
  await ops.extract(params, clock, { ...batch, stepName: 'extract-twitter' }, archived);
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
  expect(fetcher.mock.calls.map(([url]) => url.searchParams.get('limit'))).toEqual([null, '100', '100', '100', '100', '100', '1']);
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
  [run, 403, 403, 'apify_access_denied', 2],
] as const)('refuses unusable runs or datasets (%s, dataset %s)', async (metadata, datasetStatus, status, code, calls) => {
  const { dispatch, jobs } = await setup();
  const fetcher = provide([post('1')], metadata, datasetStatus);
  const response = await dispatch();
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ code });
  expect(fetcher).toHaveBeenCalledTimes(calls);
  expect((await jobs()).results).toEqual([]);
});
