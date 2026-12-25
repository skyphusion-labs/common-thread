/**
 * Investigation feature queries for the HTTP API (§6.3).
 */

import type { Hyperdrive } from '@cloudflare/workers-types';
import { query } from '../db';
import { LEGACY_DELETION_EVENT_TYPE, LEGACY_DELETION_EXTRACTOR_NAME } from './legacy-recollection';
import { canonicalPair } from '../schema/db-types';
import { readFeatureCell, readTextCell } from '../crypto/feature-cells';
import { effectiveConfidence, loadAccountSamples } from './sample-cap';
import { isCleanRun, toRunState, type PairInputState, type RunState } from '../extractors/run-state';
import { toShownConfidence, type StoredFeatureConfidence } from '../extractors/confidence';
import { resolveDatabase } from '../db';
import type { FeatureValue } from '../schema/db-types';

export type FeatureScope = 'account' | 'pair' | 'event' | 'all';

export interface FeaturesQueryOptions {
  investigationId: string;
  account?: string;
  platform?: string;
  /** Canonical account pair [a, b] when filtering pair features. */
  pair?: [string, string];
  category?: string;
  scope?: FeatureScope;
  includeProvenance?: boolean;
  /** Per-investigation encryption key (§3.5 / #228). */
  encKey?: CryptoKey | null;
}

export interface FeatureProvenanceRow {
  artifact_hash: string;
  manifest_entry_hash: string | null;
}

/** The run behind a feature row (#546). No other value of the run row is returned. */
export interface FeatureRunFields {
  /** A closed set of words; `unknown` when the row has no run that can be read. */
  extractor_run_state: RunState;
  /** Attempt number of the run, to tell two attempts apart; null when not known. */
  extractor_run_attempt: number | null;
}

export interface AccountFeatureResponse extends FeatureRunFields {
  scope: 'account';
  id: number;
  platform: string;
  account_identifier: string;
  feature_category: string;
  feature_name: string;
  value: FeatureValue;
  extracted_at: string;
  extractor_name: string;
  extractor_version: string;
  extractor_run_id: number | null;
  confidence_flag: string | null;
  provenance?: FeatureProvenanceRow[];
}

export interface PairFeatureResponse extends FeatureRunFields {
  /** Input state recorded when the pair row was written; null when not recorded. */
  input_state: PairInputState | null;
  scope: 'pair';
  id: number;
  platform_a: string;
  platform_b: string;
  account_a: string;
  account_b: string;
  feature_category: string;
  feature_name: string;
  value: FeatureValue;
  extracted_at: string;
  extractor_name: string;
  extractor_version: string;
  extractor_run_id: number | null;
  confidence_flag: string | null;
  provenance?: FeatureProvenanceRow[];
}

export interface EventFeatureResponse extends FeatureRunFields {
  scope: 'event';
  id: number;
  platform: string;
  account_identifier: string;
  event_timestamp: string;
  event_type: string;
  event_data: unknown;
  extracted_at: string;
  extractor_name: string;
  extractor_version: string;
  extractor_run_id: number | null;
  confidence_flag: string | null;
  unverified?: true;
  provenance?: FeatureProvenanceRow[];
}

export interface FeaturesQueryResult {
  investigationId: string;
  filters: {
    account?: string;
    platform?: string;
    pair?: [string, string];
    category?: string;
    scope: FeatureScope;
  };
  account_features: AccountFeatureResponse[];
  pair_features: PairFeatureResponse[];
  event_features: EventFeatureResponse[];
  count: {
    account: number;
    pair: number;
    event: number;
    total: number;
  };
}

type RunColumns = {
  run_status: string | null;
  run_error_message: string | null;
  run_attempt: number | null;
};

type AccountRow = RunColumns & {
  id: number;
  platform: string;
  account_identifier: string;
  feature_category: string;
  feature_name: string;
  feature_value_text: string | null;
  feature_value_numeric: number | null;
  feature_value_json: string | null;
  extracted_at: string;
  extractor_name: string;
  extractor_version: string;
  extractor_run_id: number | null;
  confidence_flag: string | null;
};

