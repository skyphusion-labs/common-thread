import { env, exports } from 'cloudflare:workers';
import { introspectWorkflowInstance } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { GENERIC_STEP_ERROR } from '../../../implementation/attribution/workflow-steps';

const FEATURE_VALUE = 'secret-feature-value-0042';
const KEY_MATERIAL = 'wf-key-handoff:v1:secret-key-material';

function start(params: Record<string, unknown>) {
  return exports.default.fetch(new Request('https://example.test/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
  }));
}
async function state() {
  return (await exports.default.fetch(new Request('https://example.test/state'))).json<{
    calls: string[]; failMessages: string[]; logged: string[];
  }>();
}

it('a real instance: step outputs are counts and the hash only, in order, and it completes', async () => {
  const jobId = 'open-1';
  await using instance = await introspectWorkflowInstance(env.ATTR, jobId);
  expect((await start({ jobId, investigationId: 'inv-1' })).status).toBe(202);
  const plan = await instance.waitForStepResult({ name: 'plan' });
  expect(plan).toEqual({ manifestHash: 'h'.repeat(64), pairCount: 5 });
  const b0 = await instance.waitForStepResult({ name: 'pairs 0' });
  const b1 = await instance.waitForStepResult({ name: 'pairs 1' });
  const fin = await instance.waitForStepResult({ name: 'finish' });
  expect(b0).toEqual({ written: 4, skipped: 0 });
  expect(b1).toEqual({ written: 1, skipped: 0 });
  expect(fin).toEqual({ pairCount: 5 });
  await instance.waitForStatus('complete');
  const dump = JSON.stringify([plan, b0, b1, fin]);
  expect(dump).not.toContain(FEATURE_VALUE);
  expect(dump).not.toContain('wf-key-handoff');
  expect((await state()).calls.filter((c) => c.startsWith('open-1:fail'))).toHaveLength(0);
});

it('with the default config the platform redacts every step output', async () => {
  const jobId = 'ok-2';
  await using instance = await introspectWorkflowInstance(env.ATTR, jobId);
  await start({ jobId, investigationId: 'inv-1' });
  expect(await instance.waitForStepResult({ name: 'plan' })).toBe('[REDACTED]');
  expect(await instance.waitForStepResult({ name: 'pairs 0' })).toBe('[REDACTED]');
  await instance.waitForStatus('complete');
});

it('params with a field outside the allowed list are refused before any step runs', async () => {
  const jobId = 'extra-1';
  await using instance = await introspectWorkflowInstance(env.ATTR, jobId);
  expect((await start({ jobId, investigationId: 'inv-1', accessToken: KEY_MATERIAL })).status).toBe(202);
  await instance.waitForStatus('errored');
  const error = await instance.getError();
  expect(error).toMatchObject({ message: 'Invalid attribution workflow params.' });
  expect(JSON.stringify(error)).not.toContain(KEY_MATERIAL);
  expect((await state()).calls.filter((c) => c.startsWith('extra-1'))).toEqual([]);
});

it('a refusal stops at once: one attempt, constant message, the failure is recorded', async () => {
  const jobId = 'refuse-1';
  await using instance = await introspectWorkflowInstance(env.ATTR, jobId);
  await start({ jobId, investigationId: 'inv-1' });
  await instance.waitForStatus('errored');
  // The platform words the instance error itself; our constant message is what the step threw.
  expect(JSON.stringify(await instance.getError())).toContain('NonRetryableError');
  const s = await state();
  expect(s.calls.filter((c) => c === 'refuse-1:batch0')).toHaveLength(1); // not retried
  expect(s.calls).not.toContain('refuse-1:batch1');
  expect(s.calls).not.toContain('refuse-1:finish');
  expect(s.failMessages).toContain('Investigation is read-only. Attribution stopped.');
});

it('an ordinary error is retried, then surfaces as the constant message with no value, SQL or key', async () => {
  const jobId = 'boom-1';
  await using instance = await introspectWorkflowInstance(env.ATTR, jobId);
  await start({ jobId, investigationId: 'inv-1' });
  await instance.waitForStatus('errored');
  const error = await instance.getError();
  expect(error).toMatchObject({ message: GENERIC_STEP_ERROR });
  const dump = JSON.stringify(error);
  for (const secret of [FEATURE_VALUE, KEY_MATERIAL, 'INSERT', 'ER_PARSE']) expect(dump).not.toContain(secret);
  const s = await state();
  expect(s.calls.filter((c) => c === 'boom-1:batch0').length).toBeGreaterThan(1); // the platform retried
  expect(s.failMessages).toContain(GENERIC_STEP_ERROR);
  expect(JSON.stringify(s.logged)).not.toContain(FEATURE_VALUE);
});
