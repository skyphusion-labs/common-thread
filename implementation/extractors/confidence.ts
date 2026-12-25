/**
 * Per-feature confidence flags per §6.4.1.
 *
 * Stored on feature rows at extraction time. The reasoner maps
 * sufficient → 'sufficient', marginal/insufficient → 'degraded' for
 * §7.3.1 band rules.
 */

import type { FeatureValue } from '../schema/db-types';

export type StoredFeatureConfidence = 'sufficient' | 'marginal' | 'insufficient';

/**
 * Derive a stored confidence flag from a feature's category, name,
 * and packed value. Extractors may override by setting confidence on
 * ExtractedFeature directly.
 */
export function deriveStoredConfidence(
  category: string,
  name: string,
  value: FeatureValue
): StoredFeatureConfidence {
  if (value.kind === 'json') {
    const v = value.value;
    if (Array.isArray(v) && v.length === 0) {
      if (
        name.endsWith('_set') ||
        name.includes('_top') ||
        name.includes('latencies') ||
        name.includes('ngrams')
      ) {
        return 'insufficient';
      }
      return 'marginal';
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) {
      return 'insufficient';
    }
  }

  if (value.kind === 'numeric') {
    const n = value.value;
    if (name === 'post_count' || name === 'token_count') {
      if (n <= 0) return 'insufficient';
      if (n < 20) return 'marginal';
      return 'sufficient';
    }
    if (name.includes('overlap') && n === 0 && !name.includes('baseline')) {
      return 'marginal';
    }
  }

  if (category === 'temporal' && name.includes('latency') && value.kind === 'json') {
    const arr = value.value;
    if (!Array.isArray(arr) || arr.length === 0) return 'insufficient';
  }

  if (category === 'stylometric' && (name.includes('distinctive') || name.includes('phrase'))) {
    if (value.kind === 'json' && Array.isArray(value.value) && value.value.length < 5) {
      return 'marginal';
    }
  }

  return 'sufficient';
}

/*
 * Sample-size floors (#510). Paper section 6.4.1 says a stylometric signal
 * needs "thousands of words per account" and a temporal signal needs "dozens
 * to hundreds of posts across weeks". Section 4.3.1 says "several thousand
 * words" and section 11 repeats it. The paper gives no exact numbers, so each
 * floor below is a stated, conservative reading of those words:
 *
 *   - "thousands of words": 1000 tokens is the lowest plural-thousands count
 *     (marginal, the "lower bound of reliability"); 3000 is "several
 *     thousand" (sufficient).
 *   - "dozens of posts": 12 is one dozen (marginal); 24 is "dozens"
 *     (sufficient).
 *   - "across weeks": 7 days is one week (marginal); 14 days is "weeks"
 *     (sufficient).
 *
 * The paper gives no post-count floor for stylometry, so stylometric features
 * use the token count only. Below the marginal floor a feature is
 * insufficient. A feature whose sample size is not known is not capped.
 */
export const STYLOMETRIC_TOKENS_MARGINAL = 1000;
export const STYLOMETRIC_TOKENS_SUFFICIENT = 3000;
export const TEMPORAL_POSTS_MARGINAL = 12;
export const TEMPORAL_POSTS_SUFFICIENT = 24;
export const TEMPORAL_SPAN_DAYS_MARGINAL = 7;
export const TEMPORAL_SPAN_DAYS_SUFFICIENT = 14;

/** Sample size of one account, read from the features one artifact produced. */
export interface SampleContext {
  /** Stylometric `token_count` (null when the extractor does not emit it). */
  tokens: number | null;
  /** Stylometric `token_count_recent` (null when absent). */
  tokensRecent: number | null;
  /** Temporal `post_count` (null when absent). */
  posts: number | null;
  /** Temporal `active_span_days` (null when absent). */
  spanDays: number | null;
}

type SampleFeature = { category: string; name: string; value: FeatureValue };

function numericOf(features: ReadonlyArray<SampleFeature>, category: string, name: string): number | null {
  const f = features.find((x) => x.category === category && x.name === name);
  return f && f.value.kind === 'numeric' && Number.isFinite(f.value.value) ? f.value.value : null;
}

