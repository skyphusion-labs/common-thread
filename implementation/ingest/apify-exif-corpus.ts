/**
 * EXIF corpus building and archiving for Apify Twitter ingest (§4.7.1).
 */

import { putOnce } from './put-once';
import { ingestArchiveStoreFor, manifestStoreFor, type ArchiveManifestBinding } from './manifest-env';
import type { ParsedExif } from '../extractors/visual/exif-parser';

export const APIFY_TWITTER_EXIF_CORPUS_TOOL = 'apify-twitter-exif-corpus';
export const EXIF_CORPUS_MIME = 'application/x-exif-corpus';

export interface ExifCorpusImageEntry {
  url: string;
  tweet_id?: string;
  exif: ParsedExif | null;
}

export interface AccountExifCorpus {
  account: string;
  /** Which image set this corpus holds. Part of the entry identity (#379, K1). Default posted. */
  imageType?: 'posted' | 'profile' | 'banner';
  images: ExifCorpusImageEntry[];
}

export interface ArchiveExifCorporaResult {
  manifestHashes: string[];
  artifactsCreated: number;
}

export async function archiveExifCorpora(
  env: ArchiveManifestBinding,
  options: {
    investigationId: string;
    encKey?: CryptoKey | null;
    corpora: AccountExifCorpus[];
    collectedAt: string;
    toolVersion?: string;
  }
): Promise<ArchiveExifCorporaResult> {
  const archive = ingestArchiveStoreFor(
    env.ARCHIVE, options.investigationId, options.encKey, env.manifestDatabase,
    env.expectedAccessTokenHash, env.runningIngestJobId
  );
  const manifest = manifestStoreFor(env, options.investigationId, options.encKey);
  const toolVersion = options.toolVersion ?? '1';
  const manifestHashes: string[] = [];

  for (const { account, images, imageType } of options.corpora) {
    if (images.length === 0) continue;
    const resolvedType = imageType ?? 'posted';

    const body = { images };
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const hash = await putOnce(
      archive, manifest,
      { tool: APIFY_TWITTER_EXIF_CORPUS_TOOL, source: `https://x.com/${account}/media`, imageType: resolvedType },
      bytes, { mimeType: EXIF_CORPUS_MIME, extension: 'json' }
    );

    await manifest.append({
      hash,
      account,
      source: `https://x.com/${account}/media`,
      collectedAt: options.collectedAt,
      investigationId: options.investigationId,
      collectionMethod: {
        tool: APIFY_TWITTER_EXIF_CORPUS_TOOL,
        version: toolVersion,
        platform: 'twitter',
        config: { image_count: images.length },
      },
      mimeType: EXIF_CORPUS_MIME,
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
