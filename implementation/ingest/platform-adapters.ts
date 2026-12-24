/** Platform-specific collection metadata for the shared ingest pipeline (§5.3, §5.4.3). */
import { parseTimestamp } from '../extractors/temporal/helpers';
import { runAccountExtractors } from '../extractors/runner';
import { runPairExtractors } from '../extractors/pair-runner';
import type { AccountFeatureExtractor } from '../extractors/types';
import type { PairFeatureExtractor } from '../extractors/pair-types';
import { readTextCell } from '../crypto/feature-cells';
import { parseInvestigationMetadata } from '../investigations/metadata';
import { archiveAccountTimelines } from './apify-timeline';
import { ingestArchiveStoreFor, manifestStoreFor } from './manifest-env';
import { registerIngestSeeds } from './register-seeds';
import { completeIngestJob, recordWorkflowManifestHashes } from './jobs';
import {
  archiveTwitterIngest,
  extractTwitterIngest,
  runTwitterIngestPipeline,
  type IngestArchivePhase,
  type IngestExtractPhase,
  type IngestPipelineEnv,
  type RunTwitterIngestPipelineContext,
  type TwitterIngestPipelineResult,
} from './pipeline';
import { aggregateInstagramPostsByAccount, extractInstagramHandles } from './instagram-parser';
import { aggregateRedditByAccount, extractRedditHandles } from './reddit-parser';
import { aggregateBlueskyByAccount, extractBlueskyHandles } from './bluesky-parser';
import { aggregateMastodonByAccount, extractMastodonHandles } from './mastodon-parser';
import { aggregateTikTokByAccount, extractTikTokHandles } from './tiktok-parser';
import { aggregateYouTubeByAccount, extractYouTubeHandles } from './youtube-parser';
import { aggregateFacebookByAccount, extractFacebookHandles } from './facebook-parser';
import * as extractors from './platform-extractors';
import { flattenPayloadItems, isRecord, type DetectedPlatform, type SplitApifyPayload } from './platform-detect';
import { putOnce } from './put-once';
import type { ApifyImportProvenance } from './apify-run-import';
import { apifyTwitterIngestHandles } from './apify-profile';

type IngestContext = Omit<RunTwitterIngestPipelineContext, 'parsedTweets' | 'handles'>;

export interface PlatformAdapter {
  handles(payload: unknown, apifyRun?: ApifyImportProvenance): string[];
  /** Archive half: manifest entries, artifacts, seeds. The ingest Workflow runs it as one step (#379). */
  archive(env: IngestPipelineEnv, ctx: IngestContext): Promise<IngestArchivePhase>;
  /** Extract half: the extractor runs. A second Workflow step. */
  extract(
    env: IngestPipelineEnv,
    ctx: IngestContext,
    archived: Pick<IngestArchivePhase, 'configurationByExtractor'>
  ): Promise<IngestExtractPhase>;
  /** Both halves, then completion unless `skipComplete`. The inline path. */
  run(env: IngestPipelineEnv, ctx: IngestContext): Promise<TwitterIngestPipelineResult>;
}

interface TimelineSpec<Post> {
  label: string;
  tool: string;
  handles(payload: unknown): string[];
  listings(payload: unknown): Array<{ account: string; posts: Post[] }>;
  timestamp(post: Post): number | null | 'undated';
  sourceFor(account: string): string;
  itemCountKey?: string;
  accountExtractors: AccountFeatureExtractor[];
  pairExtractors: PairFeatureExtractor[];
}

function timelineAdapter<Post>(
  platform: Exclude<DetectedPlatform, 'twitter'>,
  spec: TimelineSpec<Post>
): PlatformAdapter {
  return {
    handles: (payload, run) => timelineHandles(payload, spec, platform === 'reddit' && Boolean(run)),
    archive: (env, ctx) => archiveTimelineIngest(env, ctx, platform, spec),
    extract: (env, ctx) => extractTimelineIngest(env, ctx, spec, platform),
    run: (env, ctx) => runTimelineIngest(env, ctx, platform, spec),
  };
}

function mastodonSource(account: string): string {
  const at = account.lastIndexOf('@');
  if (at > 0 && account.slice(at + 1).toLowerCase() === 'mastodon.social') {
    return `https://mastodon.social/@${account.slice(0, at)}`;
  }
  return `apify-mastodon:${account}`;
}

