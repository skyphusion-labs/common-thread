import { describe, expect, it } from 'vitest';
import { ImageHashExtractor } from '../../implementation/extractors/visual/image-hash-extractor';
import {
  FIXED_POINT_PHASH_PREFIX,
  fixedPointPhash,
} from '../../implementation/extractors/visual/fixed-point-phash';
import { PostedImageCorpusExtractor } from '../../implementation/extractors/visual/posted-image-corpus-extractor';
import { ProfileImageOverlapExtractor } from '../../implementation/extractors/visual/profile-image-overlap';
import { BannerImageOverlapExtractor } from '../../implementation/extractors/visual/banner-image-overlap';
import { PostedImageOverlapExtractor } from '../../implementation/extractors/visual/posted-image-overlap';
import type { AccountFeatureMap } from '../../implementation/extractors/pair-types';
import {
  buildBannerImageCorporaFromProfiles,
  buildProfileImageCorporaFromProfiles,
} from '../../implementation/ingest/apify-media-corpus';
import { TWITTER_PAIR_EXTRACTORS } from '../../implementation/ingest/twitter-extractors';

describe('profile and banner image corpus wiring (§4.5.1, §4.5.2)', () => {
  it('builds profile and banner corpora from Apify profile snapshots', () => {
    const profiles = [
      {
        account: 'alice',
        profile: {
          profile_image_url_https: 'https://pbs.twimg.com/profile_images/alice.jpg',
          profile_banner_url: 'https://pbs.twimg.com/profile_banners/alice.jpg',
        },
      },
      {
        account: 'bob',
        profile: {
          profilePicture: 'https://pbs.twimg.com/profile_images/bob.jpg',
          coverPicture: 'https://pbs.twimg.com/profile_banners/bob.jpg',
        },
      },
    ];

    const profileCorpora = buildProfileImageCorporaFromProfiles(profiles);
    const bannerCorpora = buildBannerImageCorporaFromProfiles(profiles);

    expect(profileCorpora).toHaveLength(2);
    expect(profileCorpora[0].imageType).toBe('profile');
    expect(bannerCorpora).toHaveLength(2);
    expect(bannerCorpora[0].imageType).toBe('banner');
  });

  it.each(['fedcba9876543210', 'v2:fedcba9876543210'])(
    'preserves the pHash version in profile corpus features (%s)',
    (phash) => {
      const extractor = new PostedImageCorpusExtractor();
      const features = extractor.extract({
        bytes: new TextEncoder().encode(
          JSON.stringify({
            hashes: [
              {
                url: 'https://pbs.twimg.com/profile_images/shared.jpg',
                dhash: 'abcdef0123456789',
                phash,
                sha256: 'a'.repeat(64),
              },
            ],
          })
        ),
        entry: {
          hash: 'b'.repeat(64),
          source: 'https://x.com/alice/photo',
          collectedAt: '2026-01-01T00:00:00.000Z',
          collectionMethod: { tool: 'apify-twitter-profile-image-corpus', version: '1' },
          investigationId: 'inv',
          account: 'alice',
          mimeType: 'application/x-image-hash-corpus',
          platformMetadata: { imageType: 'profile' },
          status: 'present',
        },
      });

      const byName = Object.fromEntries(features.map((f) => [f.name, f]));
      expect(byName.profile_image_sha256.value).toEqual({ kind: 'text', value: 'a'.repeat(64) });
      expect(byName.profile_image_dhash.value).toEqual({ kind: 'text', value: 'abcdef0123456789' });
      expect(byName.profile_image_phash.value).toEqual({ kind: 'text', value: phash });
      expect(byName.profile_image_dhash_set).toBeDefined();
      expect(byName.profile_image_phash_set).toBeDefined();
    }
  );

  it.each([
    ['profile', new ProfileImageOverlapExtractor()],
    ['banner', new BannerImageOverlapExtractor()],
    ['posted', new PostedImageOverlapExtractor()],
  ] as const)('keeps %s pHash comparisons within a version', (type, extractor) => {
    const features = (phash: string): AccountFeatureMap => new Map([
      [`${type}_image_sha256`, { kind: 'text', value: 'a'.repeat(64) }],
      [`${type}_image_phash`, { kind: 'text', value: phash }],
      [`${type}_image_phash_set`, { kind: 'json', value: [phash] }],
      [`${type}_image_dhash_set`, { kind: 'json', value: [] }],
    ]);
    const oldHash = features('fedcba9876543210');
    const newHash = features('v2:fedcba9876543210');
    const names = (a: AccountFeatureMap, b: AccountFeatureMap) =>
      extractor.extract('alice', 'bob', a, b).map((feature) => feature.name);
    const comparison = type === 'posted' ? 'exact_match_count' : 'hamming_distance';
    const name = `${type}_image_phash_${comparison}`;
    expect(names(oldHash, oldHash)).toContain(name);
    expect(names(newHash, newHash)).toContain(name);
    expect(names(oldHash, newHash)).not.toContain(name);
    expect(names(newHash, oldHash)).not.toContain(name);
  });

  it('runs profile overlap when corpus scalar features are present', () => {
    const sharedSha = 'c'.repeat(64);
    const sharedDhash = '1111222233334444';
    const sharedPhash = 'aaaabbbbccccdddd';
    const featuresA = new Map([
      ['profile_image_sha256', { kind: 'text' as const, value: sharedSha }],
      ['profile_image_dhash', { kind: 'text' as const, value: sharedDhash }],
      ['profile_image_phash', { kind: 'text' as const, value: sharedPhash }],
    ]);
    const featuresB = new Map([
      ['profile_image_sha256', { kind: 'text' as const, value: sharedSha }],
      ['profile_image_dhash', { kind: 'text' as const, value: sharedDhash }],
      ['profile_image_phash', { kind: 'text' as const, value: sharedPhash }],
    ]);

    const pairFeatures = new ProfileImageOverlapExtractor().extract(
      'alice',
      'bob',
      featuresA,
      featuresB
    );
    const byName = Object.fromEntries(pairFeatures.map((f) => [f.name, f]));

    expect(byName.profile_image_byte_equality.value).toEqual({ kind: 'numeric', value: 1 });
    expect(byName.profile_image_hamming_distance.value).toEqual({ kind: 'numeric', value: 0 });
    expect(byName.profile_image_match_band.value).toEqual({ kind: 'text', value: 'near_identical' });
    expect(byName.profile_image_phash_hamming_distance.value).toEqual({ kind: 'numeric', value: 0 });
    expect(byName.profile_image_phash_match_band.value).toEqual({
      kind: 'text',
      value: 'near_identical',
    });
  });

  it('runs banner overlap when corpus scalar features are present', () => {
    const sharedSha = 'd'.repeat(64);
    const featuresA = new Map([
      ['banner_image_sha256', { kind: 'text' as const, value: sharedSha }],
    ]);
    const featuresB = new Map([
      ['banner_image_sha256', { kind: 'text' as const, value: sharedSha }],
    ]);

    const pairFeatures = new BannerImageOverlapExtractor().extract(
      'alice',
      'bob',
      featuresA,
      featuresB
    );

    expect(pairFeatures.some((f) => f.name === 'banner_image_byte_equality')).toBe(true);
  });

  it('includes exif overlap on the default Twitter pair path (#119)', () => {
    expect(
      TWITTER_PAIR_EXTRACTORS.some((e) => e.name === 'exif_overlap_metadata_leakage')
    ).toBe(true);
  });
});

