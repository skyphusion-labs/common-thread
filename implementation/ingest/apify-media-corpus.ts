/**
 * Posted-image corpus building for Apify Twitter ingest.
 *
 * Extracts media URLs from timeline tweets and archives a per-account
 * `application/x-image-hash-corpus` artifact. Fetch enrichment is
 * best-effort and host-allowlisted (#279): only Twitter CDN HTTPS URLs
 * are downloaded.
 */

import { putOnce } from './put-once';
import { mergeHistograms } from '../extractors/visual/color-palette';
import { ingestArchiveStoreFor, manifestStoreFor, type ArchiveManifestBinding } from './manifest-env';
import { fetchUrlImageFeatures } from '../collection/image-decode';
import { validateImageFetchUrl } from '../collection/safe-image-url';
import type { AccountExifCorpus } from './apify-exif-corpus';
import {
  buildColorPaletteCorpusFromHistogram,
  type AccountColorPaletteCorpus,
} from './apify-color-palette-corpus';
import type { AccountTimeline } from './apify-timeline';

export const APIFY_TWITTER_POSTED_IMAGE_CORPUS_TOOL = 'apify-twitter-posted-image-corpus';
export const APIFY_TWITTER_BANNER_IMAGE_CORPUS_TOOL = 'apify-twitter-banner-image-corpus';
export const POSTED_IMAGE_CORPUS_MIME = 'application/x-image-hash-corpus';

export interface PostedImageCorpusEntry {
  url: string;
  tweet_id?: string;
  dhash?: string;
  phash?: string;
  sha256?: string;
}

export interface AccountPostedImageCorpus {
  account: string;
  hashes: PostedImageCorpusEntry[];
  imageType?: 'posted' | 'profile' | 'banner';
}

/**
 * Collect unique posted media URLs from an account's tweets.
 */
export function buildPostedImageCorpusFromTweets(
  tweets: unknown[]
): PostedImageCorpusEntry[] {
  const seen = new Set<string>();
  const entries: PostedImageCorpusEntry[] = [];

  for (const tweet of tweets) {
    if (!tweet || typeof tweet !== 'object') continue;
    const obj = tweet as Record<string, unknown>;
    const tweetId =
      obj.id != null ? String(obj.id) : obj.id_str != null ? String(obj.id_str) : undefined;

    for (const url of mediaUrlsFromTweet(obj)) {
      const normalized = normalizeMediaUrl(url);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      entries.push({
        url: normalized,
        tweet_id: tweetId,
      });
    }
  }

  entries.sort((a, b) => a.url.localeCompare(b.url));
  return entries;
}

const MAX_DHASH_FETCHES_PER_ACCOUNT = 12;

export interface EnrichedImageCorporaResult {
  corpora: AccountPostedImageCorpus[];
  exifCorpora: AccountExifCorpus[];
  colorPaletteCorpora: AccountColorPaletteCorpus[];
  imageDecodeCoverage: ImageDecodeCoverage;
}

interface ImageDecodeCoverage {
  fetch_attempts: number;
  skipped_by_cap: number;
  downloaded: number;
  decoder_unavailable: number;
  decode_failed: number;
  dhash_null_rate: number | null;
  phash_null_rate: number | null;
  posted_downloaded: number;
  posted_palette_null_rate: number | null;
}

/**
 * Best-effort image fetch enrichment: dHash, content SHA-256, and EXIF
 * parsing share one fetch per URL. Failures are skipped per entry.
 */
