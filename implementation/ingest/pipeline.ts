/**
 * Shared Twitter ingest + extraction pipeline.
 *
 * Used by the Cloudflare Worker (inline local dev) and the self-hosted
 * ingest container (production). Archives per-account artifacts to R2,
 * registers seeds, and runs extractors.
 */

import { registerIngestSeeds } from './register-seeds';
import { manifestStoreFor, type ArchiveManifestBinding } from './manifest-env';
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
  extractAllHandlesFromApifyTwitter,
  type ParsedTweet,
} from './apify-twitter-parser';
import {
  TWITTER_ACCOUNT_EXTRACTORS,
  TWITTER_PAIR_EXTRACTORS,
  TWITTER_EVENT_EXTRACTORS,
  TWITTER_ENGAGEMENT_PAIR_EXTRACTORS,
} from './twitter-extractors';
import { completeIngestJob } from './jobs';
import { readTextCell } from '../crypto/feature-cells';

export interface IngestPipelineEnv {
  db: DatabaseClient;
  archive: R2BucketLike;
  /** Optional per-investigation append serializer (issue #70). */
  manifestCoordinator?: DurableObjectNamespace;
  /** Remote manifest append via Worker DO proxy (issue #110, VPC ingest). */
  manifestRemoteAppend?: ArchiveManifestBinding['MANIFEST_REMOTE_APPEND'];
}

export interface RunTwitterIngestPipelineContext {
  investigationId: string;
  payload: unknown;
  rawHash: string;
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
    MANIFEST_REMOTE_APPEND: env.manifestRemoteAppend,
  };
}

export async function runTwitterIngestPipeline(
  env: IngestPipelineEnv,
  ctx: RunTwitterIngestPipelineContext
): Promise<TwitterIngestPipelineResult> {
  const now = ctx.now ?? new Date().toISOString();
  const parsedTweets = ctx.parsedTweets ?? parseApifyTwitterItems(ctx.payload);
  const handles = ctx.handles ?? extractAllHandlesFromApifyTwitter(ctx.payload);
  const archiveEnv = manifestBinding(env, ctx);

  const manifest = manifestStoreFor(archiveEnv, ctx.investigationId, ctx.encKey ?? null);

  await manifest.append({
    hash: ctx.rawHash,
    source: 'apify-twitter',
    collectedAt: now,
    investigationId: ctx.investigationId,
    collectionMethod: { tool: 'apify', version: '1' },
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
  const timeBounds = parseInvestigationMetadata(metadataPlain).time_bounds;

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

  const profiles = aggregateProfilesFromParsedTweets(parsedTweets);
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
    }
  );

  const manifestHashes = [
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

  const seedsRegistered = await registerIngestSeeds(env.db, handles, {
    investigationId: ctx.investigationId,
    platform: 'twitter',
    basisStatement: 'Uploaded via Apify Twitter ingest',
    now,
    encKey: ctx.encKey,
    expectedAccessTokenHash: ctx.expectedAccessTokenHash,
    runningIngestJobId: archiveEnv.runningIngestJobId,
  });

  await env.db
    .prepare(`UPDATE ingest_jobs SET manifest_hashes = ? WHERE job_id = ?`)
    .bind(JSON.stringify(manifestHashes), ctx.jobId)
    .run();

  const accountExtractors = hasNetworkData(ctx.payload)
    ? TWITTER_ACCOUNT_EXTRACTORS
    : TWITTER_ACCOUNT_EXTRACTORS.filter((extractor) => !NETWORK_EXTRACTORS.includes(extractor));

  const runnerEnv = { DB: env.db, ARCHIVE: env.archive as R2Bucket };
  const encKey = ctx.encKey ?? null;

  const accountRuns = await runAccountExtractors(runnerEnv, {
    investigationId: ctx.investigationId,
    ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
    extractors: accountExtractors,
    configurationByExtractor: new Map([
      [POSTED_IMAGE_CORPUS_EXTRACTOR_NAME, { image_decode: imageDecodeCoverage }],
    ]),
    accountFilter: handles.length > 0 ? handles : undefined,
    encKey,
  });

  await runResponseLatencyExtraction(runnerEnv, {
    // §4.2.2: no-op when metadata_json.triggering_events is empty (§6.4.6)
    investigationId: ctx.investigationId,
    ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
    accountFilter: handles.length > 0 ? handles : undefined,
    encKey,
  });

  const eventRuns = await runEventExtractors(runnerEnv, {
    investigationId: ctx.investigationId,
    ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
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
      extractors: TWITTER_PAIR_EXTRACTORS,
      accountFilter: handles.length > 0 ? handles : undefined,
      encKey,
    });
    engagementPairRuns = await runEngagementPairExtractors(runnerEnv, {
      investigationId: ctx.investigationId,
      ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
      extractors: TWITTER_ENGAGEMENT_PAIR_EXTRACTORS,
      accountFilter: handles.length > 0 ? handles : undefined,
      encKey,
    });
  } else {
    pairExtractorsSkipped = true;
    pairExtractorsSkippedReason = `Pair extractors require at least 2 accounts; got ${handles.length}`;
  }

  if (!ctx.skipComplete) {
    await completeIngestJob(env.db, ctx.jobId, manifestHashes, ctx.requireRunningJob ?? false);
  }

  return {
    investigationId: ctx.investigationId,
    rawPayloadHash: ctx.rawHash,
    tweetsProcessed: parsedTweets.length,
    uniqueAccounts: handles.length,
    artifactsCreated,
    seedsRegistered,
    jobId: ctx.jobId,
    extractorsRan: true,
    accountExtractorRuns: accountRuns,
    eventExtractorRuns: eventRuns,
    pairExtractorRuns: pairRuns,
    engagementPairExtractorRuns: engagementPairRuns,
    pairExtractorsSkipped,
    pairExtractorsSkippedReason,
  };
}
