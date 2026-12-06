/**
 * Network extractor registry.
 *
 * Paper §4.4 signal coverage in this directory:
 *
 *   §4.4.1 Follower overlap (Jaccard with community baseline)
 *     - account-level: TwitterNetworkExtractor (emits follower_set,
 *       following_set)
 *     - pair-level: FollowerOverlapExtractor
 *
 *   §4.4.2 Mutual-follow patterns
 *     - pair-level: MutualFollowExtractor
 *     - consumes both follower_set and following_set produced by
 *       TwitterNetworkExtractor; surfaces a per-direction corroboration
 *       score so the attribution reasoner can downweight pairs where
 *       the two evidence sources disagree
 *
 *   §4.4.3 Co-engagement timing on third-party content:
 *     - event-level: TwitterEngagementEventExtractor (emits reply,
 *       repost, quote rows to event_features)
 *     - pair-level: CoEngagementTimingExtractor (via engagement-pair
 *       runner)
 *     - v1: active on Apify Twitter ingest when timelines contain
 *       engagement posts; likes/favorites are not collected (§6.4.6).
 *
 *   §4.4.4 Cross-account amplification:
 *     - pair-level: AmplificationExtractor (via engagement-pair runner;
 *       shares the engagement event prerequisite with §4.4.3)
 *     - v1.1.0: control-account pair-fraction baseline + z-scores when
 *       seed_accounts.is_control is set and baseline stdev > 0
 *
 * Platform parity:
 *
 *   Twitter: TwitterNetworkExtractor implemented. Twitter is the
 *     only major platform exposing public follower lists at meaningful
 *     scale (subject to API tier and scraping access).
 *
 *   Reddit: not implemented. Reddit does not expose follower lists
 *     publicly; the social paradigm is community subscription rather
 *     than account-to-account graph edges. Subreddit overlap
 *     (SubredditOverlapExtractor) is the Reddit-native network signal,
 *     consuming subreddit_distribution from temporal_reddit.
 *
 * Collection-layer prerequisite: the account-level extractor in this
 * directory is a no-op on archives that don't contain follower-list
 * or following-list artifacts. The collection layer (separate from
 * this extraction layer) must emit such artifacts via the scraper
 * workflow. The extractor recognizes list artifacts via manifest
 * entry tool name or source URL; see twitter.ts for the matching
 * heuristic.
 */

import { TwitterNetworkExtractor } from './twitter';
import { TwitterEngagementEventExtractor } from './engagement-events';
import { FollowerOverlapExtractor } from './follower-overlap';
import { SubredditOverlapExtractor } from './subreddit-overlap';
import { MutualFollowExtractor } from './mutual-follow';
import { CoEngagementTimingExtractor } from './co-engagement-timing';
import { AmplificationExtractor } from './amplification';
import { registerExtractor, type RegisteredExtractor } from '../ingest-platforms';
import type { AccountFeatureExtractor } from '../types';
import type { PairFeatureExtractor } from '../pair-types';
import type { EventFeatureExtractor } from '../event-types';
import type { EngagementPairFeatureExtractor } from '../event-types';

export const NETWORK_EXTRACTORS: RegisteredExtractor<AccountFeatureExtractor>[] = [
  registerExtractor(new TwitterNetworkExtractor(), ['twitter']),
];

/** Event extractors that emit engagement rows for §4.4.3 / §4.4.4. */
export const NETWORK_EVENT_EXTRACTORS: RegisteredExtractor<EventFeatureExtractor>[] = [
  registerExtractor(new TwitterEngagementEventExtractor(), ['twitter']),
];

export const NETWORK_PAIR_EXTRACTORS: RegisteredExtractor<PairFeatureExtractor>[] = [
  registerExtractor(new FollowerOverlapExtractor(), ['twitter']), // §4.4.1
  registerExtractor(new SubredditOverlapExtractor(), ['reddit']),  // Reddit-native community overlap
  registerExtractor(new MutualFollowExtractor(), ['twitter']),    // §4.4.2
];

export const NETWORK_ENGAGEMENT_PAIR_EXTRACTORS: RegisteredExtractor<EngagementPairFeatureExtractor>[] = [
  registerExtractor(new CoEngagementTimingExtractor(), ['twitter']), // §4.4.3
  registerExtractor(new AmplificationExtractor(), ['twitter']),      // §4.4.4
];

export { TwitterNetworkExtractor } from './twitter';
export { TwitterEngagementEventExtractor } from './engagement-events';
export { FollowerOverlapExtractor } from './follower-overlap';
export { SubredditOverlapExtractor } from './subreddit-overlap';
export { MutualFollowExtractor } from './mutual-follow';
export { CoEngagementTimingExtractor } from './co-engagement-timing';
export { AmplificationExtractor } from './amplification';
