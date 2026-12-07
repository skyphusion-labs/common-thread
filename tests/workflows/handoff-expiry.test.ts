import { expect, it } from 'vitest';
import { decryptCell, encryptCell } from '../../implementation/crypto/investigation-key';
import { lockActiveInvestigation } from '../../implementation/investigations/write-guard';
import { createInvestigation } from '../helpers/db';
import { testDb } from '../helpers/test-env';

type Scope = { investigationId: string; jobId: string; executor: string };

function handoffContext(scope: Scope): string {
  return JSON.stringify(['workflow-handoff:v1', scope.investigationId, scope.jobId, scope.executor]);
}

it('refuses to open a retained envelope after job completion or expiry', async () => {
  const db = testDb();
  const investigationId = `handoff-expiry-${crypto.randomUUID()}`;
  const scope = { investigationId, jobId: crypto.randomUUID(), executor: 'synthetic-ingest' };
  const other = { ...scope, jobId: crypto.randomUUID() };
  await createInvestigation(db, { id: investigationId });

  const deadline = 2000;
  let now = 1000;
  // Synthetic stand-in for a key authority. Workflow state holds only ciphertext.
  const wrappingKeys = new Map<string, { key: CryptoKey; expiresAt: number }>();
  for (const { jobId } of [scope, other]) {
    await db.prepare(
      `INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at)
       VALUES (?, ?, 'twitter', 'running', ?)`
    ).bind(jobId, investigationId, new Date(now).toISOString()).run();
    wrappingKeys.set(jobId, {
      key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
      expiresAt: deadline,
    });
  }

  const syntheticMaterial = crypto.randomUUID();
  const envelope = await encryptCell(wrappingKeys.get(scope.jobId)!.key, syntheticMaterial, handoffContext(scope));
  const otherEnvelope = await encryptCell(wrappingKeys.get(other.jobId)!.key, syntheticMaterial, handoffContext(other));

  const unwrap = (request: Scope, retainedEnvelope: string) => db.withTransaction(async tx => {
    await lockActiveInvestigation(tx, request.investigationId);
    const job = await tx.prepare(
      'SELECT status FROM ingest_jobs WHERE job_id = ? AND investigation_id = ? FOR UPDATE'
    ).bind(request.jobId, request.investigationId).first<{ status: string }>();
    const wrapping = wrappingKeys.get(request.jobId);
    if (job?.status !== 'running' || !wrapping || now >= wrapping.expiresAt) {
      throw new Error('Handoff is inactive.');
    }
    return decryptCell(wrapping.key, retainedEnvelope, handoffContext(request));
  });

  expect(envelope).not.toContain(syntheticMaterial);
  await expect(unwrap(scope, envelope)).resolves.toBe(syntheticMaterial);
  await expect(unwrap({ ...scope, executor: 'synthetic-attribution' }, envelope)).rejects.toThrow();
  await expect(unwrap(other, envelope)).rejects.toThrow();
  await expect(unwrap(other, otherEnvelope)).resolves.toBe(syntheticMaterial);

  await db.prepare("UPDATE ingest_jobs SET status = 'completed' WHERE job_id = ?")
    .bind(scope.jobId).run();
  // Leave both the wrapping entry and the encrypted envelope available.
  await expect(unwrap(scope, envelope)).rejects.toThrow('Handoff is inactive.');

  now = deadline;
  await expect(unwrap(other, otherEnvelope)).rejects.toThrow('Handoff is inactive.');
});