export async function enrichPostedImageCorpora(
  corpora: AccountPostedImageCorpus[]
): Promise<EnrichedImageCorporaResult> {
  const out: AccountPostedImageCorpus[] = [];
  const exifCorpora: AccountExifCorpus[] = [];
  let fetchAttempts = 0;
  let skippedByCap = 0;
  let downloaded = 0;
  let decoderUnavailable = 0;
  let decodeFailed = 0;
  let dhashMissing = 0;
  let phashMissing = 0;
  let postedDownloaded = 0;
  let postedPaletteMissing = 0;
  const paletteState = new Map<
    string,
    { hist: Map<number, number>; imageCount: number; imageType: 'posted' | 'profile' | 'banner' }
  >();

  for (const corpus of corpora) {
    const hashes = [...corpus.hashes];
    const exifImages: AccountExifCorpus['images'] = [];
    let fetches = 0;
    const resolvedType = corpus.imageType ?? 'posted';

    for (const entry of hashes) {
      if (entry.dhash && entry.sha256 && entry.phash) continue;
      if (fetches >= MAX_DHASH_FETCHES_PER_ACCOUNT) {
        skippedByCap++;
        continue;
      }

      fetches++;
      fetchAttempts++;
      const features = await fetchUrlImageFeatures(entry.url);
      if (!features) continue;

      downloaded++;
      if (features.decodeStatus === 'unavailable') decoderUnavailable++;
      if (features.decodeStatus === 'failed') decodeFailed++;
      if (!features.dhash) dhashMissing++;
      if (!features.phash) phashMissing++;
      if (resolvedType === 'posted') {
        postedDownloaded++;
        if (!features.paletteHist?.size) postedPaletteMissing++;
      }

      if (features.dhash) entry.dhash = features.dhash;
      if (features.phash) entry.phash = features.phash;
      if (features.sha256) entry.sha256 = features.sha256;
      exifImages.push({
        url: entry.url,
        tweet_id: entry.tweet_id,
        exif: features.exif,
      });

      if (
        resolvedType === 'posted' &&
        features.paletteHist &&
        features.paletteHist.size > 0
      ) {
        const state = paletteState.get(corpus.account) ?? {
          hist: new Map<number, number>(),
          imageCount: 0,
          imageType: resolvedType,
        };
        state.hist = mergeHistograms(state.hist, features.paletteHist);
        state.imageCount += 1;
        paletteState.set(corpus.account, state);
      }
    }

    out.push({ account: corpus.account, hashes, imageType: corpus.imageType });
    if (exifImages.length > 0) {
      exifCorpora.push({ account: corpus.account, imageType: resolvedType, images: exifImages });
    }
  }

  const colorPaletteCorpora: AccountColorPaletteCorpus[] = [];
  for (const [account, state] of paletteState) {
    if (state.hist.size === 0) continue;
    colorPaletteCorpora.push(
      buildColorPaletteCorpusFromHistogram(
        account,
        state.imageCount,
        state.hist,
        state.imageType
      )
    );
  }

  return {
    corpora: out,
    exifCorpora,
    colorPaletteCorpora,
    imageDecodeCoverage: {
      fetch_attempts: fetchAttempts,
      skipped_by_cap: skippedByCap,
      downloaded,
      decoder_unavailable: decoderUnavailable,
      decode_failed: decodeFailed,
      dhash_null_rate: downloaded ? dhashMissing / downloaded : null,
      phash_null_rate: downloaded ? phashMissing / downloaded : null,
      posted_downloaded: postedDownloaded,
      posted_palette_null_rate: postedDownloaded ? postedPaletteMissing / postedDownloaded : null,
    },
  };
}

/** @deprecated Use enrichPostedImageCorpora */
export async function enrichPostedImageCorporaWithDhash(
  corpora: AccountPostedImageCorpus[]
): Promise<AccountPostedImageCorpus[]> {
  const { corpora: enriched } = await enrichPostedImageCorpora(corpora);
  return enriched;
}

export function buildPostedImageCorporaFromTimelines(
  timelines: AccountTimeline[]
): AccountPostedImageCorpus[] {
  const corpora: AccountPostedImageCorpus[] = [];
  for (const { account, tweets } of timelines) {
    const hashes = buildPostedImageCorpusFromTweets(tweets);
    if (hashes.length === 0) continue;
    corpora.push({ account, hashes });
  }
  return corpora;
}

export interface ProfileImageSource {
  account: string;
  profile: Record<string, unknown>;
}

/**
 * Build profile-image corpora from profile snapshots (one URL per account).
 */
export function buildProfileImageCorporaFromProfiles(
  profiles: ProfileImageSource[]
): AccountPostedImageCorpus[] {
  const corpora: AccountPostedImageCorpus[] = [];
  for (const { account, profile } of profiles) {
    const url = profileImageUrlFromSnapshot(profile);
    if (!url) continue;
    corpora.push({ account, hashes: [{ url }], imageType: 'profile' });
  }
  return corpora;
}

/**
 * Build banner-image corpora from profile snapshots (§4.5.2).
 */
export function buildBannerImageCorporaFromProfiles(
  profiles: ProfileImageSource[]
): AccountPostedImageCorpus[] {
  const corpora: AccountPostedImageCorpus[] = [];
  for (const { account, profile } of profiles) {
    const url = bannerImageUrlFromSnapshot(profile);
    if (!url) continue;
    corpora.push({ account, hashes: [{ url }], imageType: 'banner' });
  }
  return corpora;
}