describe('image hash extractor pHash version', () => {
  const width = 9;
  const height = 8;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i * 7) % 256;
    rgba[i + 1] = (i * 13) % 256;
    rgba[i + 2] = (i * 29) % 256;
    rgba[i + 3] = 255;
  }
  const entry = {
    hash: 'e'.repeat(64),
    source: 'https://pbs.twimg.com/profile_images/alice.png',
    collectedAt: '2026-01-01T00:00:00.000Z',
    collectionMethod: { tool: 'twitter-profile-image', version: '1' },
    investigationId: 'inv',
    account: 'alice',
    mimeType: 'application/x-rgba8',
    platformMetadata: { width, height, imageType: 'profile' },
    status: 'present',
  } as const;

  it('emits a v2 fixed-point pHash, not the floating-point one', () => {
    const features = new ImageHashExtractor().extract({ bytes: rgba, entry: { ...entry } });
    const phash = features.find((f) => f.name === 'profile_image_phash');
    expect(phash?.value).toEqual({
      kind: 'text',
      value: FIXED_POINT_PHASH_PREFIX + fixedPointPhash(rgba, width, height),
    });
  });

  it('compares with a corpus pHash for the same image', () => {
    const own = new ImageHashExtractor().extract({ bytes: rgba, entry: { ...entry } });
    const ownMap: AccountFeatureMap = new Map(own.map((f) => [f.name, f.value]));
    const corpusPhash = FIXED_POINT_PHASH_PREFIX + fixedPointPhash(rgba, width, height);
    const corpusMap: AccountFeatureMap = new Map([
      ['profile_image_sha256', { kind: 'text', value: 'e'.repeat(64) }],
      ['profile_image_phash', { kind: 'text', value: corpusPhash }],
    ]);
    const pair = new ProfileImageOverlapExtractor().extract('alice', 'bob', ownMap, corpusMap);
    const distance = pair.find((f) => f.name === 'profile_image_phash_hamming_distance');
    expect(distance?.value).toEqual({ kind: 'numeric', value: 0 });
  });
});
