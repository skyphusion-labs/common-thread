/**
 * Sealed key handoff for Cloudflare Workflows (#379, TM-CT1211-ERNST MUST 3, 4).
 *
 * A Workflow instance keeps its params for the whole job and for the platform
 * retention period after it. The investigation key must not stay recoverable
 * from that retained state. So the key is never sealed under a static Worker
 * secret alone:
 *
 *   wrapping key = HKDF-SHA256(ikm = WORKFLOW_HANDOFF_SECRET,
 *                              salt = per-job random 32 bytes,
 *                              info = "ct/workflow-handoff-wrap/v1|<kind>")
 *   blob         = "wf-key-handoff:v1:" + b64url(nonce || AES-GCM(wrapping key,
 *                              investigation key, AAD))
 *   AAD          = JSON ["ct/workflow-handoff/v1", investigationId, jobId, kind]
 *
 * The per-job salt is held only in `workflow_key_handoffs` (deletable MySQL
 * storage). The blob goes into Workflow params. When the job ends, or the
 * investigation is sealed or purged, the row is deleted. After that the blob
 * plus every Worker secret cannot derive the wrapping key, and the key is gone.
 * A read that arrives before the delete is also refused: open requires the row,
 * a queued or running job of the same kind, and an active investigation.
 *
 * Binding: jobId and the workflow kind are in the AAD and the HKDF info, so a
 * blob from job A fails in job B of the same investigation, and a blob made for
 * ingest fails for attribution. The secret and the HKDF label are separate from
 * INGEST_SECRET, ATTRIBUTION_SECRET and the VPC handoff label.
 *
 * Never log the blob, the params or the key. Instance params hold ids and the
 * blob only.
 */

import type { DatabaseClient } from '../db';
import { InvestigationAccessError } from '../investigations/access';
import { exportInvestigationKeyBytes } from './investigation-key';

export type WorkflowKind = 'ingest' | 'attribution';

export const WORKFLOW_HANDOFF_PREFIX = 'wf-key-handoff:v1:';
const WRAP_INFO = 'ct/workflow-handoff-wrap/v1';
const AAD_LABEL = 'ct/workflow-handoff/v1';

/** The job table that proves a handoff is still live, by kind. Constants only. */
const JOB_TABLE: Record<WorkflowKind, string> = {
  ingest: 'ingest_jobs',
  attribution: 'attribution_jobs',
};

const encoder = new TextEncoder();

/** The handoff is not usable: ended job, sealed or purged investigation, or unknown id. */
export class WorkflowHandoffInactiveError extends Error {
  constructor() {
    super('Workflow key handoff is not active.');
    this.name = 'WorkflowHandoffInactiveError';
  }
}

export interface WorkflowHandoffScope {
  investigationId: string;
  jobId: string;
  kind: WorkflowKind;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(s: string): Uint8Array {
  const binary = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function aad(scope: WorkflowHandoffScope): Uint8Array {
  return encoder.encode(JSON.stringify([AAD_LABEL, scope.investigationId, scope.jobId, scope.kind]));
}

async function wrappingKey(secret: string, jobSalt: Uint8Array, kind: WorkflowKind): Promise<CryptoKey> {
  if (!secret) throw new Error('WORKFLOW_HANDOFF_SECRET is required for the Workflow key handoff.');
  const ikm = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: jobSalt, info: encoder.encode(`${WRAP_INFO}|${kind}`) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Seal the investigation key for one job and store the job's random salt.
 * Call after the access token was verified and the job row exists, and before
 * the Workflow instance is created. The insert gates on an active investigation
 * at the origin, so a seal that committed first refuses the handoff.
 */
export async function createWorkflowKeyHandoff(
  db: Pick<DatabaseClient, 'prepare'>,
  wrappingSecret: string,
  accessToken: string,
  scope: WorkflowHandoffScope
): Promise<string> {
  const salt = new Uint8Array(32);
  crypto.getRandomValues(salt);
  const wrap = await wrappingKey(wrappingSecret, salt, scope.kind);
  const raw = await exportInvestigationKeyBytes(accessToken, scope.investigationId);
  const nonce = new Uint8Array(12);
  crypto.getRandomValues(nonce);
  let packed: Uint8Array;
  try {
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(scope) }, wrap, raw)
    );
    packed = new Uint8Array(nonce.length + ct.length);
    packed.set(nonce, 0);
    packed.set(ct, nonce.length);
  } finally {
    raw.fill(0);
  }

  const inserted = await db.prepare(
    `INSERT INTO workflow_key_handoffs (job_id, investigation_id, workflow_kind, job_salt, created_at)
     SELECT ?, id, ?, ?, ? FROM investigations WHERE id = ? AND status = 'active' FOR SHARE`
  ).bind(scope.jobId, scope.kind, toBase64Url(salt), new Date().toISOString(), scope.investigationId).run();
  if (inserted.meta.changes !== 1) {
    throw new InvestigationAccessError(
      'read_only',
      'Investigation is not active and cannot be modified. Unseal is not supported; create a new investigation to continue work.'
    );
  }
  return WORKFLOW_HANDOFF_PREFIX + toBase64Url(packed);
}

