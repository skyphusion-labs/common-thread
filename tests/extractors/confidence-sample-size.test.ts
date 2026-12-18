/**
 * Sample size caps stored feature confidence (paper section 6.4.1; #510).
 *
 * These tests build real features with the shared extractors, then read the
 * flags the account writer stores (storedConfidencesForAccountBatch).
 */

import { describe, expect, it } from 'vitest';
import {
  capConfidenceBySample,
  sampleContextFromFeatures,
  storedConfidencesForAccountBatch,
  STYLOMETRIC_TOKENS_MARGINAL,
  STYLOMETRIC_TOKENS_SUFFICIENT,
} from '../../implementation/extractors/confidence';
import { stylometricFeaturesFromPosts } from '../../implementation/extractors/stylometric/from-authored-posts';
import { temporalFeaturesFromTimestamps } from '../../implementation/extractors/temporal/from-timestamps';
import type { ExtractedFeature } from '../../implementation/extractors/types';

const WORDS = [
  'the', 'of', 'and', 'to', 'a', 'in', 'is', 'it', 'you', 'that',
  'river', 'stone', 'market', 'signal', 'window', 'garden', 'engine', 'paper',
];

/** A post of `n` words, varied by `seed` so posts differ. */
function post(n: number, seed: number): { text: string } {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(WORDS[(i * 7 + seed * 3) % WORDS.length]);
  return { text: out.join(' ') + '.' };
}

function flagsOf(features: ExtractedFeature[], category: string): string[] {
  const flags = storedConfidencesForAccountBatch(features);
  return features.flatMap((f, i) => (f.category === category ? [flags[i]] : []));
}

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1, 9, 0, 0);

describe('stylometric confidence inherits token count (#510)', () => {
  it('3 posts, 252 words: no stylometric feature is stored sufficient', () => {
    const features = stylometricFeaturesFromPosts([post(84, 1), post(84, 2), post(84, 3)]);
    const tokens = features.find((f) => f.name === 'token_count');
    expect(tokens?.value).toEqual({ kind: 'numeric', value: 252 });
    const flags = flagsOf(features, 'stylometric');
    expect(flags.length).toBeGreaterThan(10);
    expect(flags).not.toContain('sufficient');
  });

  it('a sample of about 1500 words is marginal at best', () => {
    const features = stylometricFeaturesFromPosts(
      Array.from({ length: 15 }, (_, i) => post(100, i))
    );
    const flags = flagsOf(features, 'stylometric');
    expect(flags).not.toContain('sufficient');
    expect(flags).toContain('marginal');
  });

  it('a large sample still stores sufficient', () => {
    const features = stylometricFeaturesFromPosts(
      Array.from({ length: 60 }, (_, i) => post(100, i))
    );
    const flags = flagsOf(features, 'stylometric');
    expect(flags).toContain('sufficient');
    expect(flags).not.toContain('insufficient');
  });

  it('the floors are the ones the paper reading names', () => {
    expect(STYLOMETRIC_TOKENS_MARGINAL).toBe(1000);
    expect(STYLOMETRIC_TOKENS_SUFFICIENT).toBe(3000);
  });

  it('an extractor-set sufficient flag is still capped', () => {
    const features: ExtractedFeature[] = [
      { category: 'stylometric', name: 'token_count', value: { kind: 'numeric', value: 100 } },
      {
        category: 'stylometric',
        name: 'distinctive_terms_top50',
        value: { kind: 'json', value: ['a', 'b', 'c', 'd', 'e', 'f'] },
        confidence: 'sufficient',
      },
    ];
    expect(storedConfidencesForAccountBatch(features)[1]).toBe('insufficient');
  });

  it('a batch with no token count is not capped', () => {
    const features: ExtractedFeature[] = [
      { category: 'stylometric', name: 'mean_word_length', value: { kind: 'numeric', value: 4 } },
    ];
    expect(storedConfidencesForAccountBatch(features)).toEqual(['sufficient']);
  });

  it('other categories are not capped by token count', () => {
    const ctx = sampleContextFromFeatures([
      { category: 'stylometric', name: 'token_count', value: { kind: 'numeric', value: 10 } },
    ]);
    expect(capConfidenceBySample('network', 'follower_count', 'sufficient', ctx)).toBe('sufficient');
  });

  it('a _recent feature uses the recent token count', () => {
    const features: ExtractedFeature[] = [
      { category: 'stylometric', name: 'token_count', value: { kind: 'numeric', value: 5000 } },
      { category: 'stylometric', name: 'token_count_recent', value: { kind: 'numeric', value: 300 } },
      { category: 'stylometric', name: 'mean_word_length', value: { kind: 'numeric', value: 4 } },
      { category: 'stylometric', name: 'mean_word_length_recent', value: { kind: 'numeric', value: 4 } },
    ];
    const flags = storedConfidencesForAccountBatch(features);
    expect(flags[2]).toBe('sufficient');
    expect(flags[3]).toBe('insufficient');
  });
});

describe('temporal confidence inherits post count and span (#510)', () => {
  it('29 posts over about 1 day: no temporal feature is stored sufficient', () => {
    const ts = Array.from({ length: 29 }, (_, i) => T0 + Math.round((i * 1.1 * DAY) / 29));
    const features = temporalFeaturesFromTimestamps(ts);
    const flags = flagsOf(features, 'temporal');
    expect(flags.length).toBeGreaterThan(10);
    expect(flags).not.toContain('sufficient');
  });

  it('5 posts over 60 days: no temporal feature is stored sufficient', () => {
    const ts = Array.from({ length: 5 }, (_, i) => T0 + i * 15 * DAY);
    const flags = flagsOf(temporalFeaturesFromTimestamps(ts), 'temporal');
    expect(flags).not.toContain('sufficient');
  });

  it('60 posts over 30 days still stores sufficient', () => {
    const ts = Array.from({ length: 60 }, (_, i) => T0 + i * 12 * 3_600_000 + (i % 7) * 600_000);
    const flags = flagsOf(temporalFeaturesFromTimestamps(ts), 'temporal');
    expect(flags).toContain('sufficient');
    expect(flags).not.toContain('insufficient');
  });
});
