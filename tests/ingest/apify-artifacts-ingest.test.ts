import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { env } from '../helpers/test-env';
import worker from '../../implementation/workers/index';
import { decodeImageBytesToRgba, fetchUrlImageFeatures } from '../../implementation/collection/image-decode';
import { parseApifyTwitterItems } from '../../implementation/ingest/apify-twitter-parser';
import { aggregateParsedTweetsByAccount } from '../../implementation/ingest/apify-timeline';
import {
  aggregateProfilesFromParsedTweets,
  archiveAccountProfiles,
} from '../../implementation/ingest/apify-profile';
import {
  archivePostedImageCorpora,
  buildPostedImageCorporaFromTimelines,
  enrichPostedImageCorpora,
} from '../../implementation/ingest/apify-media-corpus';
import { TwitterAccountMetadataExtractor } from '../../implementation/extractors/account-metadata/twitter';
import { PostedImageCorpusExtractor } from '../../implementation/extractors/visual/posted-image-corpus-extractor';
import { CreationDateClusterExtractor } from '../../implementation/extractors/account-metadata/creation-date-pair';
import { runAccountExtractors } from '../../implementation/extractors/runner';
import { runPairExtractors } from '../../implementation/extractors/pair-runner';
import { ACCOUNT_METADATA_PAIR_EXTRACTORS } from '../../implementation/extractors/account-metadata';
import { createInvestigation, addSeedAccount } from '../helpers/db';
import { testDb } from '../helpers/test-env';
import { probeFixtureAvailable, probeFixturePath } from '../helpers/fixtures';

describe('Apify profile and media corpus ingest', () => {
  const fixturePng = Uint8Array.from(atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6FDAAAAASUVORK5CYII='
  ), (character) => character.charCodeAt(0));
  const imageUrl = 'https://pbs.twimg.com/media/fixture.png';

  it('reports an unavailable decoder and still fingerprints downloaded bytes', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(fixturePng)));
    try {
      await expect(decodeImageBytesToRgba(fixturePng))
        .rejects.toMatchObject({ name: 'ImageDecoderUnavailableError' });
      expect(await fetchUrlImageFeatures(imageUrl)).toMatchObject({
        decodeStatus: 'unavailable',
        dhash: null,
        phash: null,
        paletteHist: null,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('counts only images still needing enrichment after the fetch cap', async () => {
    const hashes = Array.from({ length: 14 }, (_, i) => ({
      url: `${imageUrl}?image=${i}`,
      tweet_id: String(i),
    }));
    const download = vi.fn(async () => new Response(fixturePng));
    vi.stubGlobal('createImageBitmap', undefined);
    vi.stubGlobal('fetch', download);
    try {
      const { imageDecodeCoverage } = await enrichPostedImageCorpora([{
        account: 'alice_synth',
        hashes: [
          ...hashes,
          { url: imageUrl, tweet_id: '14', dhash: '1', phash: '2', sha256: '3' },
        ],
      }]);
      expect(download).toHaveBeenCalledTimes(12);
      expect(imageDecodeCoverage).toMatchObject({ fetch_attempts: 12, skipped_by_cap: 2 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('records the image null rates in the extractor run for an upload', async () => {
    const investigationId = `image-decode-coverage-${crypto.randomUUID()}`;
    const db = testDb();
    const { accessToken } = await createInvestigation(db, { id: investigationId });
    vi.stubGlobal('createImageBitmap', undefined);
    const download = vi.fn(async () => new Response(fixturePng));
    vi.stubGlobal('fetch', download);
    try {
      const response = await worker.fetch(
        new Request(`http://localhost/investigations/${investigationId}/ingest/apify-twitter`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify([{
            type: 'tweet',
            id: '101',
            url: 'https://x.com/alice_synth/status/101',
            author: { userName: 'alice_synth' },
            createdAt: '2026-01-01T12:00:00.000Z',
            text: 'Synthetic image post',
            media: [{ media_url_https: imageUrl }],
          }]),
        }),
        env
      );
      expect(response.status).toBe(200);
      expect(download).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }

    const row = await db.prepare(
      "SELECT configuration_json FROM extractor_runs WHERE investigation_id = ? AND extractor_name = 'posted_image_corpus'"
    ).bind(investigationId).first<{ configuration_json: string }>();
    expect(JSON.parse(row!.configuration_json)).toMatchObject({
      image_decode: {
        fetch_attempts: 1,
        skipped_by_cap: 0,
        downloaded: 1,
        decoder_unavailable: 1,
        decode_failed: 0,
        dhash_null_rate: 1,
        phash_null_rate: 1,
        posted_downloaded: 1,
        posted_palette_null_rate: 1,
      },
    });
  });

  // Reads the uncommitted twitter_scrapes/ probe corpus; skips visibly in CI
  // where the fixture is absent (see helpers/fixtures.ts, #46).
  it.skipIf(!probeFixtureAvailable())(
    'archives profiles and posted-image corpora from tweet scrapes',
    async () => {
      const investigationId = `apify-artifacts-${Date.now()}`;
      await createInvestigation(testDb(), { id: investigationId });

      const data = JSON.parse(readFileSync(probeFixturePath(), 'utf8'));
      const parsed = parseApifyTwitterItems(data);
      const timelines = aggregateParsedTweetsByAccount(parsed);
      const profiles = aggregateProfilesFromParsedTweets(parsed);
      const corpora = buildPostedImageCorporaFromTimelines(timelines);

      expect(profiles.length).toBeGreaterThan(0);
      expect(corpora.length).toBeGreaterThan(0);

      const collectedAt = new Date().toISOString();
      await archiveAccountProfiles(
        { ARCHIVE: env.ARCHIVE },
        { investigationId, profiles, collectedAt }
      );
      await archivePostedImageCorpora(
        { ARCHIVE: env.ARCHIVE },
        { investigationId, corpora, collectedAt }
      );

      for (const handle of profiles.map(p => p.account)) {
        await addSeedAccount(testDb(), {
          investigationId,
          platform: 'twitter',
          account: handle,
        });
      }

      const metadataRuns = await runAccountExtractors(
        { DB: testDb(), ARCHIVE: env.ARCHIVE },
        {
          investigationId,
          extractors: [
            new TwitterAccountMetadataExtractor(),
            new PostedImageCorpusExtractor(),
          ],
          accountFilter: profiles.map(p => p.account),
        }
      );
      expect(metadataRuns[0].outputFeatureCount).toBeGreaterThan(10);
      expect(metadataRuns[1].outputFeatureCount).toBeGreaterThan(0);

      const profile = profiles[0];
      const bytes = new TextEncoder().encode(JSON.stringify(profile.profile));
      const features = new TwitterAccountMetadataExtractor().extract({
        bytes,
        entry: {
          hash: '0'.repeat(64),
          source: `https://x.com/${profile.account}/profile`,
          collectedAt,
          collectionMethod: { tool: 'apify-twitter-profile', version: '1' },
          investigationId,
          account: profile.account,
          status: 'present',
        },
      });
      expect(features.some(f => f.name === 'creation_date')).toBe(true);
      expect(features.some(f => f.name === 'username')).toBe(true);

      if (profiles.length >= 2) {
        const pairRuns = await runPairExtractors(
          { DB: testDb(), ARCHIVE: env.ARCHIVE },
          {
            investigationId,
            extractors: [new CreationDateClusterExtractor(), ...ACCOUNT_METADATA_PAIR_EXTRACTORS],
            accountFilter: profiles.map(p => p.account),
          }
        );
        expect(pairRuns.some(r => r.outputFeatureCount > 0)).toBe(true);
      }
    }
  );
});