function profileImageUrlFromSnapshot(profile: Record<string, unknown>): string | null {
  const url =
    (typeof profile.profilePicture === 'string' && profile.profilePicture) ||
    (typeof profile.profile_image_url === 'string' && profile.profile_image_url) ||
    (typeof profile.profile_image_url_https === 'string' &&
      profile.profile_image_url_https) ||
    null;
  return url ? normalizeMediaUrl(url) : null;
}

function bannerImageUrlFromSnapshot(profile: Record<string, unknown>): string | null {
  const url =
    (typeof profile.profileBannerUrl === 'string' && profile.profileBannerUrl) ||
    (typeof profile.profile_banner_url === 'string' && profile.profile_banner_url) ||
    (typeof profile.coverPicture === 'string' && profile.coverPicture) ||
    (typeof profile.banner_image_url === 'string' && profile.banner_image_url) ||
    null;
  return url ? normalizeMediaUrl(url) : null;
}

export interface ArchivePostedImageCorporaResult {
  manifestHashes: string[];
  artifactsCreated: number;
}

export async function archivePostedImageCorpora(
  env: ArchiveManifestBinding,
  options: {
    investigationId: string;
    encKey?: CryptoKey | null;
    corpora: AccountPostedImageCorpus[];
    collectedAt: string;
    toolVersion?: string;
  }
): Promise<ArchivePostedImageCorporaResult> {
  const archive = ingestArchiveStoreFor(
    env.ARCHIVE, options.investigationId, options.encKey, env.manifestDatabase,
    env.expectedAccessTokenHash, env.runningIngestJobId
  );
  const manifest = manifestStoreFor(env, options.investigationId, options.encKey);
  const toolVersion = options.toolVersion ?? '1';
  const manifestHashes: string[] = [];

  for (const { account, hashes, imageType } of options.corpora) {
    const body = { hashes };
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const resolvedType = imageType ?? 'posted';
    const tool =
      resolvedType === 'profile'
        ? 'apify-twitter-profile-image-corpus'
        : resolvedType === 'banner'
          ? APIFY_TWITTER_BANNER_IMAGE_CORPUS_TOOL
          : APIFY_TWITTER_POSTED_IMAGE_CORPUS_TOOL;
    const entrySource = `https://x.com/${account}/${
      resolvedType === 'profile' ? 'photo' : resolvedType === 'banner' ? 'header' : 'media'
    }`;
    const hash = await putOnce(
      archive, manifest,
      { tool, source: entrySource, imageType: resolvedType },
      bytes, { mimeType: POSTED_IMAGE_CORPUS_MIME, extension: 'json' }
    );

    await manifest.append({
      hash,
      account,
      source: `https://x.com/${account}/${
        resolvedType === 'profile' ? 'photo' : resolvedType === 'banner' ? 'header' : 'media'
      }`,
      collectedAt: options.collectedAt,
      investigationId: options.investigationId,
      collectionMethod: {
        tool,
        version: toolVersion,
        platform: 'twitter',
        config: { image_count: hashes.length },
      },
      mimeType: POSTED_IMAGE_CORPUS_MIME,
      platformMetadata: { imageType: resolvedType },
      status: 'present',
    } as never);

    manifestHashes.push(hash);
  }

  return {
    manifestHashes,
    artifactsCreated: manifestHashes.length,
  };
}

function mediaUrlsFromTweet(tweet: Record<string, unknown>): string[] {
  const urls: string[] = [];

  const media = tweet.media;
  if (Array.isArray(media)) {
    pushMediaUrls(urls, media);
  }

  const extended = tweet.extendedEntities;
  if (extended && typeof extended === 'object') {
    pushMediaUrls(urls, (extended as Record<string, unknown>).media);
  }

  const entities = tweet.entities;
  if (entities && typeof entities === 'object') {
    pushMediaUrls(urls, (entities as Record<string, unknown>).media);
  }

  const retweet = tweet.retweet ?? tweet.retweetedTweet ?? tweet.retweeted_status;
  if (retweet && typeof retweet === 'object') {
    urls.push(...mediaUrlsFromTweet(retweet as Record<string, unknown>));
  }

  return urls;
}

function pushMediaUrls(out: string[], value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    for (const key of ['media_url_https', 'mediaUrlHttps', 'url']) {
      const v = obj[key];
      if (typeof v === 'string' && v.length > 0) out.push(v);
    }
  }
}

export function normalizeMediaUrl(url: string): string | null {
  const validated = validateImageFetchUrl(url.trim());
  return 'url' in validated ? validated.url : null;
}
