/**
 * Shared Twitter ingest + extraction pipeline.
 *
 * Used by the Cloudflare Worker (inline local dev) and by the ingest Workflow
 * (production, #379). Archives per-account artifacts to R2,
 * registers seeds, and runs extractors.
 */

import { registerIngestSeeds } from './register-seeds';
import { manifestStoreFor, type AppendKeySource, type ArchiveManifestBinding } from './manifest-env';
import { archiveColorPaletteCorpora } from './apify-color-palette-corpus';
import type { R2BucketLike } from '../archive/store';
import type { DatabaseClient } from '../db';
import { runAccountExtractors } from '../extractors/runner';
import { POSTED_IMAGE_CORPUS_EXTRACTOR_NAME } from '../extractors/visual/posted-image-corpus-extractor';
import { runPairExtractors } from '../extractors/pair-runner';
import { runEventExtractors } from '../extractors/event-runner';
import { NETWORK_EXTRACTORS } from '../extractors/network';
import { runEngagementPairExtractors } from '../extractors/engagement-pair-runner';
import { runResponseLatencyExtraction } from '../extractors/temporal/response-latency';
import {
  aggregateParsedTweetsByAccount,
  applyTimeBoundsToTimelines,
  archiveAccountTimelines,
} from './apify-timeline';
import { parseInvestigationMetadata } from '../investigations/metadata';
import {
  aggregateProfilesFromParsedTweets,
  importedTwitterProfiles,
  apifyTwitterIngestHandles,
  archiveAccountProfiles,
} from './apify-profile';
import {
  archivePostedImageCorpora,
  buildBannerImageCorporaFromProfiles,
  buildPostedImageCorporaFromTimelines,
  buildProfileImageCorporaFromProfiles,
  enrichPostedImageCorpora,
} from './apify-media-corpus';
import { archiveExifCorpora } from './apify-exif-corpus';
import {
  archiveNetworkLists,
  extractNetworkListsFromPayload,
  payloadHasNetworkLists,
} from './apify-network-lists';
import {
  parseApifyTwitterItems,
  type ParsedTweet,
} from './apify-twitter-parser';
import {
  TWITTER_ACCOUNT_EXTRACTORS,
  TWITTER_PAIR_EXTRACTORS,
  TWITTER_EVENT_EXTRACTORS,
  TWITTER_ENGAGEMENT_PAIR_EXTRACTORS,
} from './twitter-extractors';
import { completeIngestJob, recordIngestManifestHashes, recordWorkflowManifestHashes } from './jobs';
import type { ApifyImportProvenance } from './apify-run-import';
import { readTextCell } from '../crypto/feature-cells';

export interface IngestPipelineEnv {
  db: DatabaseClient;
  archive: R2BucketLike;
  /** Optional per-investigation append serializer (issue #70). */
  manifestCoordinator?: DurableObjectNamespace;
}

export interface RunTwitterIngestPipelineContext {
  investigationId: string;
  payload: unknown;
  rawHash: string;
  apifyRun?: ApifyImportProvenance;
  jobId: string;
  parsedTweets?: ParsedTweet[];
  handles?: string[];
  expectedAccessTokenHash?: string;
  now?: string;
  /** Per-investigation encryption key (§3.5 / #228). */
  encKey?: CryptoKey | null;
  /** Leave the ingest job open when another platform pipeline still has to run. */
  skipComplete?: boolean;
  /** A tracked ingest must still own its running job when it finishes. */
  requireRunningJob?: boolean;
  /**
   * Idempotency keys for the manifest appends of this call (#379). Set by the
   * ingest Workflow, one source per step, so a replayed step appends nothing twice.
   */
  appendKeys?: AppendKeySource;
  /** Names the extractor runs of this call inside a Workflow step (#379). */
  stepKey?: string;
  /** Set by the ingest Workflow: its executor name, checked on each job-row write (#528). */
  jobExecutor?: string;
}

/**
 * What the archive half of an ingest hands to its extract half. Counts and
 * diagnostics only: a Workflow step returns it as its output (#379), so it holds
 * no account name, no feature value and no payload.
 */
