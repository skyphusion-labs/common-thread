/**
 * Temporal extractor registry.
 *
 * Account-level extractors aggregate posting behavior over a timeline
 * artifact and produce per-account temporal features. Twitter and
 * Reddit extractors emit the same feature names where the platforms
 * support equivalent signals, so pair extractors operate cross-platform
 * without modification. Shared algorithms (burst detection, quiet-
 * period detection, distributional statistics) live in helpers.ts.
 *
 * Pair extractors consume those account features and produce per-pair
 * temporal features: burst-overlap (§4.2.5), cadence JSD on hour-dow
 * joint (§4.2.1), active-hour JSD on hour marginal (§4.2.3), and
 * quiet-period overlap (§4.2.4). Response-latency correlation (§4.2.2)
 * uses practitioner-supplied triggering_events in investigation metadata;
 * dormant on the default v1 ingest path until those events are configured
 * (paper §6.4.6).
 */

import { TwitterTemporalExtractor } from './twitter';
import { RedditTemporalExtractor } from './reddit';
import { InstagramTemporalExtractor } from './instagram';
import { BlueskyTemporalExtractor } from './bluesky';
import { MastodonTemporalExtractor } from './mastodon';
import { TikTokTemporalExtractor } from './tiktok';
import { YouTubeTemporalExtractor } from './youtube';
import { FacebookTemporalExtractor } from './facebook';
import { BurstOverlapExtractor } from './burst-correlation';
import { CadenceJsdExtractor } from './cadence-jsd';
import { ActiveHourJsdExtractor } from './active-hour-jsd';
import { QuietPeriodOverlapExtractor } from './quiet-period-overlap';
import { ResponseLatencyPairExtractor } from './response-latency';
import { registerExtractor, type RegisteredExtractor } from '../ingest-platforms';
import type { AccountFeatureExtractor } from '../types';
import type { PairFeatureExtractor } from '../pair-types';

export const TEMPORAL_EXTRACTORS: RegisteredExtractor<AccountFeatureExtractor>[] = [
  registerExtractor(new TwitterTemporalExtractor(), ['twitter']),
  registerExtractor(new RedditTemporalExtractor(), ['reddit']),
  registerExtractor(new InstagramTemporalExtractor(), ['instagram']),
  registerExtractor(new BlueskyTemporalExtractor(), ['bluesky']),
  registerExtractor(new MastodonTemporalExtractor(), ['mastodon']),
  registerExtractor(new TikTokTemporalExtractor(), ['tiktok']),
  registerExtractor(new YouTubeTemporalExtractor(), ['youtube']),
  registerExtractor(new FacebookTemporalExtractor(), ['facebook']),
];

export const TEMPORAL_PAIR_EXTRACTORS: RegisteredExtractor<PairFeatureExtractor>[] = [
  registerExtractor(new BurstOverlapExtractor(), 'any'),       // §4.2.5 burst-overlap on burst windows
  registerExtractor(new CadenceJsdExtractor(), 'any'),         // §4.2.1 JSD on 168-bin hour-dow joint
  registerExtractor(new ActiveHourJsdExtractor(), 'any'),      // §4.2.3 JSD on 24-bin hour marginal
  registerExtractor(new QuietPeriodOverlapExtractor(), 'any'), // §4.2.4 silence-period overlap
  registerExtractor(new ResponseLatencyPairExtractor(), ['twitter']), // §4.2.2 response latency correlation
];

export { TwitterTemporalExtractor } from './twitter';
export { RedditTemporalExtractor } from './reddit';
export { InstagramTemporalExtractor } from './instagram';
export { BlueskyTemporalExtractor } from './bluesky';
export { MastodonTemporalExtractor } from './mastodon';
export { TikTokTemporalExtractor } from './tiktok';
export { YouTubeTemporalExtractor } from './youtube';
export { FacebookTemporalExtractor } from './facebook';
export { BurstOverlapExtractor } from './burst-correlation';
export { CadenceJsdExtractor } from './cadence-jsd';
export { ActiveHourJsdExtractor } from './active-hour-jsd';
export { QuietPeriodOverlapExtractor } from './quiet-period-overlap';
export {
  normalizeDistribution,
  jensenShannonDivergence,
  maxAbsDiffIndex,
} from './jsd';
export {
  computeBurstWindows,
  computeQuietPeriods,
  shannonEntropy,
  median,
  utcDayMidnightMs,
  utcDayKey,
  parseTimestamp,
  MS_PER_DAY,
  BURST_BASELINE_DAYS,
  BURST_STDEV_THRESHOLD,
  BURST_MIN_COUNT,
  QUIET_THRESHOLD_MS,
} from './helpers';
export type { BurstWindow, QuietPeriod } from './helpers';