// Order matches the existing mixed-upload pipeline order.
export const APIFY_PLATFORM_ADAPTERS: Record<DetectedPlatform, PlatformAdapter> = {
  twitter: {
    handles: (payload, run) => apifyTwitterIngestHandles(payload, Boolean(run)),
    archive: archiveTwitterIngest,
    extract: extractTwitterIngest,
    run: runTwitterIngestPipeline,
  },
  instagram: timelineAdapter('instagram', {
    label: 'Instagram',
    tool: 'apify-instagram-timeline',
    handles: extractInstagramHandles,
    listings: aggregateInstagramPostsByAccount,
    timestamp(post) {
      const raw = post.timestamp ?? post.createdAt ?? post.createTimeISO;
      return typeof raw === 'number' ? (raw > 1e12 ? raw : raw * 1000) : Date.parse(String(raw ?? ''));
    },
    sourceFor: (account) => `https://www.instagram.com/${account}/`,
    accountExtractors: extractors.INSTAGRAM_ACCOUNT_EXTRACTORS,
    pairExtractors: extractors.INSTAGRAM_PAIR_EXTRACTORS,
  }),
  reddit: timelineAdapter('reddit', {
    label: 'Reddit',
    tool: 'apify-reddit-listing',
    handles: extractRedditHandles,
    listings: (payload) => aggregateRedditByAccount(payload)
      .map(({ account, children }) => ({ account, posts: children })),
    timestamp: (child) => child.data.created_utc * 1000,
    sourceFor: (account) => `https://www.reddit.com/user/${account}/`,
    itemCountKey: 'item_count',
    accountExtractors: extractors.REDDIT_ACCOUNT_EXTRACTORS,
    pairExtractors: extractors.REDDIT_PAIR_EXTRACTORS,
  }),
  bluesky: timelineAdapter('bluesky', {
    label: 'Bluesky',
    tool: 'apify-bluesky-timeline',
    handles: extractBlueskyHandles,
    listings: aggregateBlueskyByAccount,
    timestamp: (post) => parseTimestamp(post.createdAt),
    sourceFor: (account) => `https://bsky.app/profile/${account}`,
    accountExtractors: extractors.BLUESKY_ACCOUNT_EXTRACTORS,
    pairExtractors: extractors.BLUESKY_PAIR_EXTRACTORS,
  }),
  mastodon: timelineAdapter('mastodon', {
    label: 'Mastodon',
    tool: 'apify-mastodon-timeline',
    handles: extractMastodonHandles,
    listings: aggregateMastodonByAccount,
    timestamp: (post) => parseTimestamp(post.createdAt),
    sourceFor: mastodonSource,
    accountExtractors: extractors.MASTODON_ACCOUNT_EXTRACTORS,
    pairExtractors: extractors.MASTODON_PAIR_EXTRACTORS,
  }),
  tiktok: timelineAdapter('tiktok', {
    label: 'TikTok',
    tool: 'apify-tiktok-timeline',
    handles: extractTikTokHandles,
    listings: aggregateTikTokByAccount,
    timestamp: (post) => parseTimestamp(post.createdAt),
    sourceFor: (account) => `https://www.tiktok.com/@${account}`,
    accountExtractors: extractors.TIKTOK_ACCOUNT_EXTRACTORS,
    pairExtractors: extractors.TIKTOK_PAIR_EXTRACTORS,
  }),
  youtube: timelineAdapter('youtube', {
    label: 'YouTube',
    tool: 'apify-youtube-timeline',
    handles: extractYouTubeHandles,
    listings: aggregateYouTubeByAccount,
    timestamp: (post) => post.createdAt ? parseTimestamp(post.createdAt) : 'undated',
    sourceFor: (account) => /^UC[\w-]{22}$/.test(account)
      ? `https://www.youtube.com/channel/${account}` : `https://www.youtube.com/@${account}`,
    accountExtractors: extractors.YOUTUBE_ACCOUNT_EXTRACTORS,
    pairExtractors: extractors.YOUTUBE_PAIR_EXTRACTORS,
  }),
  facebook: timelineAdapter('facebook', {
    label: 'Facebook',
    tool: 'apify-facebook-timeline',
    handles: extractFacebookHandles,
    listings: aggregateFacebookByAccount,
    timestamp: (post) => parseTimestamp(post.createdAt),
    sourceFor: (account) => `https://www.facebook.com/${encodeURIComponent(account)}`,
    accountExtractors: extractors.FACEBOOK_ACCOUNT_EXTRACTORS,
    pairExtractors: extractors.FACEBOOK_PAIR_EXTRACTORS,
  }),
};

