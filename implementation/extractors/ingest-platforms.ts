import type { InferredPlatform } from './platform';

export type IngestPlatform = Exclude<InferredPlatform, 'unknown'>;
type IngestPlatforms = 'any' | readonly [IngestPlatform, ...IngestPlatform[]];

export type RegisteredExtractor<T> = T & { readonly platforms: IngestPlatforms };

/** Declare availability for built-in extractors (paper §6.4.6). */
export function registerExtractor<T extends object>(
  extractor: T,
  platforms: IngestPlatforms
): RegisteredExtractor<T> {
  return Object.assign(extractor, { platforms });
}

export function extractorsForPlatform<T extends RegisteredExtractor<object>>(
  extractors: readonly T[],
  platform: IngestPlatform
): T[] {
  return extractors.filter(({ platforms }) => platforms === 'any' || platforms.includes(platform));
}