export interface IngestArchivePhase {
  tweetsProcessed: number;
  uniqueAccounts: number;
  artifactsCreated: number;
  seedsRegistered: number;
  manifestHashes: string[];
  /** Per-extractor run diagnostics (image decode coverage). Counts only. */
  configurationByExtractor?: Record<string, Record<string, unknown>>;
}

/** Account, event, pair and engagement runs of the extract half. */
export interface IngestExtractPhase {
  extractorsRan: boolean;
  accountExtractorRuns?: unknown[];
  eventExtractorRuns?: unknown[];
  pairExtractorRuns?: unknown[];
  engagementPairExtractorRuns?: unknown[];
  pairExtractorsSkipped?: boolean;
  pairExtractorsSkippedReason?: string;
}

export interface TwitterIngestPipelineResult {
  investigationId: string;
  rawPayloadHash: string;
  tweetsProcessed: number;
  uniqueAccounts: number;
  artifactsCreated: number;
  seedsRegistered: number;
  jobId: string;
  extractorsRan: boolean;
  accountExtractorRuns?: unknown[];
  eventExtractorRuns?: unknown[];
  pairExtractorRuns?: unknown[];
  engagementPairExtractorRuns?: unknown[];
  pairExtractorsSkipped?: boolean;
  pairExtractorsSkippedReason?: string;
}

function hasNetworkData(payload: unknown): boolean {
  return payloadHasNetworkLists(payload);
}

function manifestBinding(
  env: IngestPipelineEnv, ctx: RunTwitterIngestPipelineContext
): ArchiveManifestBinding {
  return {
    ARCHIVE: env.archive as R2Bucket,
    manifestDatabase: env.db,
    expectedAccessTokenHash: ctx.expectedAccessTokenHash,
    runningIngestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
    MANIFEST_COORDINATOR: env.manifestCoordinator,
    appendKeys: ctx.appendKeys,
  };
}

/**
 * The whole twitter pipeline: archive half, extract half, then completion.
 * The ingest Workflow runs the halves as separate steps (#379).
 */
export async function runTwitterIngestPipeline(
  env: IngestPipelineEnv,
  ctx: RunTwitterIngestPipelineContext
): Promise<TwitterIngestPipelineResult> {
  const archived = await archiveTwitterIngest(env, ctx);
  const extracted = await extractTwitterIngest(env, ctx, archived);
  if (!ctx.skipComplete) {
    await completeIngestJob(env.db, ctx.jobId, archived.manifestHashes, ctx.requireRunningJob ?? false);
  }
  return {
    investigationId: ctx.investigationId,
    rawPayloadHash: ctx.rawHash,
    tweetsProcessed: archived.tweetsProcessed,
    uniqueAccounts: archived.uniqueAccounts,
    artifactsCreated: archived.artifactsCreated,
    seedsRegistered: archived.seedsRegistered,
    jobId: ctx.jobId,
    ...extracted,
  };
}

