import { expect, it, vi } from 'vitest';
import { inspectApifyRun } from '../../scripts/apify-run-inspection';

const token = 'synthetic-test-token';
const actor = { data: { id: 'TestActor' } };
const run = { data: { status: 'SUCCEEDED', actId: 'TestActor', defaultDatasetId: 'TestDataset' } };
const tweet = {
  type: 'tweet',
  id: '101',
  text: 'Synthetic data',
  url: 'https://x.com/fixture/status/101',
  author: { userName: 'fixture' },
  createdAt: '2026-01-01T00:00:00.000Z',
};

it('checks a bounded sample for the supported Actor and sends the token only in headers', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(actor))
    .mockResolvedValueOnce(Response.json(run))
    .mockResolvedValueOnce(Response.json(Array.from({ length: 101 }, (_, i) => ({
      ...tweet, id: String(i + 1), url: `https://x.com/fixture/status/${i + 1}`,
    }))));
  await expect(inspectApifyRun('TestRun', token, fetcher)).resolves.toEqual({
    sampledRows: 100, parsedTweets: 100, sampleTruncated: true,
  });
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
    'https://api.apify.com/v2/actors/apidojo~twitter-scraper-lite',
    'https://api.apify.com/v2/actor-runs/TestRun',
    'https://api.apify.com/v2/datasets/TestDataset/items?format=json&limit=101',
  ]);
  for (const [, options] of fetcher.mock.calls) {
    expect(options).toMatchObject({ headers: { Authorization: `Bearer ${token}` }, redirect: 'error' });
  }
});

it.each([
  { changes: { actId: 'AnotherActor' }, error: 'different Actor' },
  { changes: { status: 'RUNNING' }, error: 'did not complete' },
  { changes: { defaultDatasetId: 'https://other.example' }, error: 'Invalid dataset ID' },
])('rejects invalid run metadata before reading a dataset ($error)', async ({ changes, error }) => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(actor))
    .mockResolvedValueOnce(Response.json({ data: { ...run.data, ...changes } }));
  await expect(inspectApifyRun('TestRun', token, fetcher)).rejects.toThrow(error);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('rejects an oversized declared response', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{}', {
    headers: { 'Content-Length': String(8 * 1024 * 1024 + 1) },
  }));
  await expect(inspectApifyRun('TestRun', token, fetcher)).rejects.toThrow('byte limit');
  expect(fetcher).toHaveBeenCalledOnce();
});
