import {
  ALL_ACCOUNT_EXTRACTORS,
  ALL_PAIR_EXTRACTORS,
  ALL_EVENT_EXTRACTORS,
  ALL_ENGAGEMENT_PAIR_EXTRACTORS,
} from '../extractors';
import { extractorsForPlatform } from '../extractors/ingest-platforms';

export const TWITTER_ACCOUNT_EXTRACTORS = extractorsForPlatform(ALL_ACCOUNT_EXTRACTORS, 'twitter');
export const TWITTER_PAIR_EXTRACTORS = extractorsForPlatform(ALL_PAIR_EXTRACTORS, 'twitter');
export const TWITTER_EVENT_EXTRACTORS = extractorsForPlatform(ALL_EVENT_EXTRACTORS, 'twitter');
export const TWITTER_ENGAGEMENT_PAIR_EXTRACTORS =
  extractorsForPlatform(ALL_ENGAGEMENT_PAIR_EXTRACTORS, 'twitter');
