/**
 * Read-time sample-size cap (paper section 6.4.1; #510).
 *
 * A stylometric or temporal feature is only as reliable as the account sample
 * behind it. Standalone extractors (typo-error, code-switching, topic-phrase,
 * account-term-tf) and every pair extractor do not emit the sample size, and
 * extractors run in any order. So the cap is applied where flags are READ, from
 * the account's stored token_count, post_count and active_span_days, whatever
 * extractor wrote the row. It also covers rows stored before the cap existed.
 */

import type { DatabaseClient } from '../db';
import { readFeatureCell } from '../crypto/feature-cells';
import {
  capConfidenceBySample,
  worseConfidence,
  type SampleContext,
  type StoredFeatureConfidence,
} from '../extractors/confidence';

export type AccountSamples = Map<string, SampleContext>;

export function sampleKey(platform: string, account: string): string {
  return `${platform}|${account}`;
}

interface SampleRow {
  platform: string;
  account_identifier: string;
  feature_category: string;
  feature_name: string;
  feature_value_text: string | null;
  feature_value_numeric: number | null;
  feature_value_json: string | null;
}

/**
 * Sample size of every account in an investigation, from its current stored
 * features. When an account has several artifacts, the largest value wins (the
 * artifacts can overlap, so a sum could count one post twice). A value that
 * cannot be read (for example an encrypted cell and no key) is left unknown.
 */
export async function loadAccountSamples(
  db: Pick<DatabaseClient, 'prepare'>,
  investigationId: string,
  encKey: CryptoKey | null = null
): Promise<AccountSamples> {
  const res = await db
    .prepare(
      `SELECT platform, account_identifier, feature_category, feature_name,
              feature_value_text, feature_value_numeric, feature_value_json
       FROM account_features
       WHERE investigation_id = ?
         AND superseded_at IS NULL
         AND ((feature_category = 'stylometric'
               AND feature_name IN ('token_count', 'token_count_recent'))
           OR (feature_category = 'temporal'
               AND feature_name IN ('post_count', 'active_span_days')))`
    )
    .bind(investigationId)
    .all<SampleRow>();

  const out: AccountSamples = new Map();
  for (const row of res.results ?? []) {
    let n: number | null = null;
    try {
      const v = await readFeatureCell(row, {
        key: encKey,
        investigationId,
        column: 'account_features.value',
      });
      if (v.kind === 'numeric' && Number.isFinite(v.value)) n = v.value;
    } catch {
      n = null;
    }
    if (n === null) continue;
    const key = sampleKey(row.platform, row.account_identifier);
    const ctx = out.get(key) ?? { tokens: null, tokensRecent: null, posts: null, spanDays: null };
    const field =
      row.feature_name === 'token_count' ? 'tokens'
      : row.feature_name === 'token_count_recent' ? 'tokensRecent'
      : row.feature_name === 'post_count' ? 'posts'
      : 'spanDays';
    ctx[field] = ctx[field] === null ? n : Math.max(ctx[field] as number, n);
    out.set(key, ctx);
  }
  return out;
}

const NO_SAMPLE: SampleContext = { tokens: null, tokensRecent: null, posts: null, spanDays: null };

/**
 * The stored flag, capped by the sample of each account the feature covers
 * (one account, or both accounts of a pair). Only stylometric and temporal
 * features are capped; other categories return the stored flag unchanged.
 *
 * An UNKNOWN sample (the account has no stored token_count, or no stored
 * post_count and active_span_days) is NOT read as sufficient: it reads as
 * `marginal`. We cannot show the sample is large, and we cannot show it is
 * small. `marginal` is degraded for the reasoner, and the packet shows it.
 */
export function effectiveConfidence(
  category: string,
  name: string,
  stored: string | null,
  samples: AccountSamples,
  accounts: ReadonlyArray<{ platform: string; account: string }>
): StoredFeatureConfidence | null {
  const base =
    stored === 'sufficient' || stored === 'marginal' || stored === 'insufficient' ? stored : null;
  if (category !== 'stylometric' && category !== 'temporal') return base;
  let cap: StoredFeatureConfidence = 'sufficient';
  for (const a of accounts) {
    const ctx = samples.get(sampleKey(a.platform, a.account)) ?? NO_SAMPLE;
    cap = worseConfidence(cap, capConfidenceBySample(category, name, 'sufficient', ctx, 'marginal'));
  }
  if (cap === 'sufficient') return base;
  return base ? worseConfidence(base, cap) : cap;
}
