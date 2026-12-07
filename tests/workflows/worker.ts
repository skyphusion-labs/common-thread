import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { sha256 } from '../../implementation/archive/hash';
import { parseApifyTwitterItems } from '../../implementation/ingest/apify-twitter-parser';
import { DEFAULT_MAX_JSON_BODY_BYTES, flattenIngestItems } from '../../implementation/ingest/collect-limit';
import { DEFAULT_MAX_INGEST_ITEMS } from '../../implementation/workers/resource-caps';

type Job = { archiveKey: string };
type ProofEnv = { FIXTURES: R2Bucket; PROOF: Workflow<Job> };

export class IngestProof extends WorkflowEntrypoint<ProofEnv, Job> {
  async run(event: WorkflowEvent<Job>, step: WorkflowStep) {
    const summary = await step.do('parse fixture', async () => {
      const artifact = await this.env.FIXTURES.get(event.payload.archiveKey);
      if (!artifact || artifact.size > DEFAULT_MAX_JSON_BODY_BYTES) {
        throw new Error('Synthetic archive fixture is missing or exceeds the ingest byte limit.');
      }
      const bytes = await artifact.arrayBuffer();
      const payload = JSON.parse(new TextDecoder().decode(bytes));
      const { items, truncated } = flattenIngestItems(payload, DEFAULT_MAX_INGEST_ITEMS);
      if (truncated) throw new Error('Synthetic archive fixture exceeds the ingest item limit.');
      const tweets = parseApifyTwitterItems(items);
      return {
        archiveSha256: await sha256(bytes),
        itemCount: tweets.length,
        accountCount: new Set(tweets.map(tweet => tweet.account)).size,
      };
    });

    return step.do('record completed batch', {
      retries: { limit: 2, delay: '1 second', backoff: 'constant' },
    }, async () => {
      const marker = `checkpoints/${event.instanceId}`;
      const checkpoint = JSON.stringify(summary);
      const inserted = await this.env.FIXTURES.put(marker, checkpoint, {
        onlyIf: { etagDoesNotMatch: '*' },
      });
      if (inserted) {
        // Simulate a crash after the first side effect but before step completion.
        throw new Error('Synthetic interruption after the checkpoint write.');
      }
      const saved = await this.env.FIXTURES.get(marker);
      if (!saved || await saved.text() !== checkpoint) {
        throw new Error('Synthetic checkpoint does not match the archive fixture.');
      }
      return { completedBatches: 1, ...summary };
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
