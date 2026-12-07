import { env, exports } from 'cloudflare:workers';
import { introspectWorkflowInstance } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { sha256 } from '../../implementation/archive/hash';

const fixture = JSON.stringify({ items: [
  { type: 'tweet', id: '101', url: 'https://x.com/example/status/101',
    author: { userName: 'example' }, text: 'Synthetic first post' },
  { type: 'tweet', id: '102', url: 'https://x.com/example/status/102',
    author: { userName: 'example' }, text: 'Synthetic second post' },
  { type: 'profile', id: '103', userName: 'ignored' },
] });

function enqueue(body: unknown) {
  return exports.default.fetch(new Request('https://example.test/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
}

it('retries after an archive side effect and reuses the same job checkpoint', async () => {
  const jobId = 'fixture-retry';
  const archiveKey = 'fixtures/archive';
  await env.FIXTURES.put(archiveKey, fixture, { onlyIf: { etagDoesNotMatch: '*' } });
  await using instance = await introspectWorkflowInstance(env.PROOF, jobId);

  expect((await enqueue({ jobId, archiveKey })).status).toBe(202);
  const expected = {
    archiveSha256: await sha256(new TextEncoder().encode(fixture)),
    itemCount: 2,
    accountCount: 1,
  };
  expect(await instance.waitForStepResult({ name: 'parse fixture' })).toEqual(expected);
  expect(await instance.waitForStepResult({ name: 'record completed batch' })).toEqual({
    completedBatches: 1, ...expected,
  });
  await instance.waitForStatus('complete');

  const marker = await env.FIXTURES.get(`checkpoints/${jobId}`);
  expect(await marker?.text()).toBe(JSON.stringify(expected));
  expect((await env.FIXTURES.list({ prefix: 'checkpoints/' })).objects).toHaveLength(1);
  expect((await enqueue({ jobId, archiveKey })).status).toBe(409);
  expect((await env.FIXTURES.head(`checkpoints/${jobId}`))?.etag).toBe(marker?.etag);
});

it('rejects additional input fields before a Workflow can store them', async () => {
  const jobId = 'fixture-reject';
  const result = await enqueue({
    jobId, archiveKey: 'fixtures/archive', modelKey: 'synthetic-credential',
  });
  expect(result.status).toBe(400);
  expect(await env.FIXTURES.head(`checkpoints/${jobId}`)).toBeNull();

  const archiveKey = 'fixtures/allowed';
  await env.FIXTURES.put(archiveKey, fixture);
  await using instance = await introspectWorkflowInstance(env.PROOF, jobId);
  expect((await enqueue({ jobId, archiveKey })).status).toBe(202);
  await instance.waitForStatus('complete');
});

it('rejects a checkpoint for different bytes even when the counts match', async () => {
  const jobId = 'fixture-mismatch';
  const archiveKey = 'fixtures/changed';
  await env.FIXTURES.put(archiveKey, fixture);
  const earlier = fixture.replace('first post', 'other post');
  const marker = `checkpoints/${jobId}`;
  const previous = JSON.stringify({
    archiveSha256: await sha256(new TextEncoder().encode(earlier)),
    itemCount: 2,
    accountCount: 1,
  });
  await env.FIXTURES.put(marker, previous);
  await using instance = await introspectWorkflowInstance(env.PROOF, jobId);

  expect((await enqueue({ jobId, archiveKey })).status).toBe(202);
  await instance.waitForStatus('errored');
  expect(await instance.getError()).toMatchObject({
    message: 'Synthetic checkpoint does not match the archive fixture.',
  });
  const saved = await env.FIXTURES.get(marker);
  expect(await saved?.text()).toBe(previous);
});