export const APIFY_PLATFORMS = Object.keys(APIFY_PLATFORM_ADAPTERS) as DetectedPlatform[];

export function platformBatches(split: SplitApifyPayload) {
  return APIFY_PLATFORMS
    .filter((platform) => split[platform].length > 0)
    .map((platform) => ({ adapter: APIFY_PLATFORM_ADAPTERS[platform], payload: split[platform] }));
}

async function runTimelineIngest<Post>(
  env: IngestPipelineEnv,
  ctx: IngestContext,
  platform: Exclude<DetectedPlatform, 'twitter'>,
  spec: TimelineSpec<Post>
): Promise<TwitterIngestPipelineResult> {
  const archived = await archiveTimelineIngest(env, ctx, platform, spec);
  const extracted = await extractTimelineIngest(env, ctx, spec, platform);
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

async function archiveTimelineIngest<Post>(
  env: IngestPipelineEnv,
  ctx: IngestContext,
  platform: Exclude<DetectedPlatform, 'twitter'>,
  spec: TimelineSpec<Post>
): Promise<IngestArchivePhase> {
  const now = ctx.now ?? new Date().toISOString();
  const handles = timelineHandles(ctx.payload, spec, platform === 'reddit' && Boolean(ctx.apifyRun));
  const archiveEnv = {
    ARCHIVE: env.archive as R2Bucket,
    manifestDatabase: env.db,
    expectedAccessTokenHash: ctx.expectedAccessTokenHash,
    runningIngestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
    MANIFEST_COORDINATOR: env.manifestCoordinator,
    appendKeys: ctx.appendKeys,
  };
  const encKey = ctx.encKey ?? null;
  const manifest = manifestStoreFor(archiveEnv, ctx.investigationId, encKey);
  await manifest.append({
    hash: ctx.rawHash,
    source: ctx.apifyRun ? 'apify-completed-run' : `apify-${platform}`,
    collectedAt: now,
    investigationId: ctx.investigationId,
    collectionMethod: ctx.apifyRun
      ? { tool: 'apify-run-import', version: '1', platform, config: { ...ctx.apifyRun, retrieved_at: now } }
      : { tool: 'apify', version: '1', platform },
    mimeType: 'application/json',
    status: 'present',
  });

  const meta = await env.db.prepare('SELECT metadata_json FROM investigations WHERE id = ?')
    .bind(ctx.investigationId).first<{ metadata_json: string | null }>();
  const metadataPlain = await readTextCell(meta?.metadata_json ?? null, {
    key: encKey,
    investigationId: ctx.investigationId,
    column: 'investigations.metadata_json',
  });
  const timeBounds = ctx.apifyRun?.time_bounds ?? parseInvestigationMetadata(metadataPlain).time_bounds;
  const startMs = Date.parse(timeBounds?.start ?? '');
  const endMs = Date.parse(timeBounds?.end ?? '');
  let listings = spec.listings(ctx.payload);
  if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
    listings = listings.map(({ account, posts }) => ({
      account,
      posts: posts.filter((post) => {
        const ms = spec.timestamp(post);
        return ms === 'undated' || (ms !== null && ms >= startMs && ms <= endMs);
      }),
    })).filter(({ posts }) => posts.length > 0);
  }

  const timelineArchive = await archiveAccountTimelines(archiveEnv, {
    investigationId: ctx.investigationId,
    encKey,
    timelines: listings.map(({ account, posts }) => ({ account, tweets: posts })),
    collectedAt: now,
    timeBounds,
    tool: spec.tool,
    platform,
    sourceFor: spec.sourceFor,
    itemCountKey: spec.itemCountKey ?? 'post_count',
    partial: Boolean(ctx.apifyRun),
  });
  const profileHashes: string[] = [];
  if (platform === 'reddit' && ctx.apifyRun) {
    const archive = ingestArchiveStoreFor(env.archive as R2Bucket, ctx.investigationId, encKey,
      env.db, ctx.expectedAccessTokenHash, archiveEnv.runningIngestJobId);
    for (const { account, profile } of redditProfiles(ctx.payload)) {
      const tool = 'apify-reddit-profile';
      const source = `https://www.reddit.com/user/${account}/`;
      const mimeType = 'application/json';
      const hash = await putOnce(archive, manifest, { tool, source },
        new TextEncoder().encode(JSON.stringify(profile)), { mimeType, extension: 'json' });
      await manifest.append({
        hash, account, source, mimeType, status: 'present', collectedAt: now,
        investigationId: ctx.investigationId, collectionMethod: { tool, platform, version: '1' },
      });
      profileHashes.push(hash);
    }
  }
  const seedsRegistered = ctx.apifyRun ? 0 : await registerIngestSeeds(env.db, handles, {
    investigationId: ctx.investigationId,
    platform,
    basisStatement: `Uploaded via Apify ${spec.label} ingest`,
    now,
    encKey: ctx.encKey,
    expectedAccessTokenHash: ctx.expectedAccessTokenHash,
    runningIngestJobId: archiveEnv.runningIngestJobId,
  });
  const applied = await manifest.appliedHashes();
  const manifestHashes = applied ? applied.filter((hash) => hash !== ctx.rawHash) : [...timelineArchive.manifestHashes, ...profileHashes];
  if (ctx.jobExecutor) {
    await recordWorkflowManifestHashes(
      env.db, ctx.jobId, { investigationId: ctx.investigationId, containerName: ctx.jobExecutor }, manifestHashes
    );
  } else {
    await env.db.prepare('UPDATE ingest_jobs SET manifest_hashes = ? WHERE job_id = ?')
      .bind(JSON.stringify(manifestHashes), ctx.jobId).run();
  }

  return {
    tweetsProcessed: listings.reduce((count, { posts }) => count + posts.length, 0),
    uniqueAccounts: handles.length,
    artifactsCreated: timelineArchive.artifactsCreated + profileHashes.length,
    seedsRegistered,
    manifestHashes,
  };
}

