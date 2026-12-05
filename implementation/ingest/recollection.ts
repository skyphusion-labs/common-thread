import type { ManifestEntry } from '../archive/types';
import { APIFY_TWITTER_TIMELINE_TOOL } from './apify-timeline';

/**
 * When extractors iterate manifest entries, keep only the latest present
 * timeline per account so re-ingest does not double-count engagements.
 */
export function selectManifestEntriesForExtraction(
  entries: ManifestEntry[]
): ManifestEntry[] {
  const latestTimelineByAccount = new Map<string, ManifestEntry>();
  const passthrough: ManifestEntry[] = [];

  for (const entry of entries) {
    if (entry.status === 'present' && entry.collectionMethod?.tool === APIFY_TWITTER_TIMELINE_TOOL) {
      if (!entry.account) continue;
      const prev = latestTimelineByAccount.get(entry.account);
      if (!prev || entry.collectedAt > prev.collectedAt) {
        latestTimelineByAccount.set(entry.account, entry);
      }
      continue;
    }
    passthrough.push(entry);
  }

  return [...passthrough, ...latestTimelineByAccount.values()];
}
