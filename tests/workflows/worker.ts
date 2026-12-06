import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

type Job = { archiveKey: string };
type ProofEnv = { FIXTURES: R2Bucket; PROOF: Workflow<Job> };

export class IngestProof extends WorkflowEntrypoint<ProofEnv, Job> {
  async run(event: WorkflowEvent<Job>, step: WorkflowStep) {
    const byteCount = await step.do('read fixture', async () => {
      const artifact = await this.env.FIXTURES.head(event.payload.archiveKey);
      if (!artifact) throw new Error('Synthetic archive fixture is missing.');
      return artifact.size;
    });

    return step.do('record completed batch', {
      retries: { limit: 2, delay: '1 second', backoff: 'constant' },
    }, async () => {
      const marker = `checkpoints/${event.instanceId}`;
      const inserted = await this.env.FIXTURES.put(marker, String(byteCount), {
        onlyIf: { etagDoesNotMatch: '*' },
      });
      if (inserted) {
        // Simulate a crash after the first side effect but before step completion.
        throw new Error('Synthetic interruption after the checkpoint write.');
      }
      const saved = await this.env.FIXTURES.get(marker);
      if (!saved || await saved.text() !== String(byteCount)) {
        throw new Error('Synthetic checkpoint does not match the archive fixture.');
      }
      return { completedBatches: 1, byteCount };
    });
  }
}

export default {
  async fetch(request: Request, env: ProofEnv) {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const value = await request.json<unknown>();
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return new Response(null, { status: 400 });
    }
    const { jobId, archiveKey } = value as Record<string, unknown>;
    if (
      Object.keys(value).length !== 2 ||
      typeof jobId !== 'string' || !/^fixture-[a-z0-9]{1,32}$/.test(jobId) ||
      typeof archiveKey !== 'string' || !/^fixtures\/[a-z0-9]{1,32}$/.test(archiveKey)
    ) {
      return new Response(null, { status: 400 });
    }
    // This test-only binding receives just the accepted reference.
    const result = await env.PROOF.createBatch([{ id: jobId, params: { archiveKey } }]);
    return new Response(null, { status: result.length ? 202 : 409 });
  },
};