export function sampleContextFromFeatures(features: ReadonlyArray<SampleFeature>): SampleContext {
  return {
    tokens: numericOf(features, 'stylometric', 'token_count'),
    tokensRecent: numericOf(features, 'stylometric', 'token_count_recent'),
    posts: numericOf(features, 'temporal', 'post_count'),
    spanDays: numericOf(features, 'temporal', 'active_span_days'),
  };
}

const RANK: Record<StoredFeatureConfidence, number> = { insufficient: 0, marginal: 1, sufficient: 2 };

export function worseConfidence(a: StoredFeatureConfidence, b: StoredFeatureConfidence): StoredFeatureConfidence {
  return RANK[a] <= RANK[b] ? a : b;
}

function grade(n: number, marginal: number, sufficient: number): StoredFeatureConfidence {
  if (n >= sufficient) return 'sufficient';
  if (n >= marginal) return 'marginal';
  return 'insufficient';
}

/**
 * Cap a stored flag by the account sample size (section 6.4.1; #510).
 * Stylometric features inherit the token count. Temporal features inherit the
 * post count and the active span. Other categories pass through.
 */
export function capConfidenceBySample(
  category: string,
  name: string,
  flag: StoredFeatureConfidence,
  ctx: SampleContext,
  /** What an unknown sample means. The write path cannot know, so it passes through. */
  unknown: StoredFeatureConfidence = 'sufficient'
): StoredFeatureConfidence {
  if (category === 'stylometric') {
    const tokens = name.endsWith('_recent') && ctx.tokensRecent !== null ? ctx.tokensRecent : ctx.tokens;
    if (tokens === null) return worseConfidence(flag, unknown);
    return worseConfidence(flag, grade(tokens, STYLOMETRIC_TOKENS_MARGINAL, STYLOMETRIC_TOKENS_SUFFICIENT));
  }
  if (category === 'temporal') {
    let out = flag;
    out = worseConfidence(
      out,
      ctx.posts === null ? unknown : grade(ctx.posts, TEMPORAL_POSTS_MARGINAL, TEMPORAL_POSTS_SUFFICIENT)
    );
    out = worseConfidence(
      out,
      ctx.spanDays === null
        ? unknown
        : grade(ctx.spanDays, TEMPORAL_SPAN_DAYS_MARGINAL, TEMPORAL_SPAN_DAYS_SUFFICIENT)
    );
    return out;
  }
  return flag;
}

/**
 * Stored flag for each feature of one account batch, in order: the derived
 * (or extractor-set) flag, capped by the batch sample size. The account
 * writer calls this, so tests of it test the stored value.
 */
export function storedConfidencesForAccountBatch(
  features: ReadonlyArray<SampleFeature & { confidence?: StoredFeatureConfidence }>
): StoredFeatureConfidence[] {
  const sample = sampleContextFromFeatures(features);
  return features.map((f) =>
    capConfidenceBySample(
      f.category,
      f.name,
      f.confidence ?? deriveStoredConfidence(f.category, f.name, f.value),
      sample
    )
  );
}

/**
 * Map stored §6.4.1 flags to reasoner presentation flags (§7.4.1). The shown
 * flag is the worst of three things (#546): the stored flag, the run state of
 * the row, and for a pair row the input state recorded when it was written. A
 * stored `sufficient` never hides a run that is not clean.
 */
export function toPresentationConfidence(
  stored: StoredFeatureConfidence | null | undefined,
  runClean: boolean,
  /** Pair rows only: the record says `clean`. No record is not clean. */
  recordedInputsClean: boolean = true
): 'sufficient' | 'degraded' {
  if (!runClean || !recordedInputsClean) return 'degraded';
  return stored === 'marginal' || stored === 'insufficient' ? 'degraded' : 'sufficient';
}
/**
 * The flag that the feature API and the evidence packet show (§6.4.1, §8.1;
 * #546). It follows toPresentationConfidence, so neither can show `sufficient`
 * for a row that the reasoner saw as degraded. `marginal` and `insufficient`
 * stay, because they say more than `degraded`.
 */
export function toShownConfidence(
  stored: StoredFeatureConfidence | null,
  runClean: boolean,
  recordedInputsClean: boolean = true
): StoredFeatureConfidence | 'degraded' | null {
  if (toPresentationConfidence(stored, runClean, recordedInputsClean) === 'sufficient') {
    return stored;
  }
  return stored === 'marginal' || stored === 'insufficient' ? stored : 'degraded';
}

