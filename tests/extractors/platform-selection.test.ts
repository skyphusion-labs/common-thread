import { describe, expect, it } from 'vitest';
import {
  ALL_ACCOUNT_EXTRACTORS,
  ALL_ENGAGEMENT_PAIR_EXTRACTORS,
  ALL_EVENT_EXTRACTORS,
  ALL_PAIR_EXTRACTORS,
} from '../../implementation/extractors';
import { extractorsForPlatform, type IngestPlatform } from '../../implementation/extractors/ingest-platforms';
import * as platformSelections from '../../implementation/ingest/platform-extractors';
import * as twitterSelections from '../../implementation/ingest/twitter-extractors';

const platforms = [
  'twitter', 'instagram', 'reddit', 'bluesky', 'mastodon', 'tiktok', 'youtube', 'facebook',
] as const satisfies readonly IngestPlatform[];

const accountAndPairSelections = {
  ...platformSelections,
  TWITTER_ACCOUNT_EXTRACTORS: twitterSelections.TWITTER_ACCOUNT_EXTRACTORS,
  TWITTER_PAIR_EXTRACTORS: twitterSelections.TWITTER_PAIR_EXTRACTORS,
};

describe('built-in extractor selection', () => {
  it('selects every registered extractor on a supported ingest path', () => {
    const selected = new Set([
      ...Object.values(accountAndPairSelections).flat(),
      ...twitterSelections.TWITTER_EVENT_EXTRACTORS,
      ...twitterSelections.TWITTER_ENGAGEMENT_PAIR_EXTRACTORS,
    ]);
    const registered = [
      ...ALL_ACCOUNT_EXTRACTORS,
      ...ALL_PAIR_EXTRACTORS,
      ...ALL_EVENT_EXTRACTORS,
      ...ALL_ENGAGEMENT_PAIR_EXTRACTORS,
    ];
    expect(selected).toEqual(new Set(registered));
  });

  it.each(platforms)('only selects subreddit overlap for Reddit (%s)', (platform) => {
    const extractors = extractorsForPlatform(ALL_PAIR_EXTRACTORS, platform);
    expect(extractors.some(({ name }) => name === 'subreddit_overlap_network')).toBe(platform === 'reddit');
    expect(extractors.some(({ name }) => name === 'handle_reuse_cross_platform')).toBe(true);
  });

  it('selects a registered extractor by its declaration regardless of its name', () => {
    const extractor = { name: 'renamed', platforms: ['twitter'] } as const;
    expect(extractorsForPlatform([extractor], 'twitter')).toEqual([extractor]);
    expect(extractorsForPlatform([extractor], 'reddit')).toEqual([]);
  });
});