/**
 * Open a handoff blob. Fails with WorkflowHandoffInactiveError unless the salt
 * row exists for this exact (investigation, job, kind), the job of that kind is
 * queued or running, and the investigation is active. Every cryptographic
 * failure (wrong job, wrong kind, wrong secret, tampering) throws as well.
 *
 * The live check must see committed origin state. Hyperdrive serves a plain
 * SELECT from its query cache for a TTL after a write, so a cached row could
 * hand the salt to a retried step after the job ended or the investigation was
 * sealed. Queries inside an explicit transaction are never cached. So this
 * function takes a client that can open a transaction and owns one for the
 * read; a bare `prepare` handle is not accepted by type. A step that already
 * holds a transaction (its lock) calls openWorkflowKeyHandoffInTransaction.
 * The read takes no row lock (a plain consistent read), so it cannot deadlock
 * with seal, which locks the investigation row and then deletes the handoff rows.
 */
export async function openWorkflowKeyHandoff(
  db: Pick<DatabaseClient, 'withTransaction'>,
  wrappingSecret: string,
  sealed: string,
  scope: WorkflowHandoffScope
): Promise<CryptoKey> {
  return db.withTransaction((tx) => openWorkflowKeyHandoffInTransaction(tx, wrappingSecret, sealed, scope));
}

/**
 * Same as openWorkflowKeyHandoff, for a caller that already runs inside a
 * transaction. `tx` MUST be a transaction handle (the argument of
 * `withTransaction`), never a plain client: a plain client can be served from
 * the Hyperdrive cache.
 */
export async function openWorkflowKeyHandoffInTransaction(
  tx: Pick<DatabaseClient, 'prepare'>,
  wrappingSecret: string,
  sealed: string,
  scope: WorkflowHandoffScope
): Promise<CryptoKey> {
  if (!sealed.startsWith(WORKFLOW_HANDOFF_PREFIX)) {
    throw new Error('Unknown workflow key handoff format.');
  }
  const table = JOB_TABLE[scope.kind];
  if (!table) throw new Error('Unknown workflow kind.');
  const row = await tx.prepare(
    `SELECT h.job_salt AS job_salt
       FROM workflow_key_handoffs h
       JOIN ${table} j ON j.job_id = h.job_id AND j.investigation_id = h.investigation_id
       JOIN investigations i ON i.id = h.investigation_id
      WHERE h.job_id = ? AND h.investigation_id = ? AND h.workflow_kind = ?
        AND j.status IN ('queued', 'running') AND i.status = 'active'`
  ).bind(scope.jobId, scope.investigationId, scope.kind).first<{ job_salt: string }>();
  if (!row) throw new WorkflowHandoffInactiveError();

  const packed = fromBase64Url(sealed.slice(WORKFLOW_HANDOFF_PREFIX.length));
  const wrap = await wrappingKey(wrappingSecret, fromBase64Url(row.job_salt), scope.kind);
  const raw = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: packed.subarray(0, 12), additionalData: aad(scope) },
      wrap,
      packed.subarray(12)
    )
  );
  try {
    if (raw.byteLength !== 32) throw new Error('Workflow key handoff did not hold a 32-byte key.');
    return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
}

/** Delete one job's salt. After this the blob is dead. Safe to repeat. */
export async function deleteWorkflowKeyHandoff(
  db: Pick<DatabaseClient, 'prepare'>,
  jobId: string
): Promise<void> {
  await db.prepare('DELETE FROM workflow_key_handoffs WHERE job_id = ?').bind(jobId).run();
}

/** Delete every salt of an investigation (seal and purge). Safe to repeat. */
export async function deleteWorkflowKeyHandoffsForInvestigation(
  db: Pick<DatabaseClient, 'prepare'>,
  investigationId: string
): Promise<void> {
  await db.prepare('DELETE FROM workflow_key_handoffs WHERE investigation_id = ?').bind(investigationId).run();
}

/**
 * Delete salts whose job is no longer queued or running (or is gone). The
 * recovery sweep calls this so a job that ended through a path with no hook
 * still loses its salt.
 */
export async function deleteEndedWorkflowKeyHandoffs(db: Pick<DatabaseClient, 'prepare'>): Promise<number> {
  let deleted = 0;
  for (const kind of Object.keys(JOB_TABLE) as WorkflowKind[]) {
    const result = await db.prepare(
      `DELETE h FROM workflow_key_handoffs h
        WHERE h.workflow_kind = ?
          AND NOT EXISTS (
            SELECT 1 FROM ${JOB_TABLE[kind]} j
             WHERE j.job_id = h.job_id AND j.status IN ('queued', 'running'))`
    ).bind(kind).run();
    deleted += result.meta.changes;
  }
  return deleted;
}
