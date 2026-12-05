import { ALL_ACCOUNT_EXTRACTORS, ALL_PAIR_EXTRACTORS } from '../extractors';
import { extractorsForPlatform } from '../extractors/ingest-platforms';

export const INSTAGRAM_ACCOUNT_EXTRACTORS = extractorsForPlatform(ALL_ACCOUNT_EXTRACTORS, 'instagram');
export const INSTAGRAM_PAIR_EXTRACTORS = extractorsForPlatform(ALL_PAIR_EXTRACTORS, 'instagram');

export const REDDIT_ACCOUNT_EXTRACTORS = extractorsForPlatform(ALL_ACCOUNT_EXTRACTORS, 'reddit');
export const REDDIT_PAIR_EXTRACTORS = extractorsForPlatform(ALL_PAIR_EXTRACTORS, 'reddit');

export const BLUESKY_ACCOUNT_EXTRACTORS = extractorsForPlatform(ALL_ACCOUNT_EXTRACTORS, 'bluesky');
export const BLUESKY_PAIR_EXTRACTORS = extractorsForPlatform(ALL_PAIR_EXTRACTORS, 'bluesky');

export const MASTODON_ACCOUNT_EXTRACTORS = extractorsForPlatform(ALL_ACCOUNT_EXTRACTORS, 'mastodon');
export const MASTODON_PAIR_EXTRACTORS = extractorsForPlatform(ALL_PAIR_EXTRACTORS, 'mastodon');

export const TIKTOK_ACCOUNT_EXTRACTORS = extractorsForPlatform(ALL_ACCOUNT_EXTRACTORS, 'tiktok');
export const TIKTOK_PAIR_EXTRACTORS = extractorsForPlatform(ALL_PAIR_EXTRACTORS, 'tiktok');

export const YOUTUBE_ACCOUNT_EXTRACTORS = extractorsForPlatform(ALL_ACCOUNT_EXTRACTORS, 'youtube');
export const YOUTUBE_PAIR_EXTRACTORS = extractorsForPlatform(ALL_PAIR_EXTRACTORS, 'youtube');

export const FACEBOOK_ACCOUNT_EXTRACTORS = extractorsForPlatform(ALL_ACCOUNT_EXTRACTORS, 'facebook');
export const FACEBOOK_PAIR_EXTRACTORS = extractorsForPlatform(ALL_PAIR_EXTRACTORS, 'facebook');