/** Archive half (§3.1, §5.4): manifest entries, artifacts, seeds, job manifest hashes. */
export async function archiveTwitterIngest(
  env: IngestPipelineEnv,
  ctx: RunTwitterIngestPipelineContext
): Promise<IngestArchivePhase> {
  const now = ctx.now ?? new Date().toISOString();
  const parsedTweets = ctx.parsedTweets ?? parseApifyTwitterItems(ctx.payload);
  const handles = ctx.handles ?? apifyTwitterIngestHandles(ctx.payload, Boolean(ctx.apifyRun));
  const archiveEnv = manifestBinding(env, ctx);

  const manifest = manifestStoreFor(archiveEnv, ctx.investigationId, ctx.encKey ?? null);

  await manifest.append({
    hash: ctx.rawHash,
    source: ctx.apifyRun ? 'apify-completed-run' : 'apify-twitter',
    collectedAt: now,
    investigationId: ctx.investigationId,
    collectionMethod: ctx.apifyRun
      ? { tool: 'apify-run-import', version: '1', config: { ...ctx.apifyRun, retrieved_at: now } }
      : { tool: 'apify', version: '1' },
    mimeType: 'application/json',
    status: 'present',
  } as never);

  const metaRow = await env.db
    .prepare('SELECT metadata_json FROM investigations WHERE id = ?')
    .bind(ctx.investigationId)
    .first<{ metadata_json: string | null }>();
  const metadataPlain = await readTextCell(metaRow?.metadata_json ?? null, {
    key: ctx.encKey ?? null,
    investigationId: ctx.investigationId,
    column: 'investigations.metadata_json',
  });
  const timeBounds = ctx.apifyRun?.time_bounds ?? parseInvestigationMetadata(metadataPlain).time_bounds;

  let timelines = aggregateParsedTweetsByAccount(parsedTweets);
  let tweetCountRawByAccount: Record<string, number> | undefined;
  if (timeBounds) {
    tweetCountRawByAccount = Object.fromEntries(
      timelines.map((t) => [t.account, t.tweets.length])
    );
    timelines = applyTimeBoundsToTimelines(timelines, timeBounds);
  }

  const timelineArchive = await archiveAccountTimelines(archiveEnv, {
      investigationId: ctx.investigationId,
      encKey: ctx.encKey ?? null,
      timelines,
      collectedAt: now,
      timeBounds,
      tweetCountRawByAccount,
    }
  );

  const profiles = ctx.apifyRun
    ? [...aggregateProfilesFromParsedTweets(parsedTweets), ...importedTwitterProfiles(ctx.payload)]
    : aggregateProfilesFromParsedTweets(parsedTweets);
  const profileArchive = await archiveAccountProfiles(archiveEnv, {
      investigationId: ctx.investigationId,
      encKey: ctx.encKey ?? null,
      profiles,
      collectedAt: now,
    }
  );

  const imageCorpora = buildPostedImageCorporaFromTimelines(timelines);
  const profileImageCorpora = buildProfileImageCorporaFromProfiles(profiles);
  const bannerImageCorpora = buildBannerImageCorporaFromProfiles(profiles);
  const { corpora: allImageCorpora, exifCorpora, colorPaletteCorpora, imageDecodeCoverage } =
    await enrichPostedImageCorpora([
    ...imageCorpora,
    ...profileImageCorpora,
    ...bannerImageCorpora,
  ]);
  const imageCorpusArchive = await archivePostedImageCorpora(archiveEnv, {
      investigationId: ctx.investigationId,
      encKey: ctx.encKey ?? null,
      corpora: allImageCorpora,
      collectedAt: now,
    }
  );

  const exifCorpusArchive = await archiveExifCorpora(archiveEnv, {
      investigationId: ctx.investigationId,
      encKey: ctx.encKey ?? null,
      corpora: exifCorpora,
      collectedAt: now,
    }
  );

  const colorPaletteArchive = await archiveColorPaletteCorpora(archiveEnv, {
    investigationId: ctx.investigationId,
    encKey: ctx.encKey ?? null,
    corpora: colorPaletteCorpora,
    collectedAt: now,
  });

  const networkLists = extractNetworkListsFromPayload(ctx.payload);
  const networkArchive = await archiveNetworkLists(archiveEnv, {
      investigationId: ctx.investigationId,
      encKey: ctx.encKey ?? null,
      lists: networkLists,
      collectedAt: now,
      partial: Boolean(ctx.apifyRun),
    }
  );

  // A keyed step names the entries the log holds for it, across every attempt;
  // an attempt that saw different network answers may have made fewer or other appends.
  const applied = await manifest.appliedHashes();
  const manifestHashes = applied
    ? applied.filter((hash) => hash !== ctx.rawHash)
    : [
        ...timelineArchive.manifestHashes,
        ...profileArchive.manifestHashes,
        ...imageCorpusArchive.manifestHashes,
        ...exifCorpusArchive.manifestHashes,
        ...colorPaletteArchive.manifestHashes,
        ...networkArchive.manifestHashes,
      ];
  const artifactsCreated =
    timelineArchive.artifactsCreated +
    profileArchive.artifactsCreated +
    imageCorpusArchive.artifactsCreated +
    exifCorpusArchive.artifactsCreated +
    colorPaletteArchive.artifactsCreated +
    networkArchive.artifactsCreated;

  // Run imports are limited to existing seeds. A delayed job cannot restore a removed seed.
  const seedsRegistered = ctx.apifyRun ? 0 : await registerIngestSeeds(env.db, handles, {
    investigationId: ctx.investigationId,
    platform: 'twitter',
    basisStatement: 'Uploaded via Apify Twitter ingest',
    now,
    encKey: ctx.encKey,
    expectedAccessTokenHash: ctx.expectedAccessTokenHash,
    runningIngestJobId: archiveEnv.runningIngestJobId,
  });

  if (ctx.jobExecutor) {
    await recordWorkflowManifestHashes(
      env.db, ctx.jobId, { investigationId: ctx.investigationId, containerName: ctx.jobExecutor }, manifestHashes
    );
  } else {
    await recordIngestManifestHashes(env.db, ctx.jobId, ctx.investigationId, manifestHashes);
  }

  return {
    tweetsProcessed: parsedTweets.length,
    uniqueAccounts: handles.length,
    artifactsCreated,
    seedsRegistered,
    manifestHashes,
    configurationByExtractor: {
      [POSTED_IMAGE_CORPUS_EXTRACTOR_NAME]: { image_decode: imageDecodeCoverage },
    },
  };
}