async function extractTimelineIngest<Post>(
  env: IngestPipelineEnv,
  ctx: IngestContext,
  spec: TimelineSpec<Post>,
  platform: DetectedPlatform,
): Promise<IngestExtractPhase> {
  const handles = timelineHandles(ctx.payload, spec, platform === 'reddit' && Boolean(ctx.apifyRun));
  const encKey = ctx.encKey ?? null;
  const runnerEnv = { DB: env.db, ARCHIVE: env.archive as R2Bucket };
  const accountRuns = await runAccountExtractors(runnerEnv, {
    investigationId: ctx.investigationId,
    ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
    stepKey: ctx.stepKey,
    extractors: spec.accountExtractors,
    accountFilter: handles.length > 0 ? handles : undefined,
    encKey,
  });
  const pairExtractorsSkipped = handles.length < 2;
  const pairRuns = pairExtractorsSkipped ? [] : await runPairExtractors(runnerEnv, {
    investigationId: ctx.investigationId,
    ingestJobId: ctx.requireRunningJob ? ctx.jobId : undefined,
    stepKey: ctx.stepKey,
    extractors: spec.pairExtractors,
    accountFilter: handles,
    encKey,
  });
  return {
    extractorsRan: true,
    accountExtractorRuns: accountRuns,
    pairExtractorRuns: pairRuns,
    pairExtractorsSkipped,
    pairExtractorsSkippedReason: pairExtractorsSkipped
      ? `Pair extractors require at least 2 accounts; got ${handles.length}`
      : undefined,
  };
}

function redditProfiles(payload: unknown) {
  return flattenPayloadItems(payload).flatMap((row) =>
    isRecord(row) && typeof row.account === 'string' && isRecord(row.importedRedditProfile)
      ? [{ account: row.account, profile: row.importedRedditProfile }] : []);
}

function timelineHandles<Post>(payload: unknown, spec: TimelineSpec<Post>, includeProfiles: boolean) {
  const handles = spec.handles(payload);
  return includeProfiles
    ? [...new Set([...handles, ...redditProfiles(payload).map(({ account }) => account)])].sort()
    : handles;
}
