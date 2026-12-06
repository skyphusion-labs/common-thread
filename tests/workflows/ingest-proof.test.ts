import { env, exports } from 'cloudflare:workers';
import { introspectWorkflowInstance } from 'cloudflare:test';
import { expect, it } from 'vitest';

function enqueue(body: unknown) {
  return exports.default.fetch(new Request('https://example.test/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
}

it('retries after an archive side effect and reuses the same job checkpoint', async () => {
  const jobId = 'fixture-retry';
  const archiveKey = 'fixtures/archive';
  await env.FIXTURES.put(archiveKey, 'synthetic', { onlyIf: { etagDoesNotMatch: '*' } });
  await using instance = await introspectWorkflowInstance(env.PROOF, jobId);

  expect((await enqueue({ jobId, archiveKey })).status).toBe(202);
  expect(await instance.waitForStepResult({ name: 'read fixture' })).toBe(9);
  expect(await instance.waitForStepResult({ name: 'record completed batch' })).toEqual({
    completedBatches: 1, byteCount: 9,
  });
  await instance.waitForStatus('complete');

  const marker = await env.FIXTURES.get(`checkpoints/${jobId}`);
  expect(await marker?.text()).toBe('9');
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
  await env.FIXTURES.put(archiveKey, 'synthetic');
  await using instance = await introspectWorkflowInstance(env.PROOF, jobId);
  expect((await enqueue({ jobId, archiveKey })).status).toBe(202);
  await instance.waitForStatus('complete');
});