type PairRow = AccountRow & {
  input_state: PairInputState | null;
  platform_a: string;
  platform_b: string;
  account_a: string;
  account_b: string;
};

type EventRow = RunColumns & {
  id: number;
  platform: string;
  account_identifier: string;
  event_timestamp: string;
  event_type: string;
  event_data_json: string | null;
  extracted_at: string;
  extractor_name: string;
  extractor_version: string;
  extractor_run_id: number | null;
  confidence_flag: string | null;
  unverified: number;
};

/** Join of feature alias `f` to its run, inside the same investigation. */
const RUN_JOIN = `LEFT JOIN extractor_runs er
         ON er.id = f.extractor_run_id AND er.investigation_id = f.investigation_id`;
const RUN_SELECT = 'er.status AS run_status, er.error_message AS run_error_message, er.attempt AS run_attempt';

function runFields(row: RunColumns): FeatureRunFields {
  return {
    extractor_run_state: toRunState(row.run_status, row.run_error_message),
    extractor_run_attempt: row.run_attempt ?? null,
  };
}

export function parseFeaturesQueryParams(
  investigationId: string,
  searchParams: URLSearchParams
): FeaturesQueryOptions | { error: string } {
  const scopeParam = searchParams.get('scope');
  const scope: FeatureScope =
    scopeParam === 'account' || scopeParam === 'pair' || scopeParam === 'event'
      ? scopeParam
      : 'all';

  const account = searchParams.get('account')?.trim() || undefined;
  const platform = searchParams.get('platform')?.trim() || undefined;
  const category = searchParams.get('category')?.trim() || undefined;
  const includeProvenance = searchParams.get('includeProvenance') === 'true';

  let pair: [string, string] | undefined;
  const pairParam = searchParams.get('pair');
  if (pairParam) {
    const parts = pairParam.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length !== 2) {
      return { error: 'pair must be two comma-separated account identifiers' };
    }
    pair = canonicalPair(parts[0], parts[1]);
  }

  const accountA = searchParams.get('accountA')?.trim();
  const accountB = searchParams.get('accountB')?.trim();
  if (!pair && accountA && accountB) {
    pair = canonicalPair(accountA, accountB);
  }

  return {
    investigationId,
    account,
    platform,
    pair,
    category,
    scope,
    includeProvenance,
  };
}

async function loadProvenanceMap(
  db: Hyperdrive,
  table: 'account_feature_provenance' | 'pair_feature_provenance' | 'event_feature_provenance',
  idColumn: 'account_feature_id' | 'pair_feature_id' | 'event_feature_id',
  featureIds: number[]
): Promise<Map<number, FeatureProvenanceRow[]>> {
  const map = new Map<number, FeatureProvenanceRow[]>();
  if (featureIds.length === 0) return map;

  const placeholders = featureIds.map(() => '?').join(', ');
  const rows = await query<FeatureProvenanceRow & { feature_id: number }>(
    db,
    `SELECT ${idColumn} AS feature_id, artifact_hash, manifest_entry_hash
     FROM ${table}
     WHERE ${idColumn} IN (${placeholders})`,
    featureIds
  );

  for (const row of rows) {
    const list = map.get(row.feature_id) ?? [];
    list.push({
      artifact_hash: row.artifact_hash,
      manifest_entry_hash: row.manifest_entry_hash,
    });
    map.set(row.feature_id, list);
  }
  return map;
}