/** Extract half (§4, §6): the extractor runs over the manifest the archive half wrote. */
export async function extractTwitterIngest(
  env: IngestPipelineEnv,
  ctx: RunTwitterIngestPipelineContext,
  archived: Pick<IngestArchivePhase, 'configurationByExtractor'>
): Promise<IngestExtractPhase> {
  const handles = ctx.handles ?? apifyTwitterIngestHandles(ctx.payload, Boolean(ctx.apifyRun));
  const accountExtractors = hasNetworkData(ctx.payload)
    ? TWITTER_ACCOUNT_EXTRACTORS
    : TWITTER_ACCOUNT_EXTRACTORS.filter((extractor) => !NETWORK_EXTRACTORS.includes(extractor));

  const runnerEnv = { DB: env.db, ARCHIVE: env.archive as R2Bucket };
  const encKey = ctx.encKey ?? null;

  const accountRuns = await runAccountExtractors(runnerEnv, {
    investigationId: ctx.investigationId,
    ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
    extractors: accountExtractors,
    stepKey: ctx.stepKey,
    configurationByExtractor: new Map(Object.entries(archived.configurationByExtractor ?? {})),
    accountFilter: handles.length > 0 ? handles : undefined,
    encKey,
  });

  await runResponseLatencyExtraction(runnerEnv, {
    // §4.2.2: no-op when metadata_json.triggering_events is empty (§6.4.6)
    investigationId: ctx.investigationId,
    ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
    stepKey: ctx.stepKey,
    accountFilter: handles.length > 0 ? handles : undefined,
    encKey,
  });

  const eventRuns = await runEventExtractors(runnerEnv, {
    investigationId: ctx.investigationId,
    ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
    stepKey: ctx.stepKey,
    extractors: TWITTER_EVENT_EXTRACTORS,
    accountFilter: handles.length > 0 ? handles : undefined,
    encKey,
  });

  let pairRuns: unknown[] = [];
  let engagementPairRuns: unknown[] = [];
  let pairExtractorsSkipped = false;
  let pairExtractorsSkippedReason: string | undefined;

  if (handles.length >= 2) {
    pairRuns = await runPairExtractors(runnerEnv, {
      investigationId: ctx.investigationId,
      ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
      stepKey: ctx.stepKey,
      extractors: TWITTER_PAIR_EXTRACTORS,
      accountFilter: handles.length > 0 ? handles : undefined,
      encKey,
    });
    engagementPairRuns = await runEngagementPairExtractors(runnerEnv, {
      investigationId: ctx.investigationId,
      ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
      stepKey: ctx.stepKey,
      extractors: TWITTER_ENGAGEMENT_PAIR_EXTRACTORS,
      accountFilter: handles.length > 0 ? handles : undefined,
      encKey,
    });
  } else {
    pairExtractorsSkipped = true;
    pairExtractorsSkippedReason = `Pair extractors require at least 2 accounts; got ${handles.length}`;
  }

  return {
    extractorsRan: true,
    accountExtractorRuns: accountRuns,
    eventExtractorRuns: eventRuns,
    pairExtractorRuns: pairRuns,
    engagementPairExtractorRuns: engagementPairRuns,
    pairExtractorsSkipped,
    pairExtractorsSkippedReason,
  };
}
