import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { env } from '../helpers/test-env';
import worker from '../../implementation/workers/index';
import { sha256 } from '../../implementation/archive/hash';
import { ManifestStore } from '../../implementation/archive/manifest';
import { pathForHash } from '../../implementation/archive/paths';
import { fetchUrlImageFeatures } from '../../implementation/collection/image-decode';
import { readImageDimensions } from '../../implementation/collection/image-dimensions';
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
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC'
  ), (character) => character.charCodeAt(0));
  const imageUrl = 'https://pbs.twimg.com/media/fixture.png';

  it('reads JPEG frame dimensions and rejects a truncated scan header', () => {
    const header = new Uint8Array([
      0xff, 0xd8,
      0xff, 0xc0, 0, 11, 8, 0, 2, 0, 3, 1, 1, 0x11, 0,
      0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0,
    ]);
    expect(readImageDimensions(header)).toEqual({ width: 3, height: 2 });
    expect(readImageDimensions(header.slice(0, -1))).toBeNull();
  });

  it('computes pHash when fetching a normal PNG', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(fixturePng)));
    try {
      expect(await fetchUrlImageFeatures(imageUrl)).toMatchObject({
        decodeStatus: 'decoded',
        phash: expect.stringMatching(/^v2:[0-9a-f]{16}$/),
        sha256: await sha256(fixturePng),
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

  it('archives image fingerprints and records coverage for accepted and declined images', async () => {
    const investigationId = `image-decode-coverage-${crypto.randomUUID()}`;
    const db = testDb();
    const { accessToken } = await createInvestigation(db, { id: investigationId });
    const declinedUrl = 'https://pbs.twimg.com/media/truncated.png';
    const truncated = fixturePng.subarray(0, -2);
    const download = vi.fn(async (url: string) =>
      new Response(url === declinedUrl ? truncated : fixturePng)
    );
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
            media: [{ media_url_https: imageUrl }, { media_url_https: declinedUrl }],
          }]),
        }),
        env
      );
      expect(response.status).toBe(200);
      expect(download).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }

    const manifest = new ManifestStore({ bucket: env.ARCHIVE, investigationId });
    const entries = await manifest.list();
    const imageCorpus = entries.find(entry => entry.mimeType === 'application/x-image-hash-corpus');
    expect(imageCorpus).toBeDefined();
    const artifact = await env.ARCHIVE.get(pathForHash(imageCorpus!.hash, 'json'));
    expect(artifact).not.toBeNull();
    expect(JSON.parse(await artifact!.text())).toEqual({
      hashes: [
        {
          url: imageUrl,
          tweet_id: '101',
          sha256: await sha256(fixturePng),
          dhash: expect.stringMatching(/^[0-9a-f]{16}$/),
          phash: expect.stringMatching(/^v2:[0-9a-f]{16}$/),
        },
        { url: declinedUrl, tweet_id: '101', sha256: await sha256(truncated) },
      ],
    });

    const row = await db.prepare(
      "SELECT configuration_json FROM extractor_runs WHERE investigation_id = ? AND extractor_name = 'posted_image_corpus'"
    ).bind(investigationId).first<{ configuration_json: string }>();
    expect(JSON.parse(row!.configuration_json)).toMatchObject({
      image_decode: {
        fetch_attempts: 2,
        skipped_by_cap: 0,
        downloaded: 2,
        decoder_unavailable: 0,
        decode_failed: 1,
        dhash_null_rate: 0.5,
        phash_null_rate: 0.5,
        posted_downloaded: 2,
        posted_palette_null_rate: 0.5,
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