export async function queryInvestigationFeatures(
  db: Hyperdrive,
  options: FeaturesQueryOptions
): Promise<FeaturesQueryResult> {
  const scope = options.scope ?? 'all';
  const accountFeatures: AccountFeatureResponse[] = [];
  const pairFeatures: PairFeatureResponse[] = [];
  const eventFeatures: EventFeatureResponse[] = [];
  const featureCtx = {
    key: options.encKey ?? null,
    investigationId: options.investigationId,
    column: 'account_features.value',
  };
  const pairCtx = { ...featureCtx, column: 'pair_features.value' };
  // Stored flags are capped by the account sample size at read time (#510).
  const samples = await loadAccountSamples(
    resolveDatabase(db),
    options.investigationId,
    options.encKey ?? null
  );
  const eventCtx = {
    ...featureCtx,
    column: 'event_features.event_data_json',
  };

  if (scope === 'all' || scope === 'account') {
    const conditions = ['f.investigation_id = ?', 'f.superseded_at IS NULL'];
    const params: unknown[] = [options.investigationId];
    if (options.account) {
      conditions.push('f.account_identifier = ?');
      params.push(options.account);
    }
    if (options.platform) {
      conditions.push('f.platform = ?');
      params.push(options.platform);
    }
    if (options.category) {
      conditions.push('f.feature_category = ?');
      params.push(options.category);
    }
    const rows = await query<AccountRow>(
      db,
      `SELECT f.id, f.platform, f.account_identifier, f.feature_category, f.feature_name,
              f.feature_value_text, f.feature_value_numeric, f.feature_value_json,
              f.extracted_at, f.extractor_name, f.extractor_version, f.extractor_run_id,
              f.confidence_flag, ${RUN_SELECT}
       FROM account_features f
       ${RUN_JOIN}
       WHERE ${conditions.join(' AND ')}
       ORDER BY f.account_identifier, f.feature_category, f.feature_name`,
      params
    );
    const provMap = options.includeProvenance
      ? await loadProvenanceMap(db, 'account_feature_provenance', 'account_feature_id', rows.map((r) => r.id))
      : new Map();
    for (const row of rows) {
      accountFeatures.push({
        scope: 'account',
        id: row.id,
        platform: row.platform,
        account_identifier: row.account_identifier,
        feature_category: row.feature_category,
        feature_name: row.feature_name,
        value: await readFeatureCell(row, featureCtx),
        extracted_at: row.extracted_at,
        extractor_name: row.extractor_name,
        extractor_version: row.extractor_version,
        extractor_run_id: row.extractor_run_id,
        ...runFields(row),
        confidence_flag: toShownConfidence(
          effectiveConfidence(
          row.feature_category,
          row.feature_name,
          row.confidence_flag,
          samples,
          [{ platform: row.platform, account: row.account_identifier }]
          ),
          isCleanRun(row.run_status, row.run_error_message)
        ),
        provenance: options.includeProvenance ? provMap.get(row.id) : undefined,
      });
    }
  }

  if (scope === 'all' || scope === 'pair') {
    const conditions = ['f.investigation_id = ?', 'f.superseded_at IS NULL'];
    const params: unknown[] = [options.investigationId];
    if (options.pair) {
      conditions.push('f.account_a = ?', 'f.account_b = ?');
      params.push(options.pair[0], options.pair[1]);
    }
    if (options.category) {
      conditions.push('f.feature_category = ?');
      params.push(options.category);
    }
    if (options.account && !options.pair) {
      conditions.push('(f.account_a = ? OR f.account_b = ?)');
      params.push(options.account, options.account);
    }
    const rows = await query<PairRow>(
      db,
      `SELECT f.id, f.platform_a, f.platform_b, f.account_a, f.account_b, f.feature_category,
              f.feature_name, f.feature_value_text, f.feature_value_numeric, f.feature_value_json,
              f.extracted_at, f.extractor_name, f.extractor_version, f.extractor_run_id,
              f.confidence_flag, f.input_state, ${RUN_SELECT}
       FROM pair_features f
       ${RUN_JOIN}
       WHERE ${conditions.join(' AND ')}
       ORDER BY f.account_a, f.account_b, f.feature_category, f.feature_name`,
      params
    );
    const provMap = options.includeProvenance
      ? await loadProvenanceMap(db, 'pair_feature_provenance', 'pair_feature_id', rows.map((r) => r.id))
      : new Map();
    for (const row of rows) {
      pairFeatures.push({
        scope: 'pair',
        id: row.id,
        input_state: row.input_state,
        platform_a: row.platform_a,
        platform_b: row.platform_b,
        account_a: row.account_a,
        account_b: row.account_b,
        feature_category: row.feature_category,
        feature_name: row.feature_name,
        value: await readFeatureCell(row, pairCtx),
        extracted_at: row.extracted_at,
        extractor_name: row.extractor_name,
        extractor_version: row.extractor_version,
        extractor_run_id: row.extractor_run_id,
        ...runFields(row),
        confidence_flag: toShownConfidence(
          effectiveConfidence(
          row.feature_category,
          row.feature_name,
          row.confidence_flag,
          samples,
          [
            { platform: row.platform_a, account: row.account_a },
            { platform: row.platform_b, account: row.account_b },
          ]
          ),
          isCleanRun(row.run_status, row.run_error_message),
          row.input_state === 'clean'
        ),
        provenance: options.includeProvenance ? provMap.get(row.id) : undefined,
      });
    }
  }

  if (scope === 'all' || scope === 'event') {
    const conditions = ['f.investigation_id = ?', 'f.superseded_at IS NULL'];
    const params: unknown[] = [options.investigationId];
    if (options.account) {
      conditions.push('f.account_identifier = ?');
      params.push(options.account);
    }
    if (options.platform) {
      conditions.push('f.platform = ?');
      params.push(options.platform);
    }
    const rows = await query<EventRow>(
      db,
      `SELECT f.id, f.platform, f.account_identifier, f.event_timestamp, f.event_type,
              f.event_data_json, f.extracted_at, f.extractor_name, f.extractor_version,
              f.extractor_run_id, f.confidence_flag,
              (f.event_type = ? AND f.extractor_name = ?) AS unverified, ${RUN_SELECT}
       FROM event_features f
       ${RUN_JOIN}
       WHERE ${conditions.join(' AND ')}
       ORDER BY f.account_identifier, f.event_timestamp, f.event_type`,
      [LEGACY_DELETION_EVENT_TYPE, LEGACY_DELETION_EXTRACTOR_NAME, ...params]
    );
    const provMap = options.includeProvenance
      ? await loadProvenanceMap(db, 'event_feature_provenance', 'event_feature_id', rows.map((r) => r.id))
      : new Map();
    for (const row of rows) {
      let eventData: unknown = null;
      const eventJson = await readTextCell(row.event_data_json, eventCtx);
      if (eventJson) {
        try {
          eventData = JSON.parse(eventJson);
        } catch {
          eventData = eventJson;
        }
      }
      eventFeatures.push({
        scope: 'event',
        id: row.id,
        platform: row.platform,
        account_identifier: row.account_identifier,
        event_timestamp: row.event_timestamp,
        event_type: row.event_type,
        event_data: eventData,
        extracted_at: row.extracted_at,
        extractor_name: row.extractor_name,
        extractor_version: row.extractor_version,
        extractor_run_id: row.extractor_run_id,
        ...runFields(row),
        confidence_flag: toShownConfidence(
          row.confidence_flag as StoredFeatureConfidence | null,
          isCleanRun(row.run_status, row.run_error_message)
        ),
        unverified: row.unverified ? true : undefined,
        provenance: options.includeProvenance ? provMap.get(row.id) : undefined,
      });
    }
  }

  return {
    investigationId: options.investigationId,
    filters: {
      account: options.account,
      platform: options.platform,
      pair: options.pair,
      category: options.category,
      scope,
    },
    account_features: accountFeatures,
    pair_features: pairFeatures,
    event_features: eventFeatures,
    count: {
      account: accountFeatures.length,
      pair: pairFeatures.length,
      event: eventFeatures.length,
      total: accountFeatures.length + pairFeatures.length + eventFeatures.length,
    },
  };
}
