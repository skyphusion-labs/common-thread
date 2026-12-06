/**
 * Visual extractor registry.
 *
 * Paper §4.5 signal coverage in this directory:
 *
 *   §4.5.1 Profile image overlap
 *     - account-level: ImageHashExtractor (when dispatched to profile)
 *     - pair-level: ProfileImageOverlapExtractor
 *
 *   §4.5.2 Banner (header) image overlap
 *     - account-level: ImageHashExtractor (when dispatched to banner)
 *     - pair-level: BannerImageOverlapExtractor
 *
 *   §4.5.3 Posted-image perceptual hash overlap
 *     - account-level: PostedImageCorpusExtractor (consumes a per-
 *       account image-hash corpus artifact aggregated by the
 *       collection layer)
 *     - pair-level: PostedImageOverlapExtractor (greedy bipartite
 *       fuzzy matching with Hamming-distance threshold)
 *
 *   §4.5.4 Image source tracing
 *     - collection: practitioner sets platformMetadata.source_class
 *       (stock | celebrity | scraped | AI-generated | original)
 *     - account-level: ImageHashExtractor emits
 *       ${type}_image_source_class when present
 *     - pair-level: ImageSourceClassOverlapExtractor
 *
 *   §4.5.5 AI-generated face detection
 *     - tracked as paper-gap #147 (may defer Workers hosting)
 *
 *   §4.5.6 Color palette overlap
 *     - account-level: ColorPaletteCorpusExtractor (consumes a per-
 *       account color-palette corpus aggregated by the collection
 *       layer using computeHistogram())
 *     - pair-level: ColorPaletteOverlapExtractor (JSD on aligned
 *       histograms plus cosine and top-K Jaccard)
 *     - Active on default Twitter ingest (ingest builds color-palette corpus).
 *
 *   EXIF metadata leakage (paper §4.7.1; historically labeled §4.5.5 in
 *   older visual docs)
 *     - parser: parseJpegExif() in exif-parser.ts (pure-TS, reusable
 *       by the collection layer)
 *     - account-level: ExifCorpusExtractor (consumes an EXIF corpus
 *       artifact; emits metadata_leakage category features)
 *     - pair-level: ExifOverlapExtractor (registered under
 *       metadata_leakage; source in this directory)
 *
 * Collection-layer prerequisites:
 *
 *   For §4.5.1 / §4.5.2: pre-decoded RGBA artifacts (mimeType
 *     'application/x-rgba8' with width/height in platformMetadata).
 *
 *   For §4.5.3: a single per-account 'application/x-image-hash-corpus'
 *     artifact aggregating the dHashes and pHashes of all posted
 *     images. Use the dhash()/phash() functions exported here for
 *     consistency.
 *
 *   For §4.5.4: platformMetadata.source_class on image artifacts
 *     (practitioner reverse-search; see withManifestSourceClass()).
 *
 *   For §4.5.6: a single per-account 'application/x-color-palette-
 *     corpus' artifact aggregating quantized RGB histograms. Use
 *     the computeHistogram() function exported here.
 *
 *   For EXIF (§4.7.1): a single per-account 'application/x-exif-corpus'
 *     artifact containing parsed EXIF metadata per image. Use the
 *     parseJpegExif() function exported here.
 *
 * Each prerequisite follows the same architectural pattern: the
 * collection layer aggregates per-account using helpers from THIS
 * directory, ensuring the collection-time aggregation and extraction-
 * time deserialization stay in lockstep across version changes.
 *
 * Platform parity: all visual extractors are platform-agnostic.
 */

import { ImageHashExtractor } from './image-hash-extractor';
import { PostedImageCorpusExtractor } from './posted-image-corpus-extractor';
import { ExifCorpusExtractor } from './exif-corpus-extractor';
import { ColorPaletteCorpusExtractor } from './color-palette-corpus-extractor';
import { ProfileImageOverlapExtractor } from './profile-image-overlap';
import { BannerImageOverlapExtractor } from './banner-image-overlap';
import { PostedImageOverlapExtractor } from './posted-image-overlap';
import { ColorPaletteOverlapExtractor } from './color-palette-overlap';
import { ImageSourceClassOverlapExtractor } from './source-class-overlap';
import { registerExtractor, type RegisteredExtractor } from '../ingest-platforms';
import type { AccountFeatureExtractor } from '../types';
import type { PairFeatureExtractor } from '../pair-types';

export const VISUAL_EXTRACTORS: RegisteredExtractor<AccountFeatureExtractor>[] = [
  registerExtractor(new ImageHashExtractor(), ['twitter']),
  registerExtractor(new PostedImageCorpusExtractor(), ['twitter']),
  registerExtractor(new ExifCorpusExtractor(), ['twitter']),
  registerExtractor(new ColorPaletteCorpusExtractor(), ['twitter']),
];

export const VISUAL_PAIR_EXTRACTORS: RegisteredExtractor<PairFeatureExtractor>[] = [
  registerExtractor(new ProfileImageOverlapExtractor(), ['twitter']),    // §4.5.1
  registerExtractor(new BannerImageOverlapExtractor(), ['twitter']),     // §4.5.2
  registerExtractor(new PostedImageOverlapExtractor(), ['twitter']),     // §4.5.3
  registerExtractor(new ImageSourceClassOverlapExtractor(), ['twitter']), // §4.5.4
  registerExtractor(new ColorPaletteOverlapExtractor(), ['twitter']),    // §4.5.6
  // EXIF overlap (§4.7.1) is registered under
  // METADATA_LEAKAGE_PAIR_EXTRACTORS since the emitted features
  // are in that category.
];

export { ImageHashExtractor } from './image-hash-extractor';
export { PostedImageCorpusExtractor } from './posted-image-corpus-extractor';
export { ExifCorpusExtractor } from './exif-corpus-extractor';
export { ExifOverlapExtractor } from './exif-overlap';
export { ColorPaletteCorpusExtractor } from './color-palette-corpus-extractor';
export { ColorPaletteOverlapExtractor } from './color-palette-overlap';
export { ProfileImageOverlapExtractor } from './profile-image-overlap';
export { BannerImageOverlapExtractor } from './banner-image-overlap';
export { PostedImageOverlapExtractor } from './posted-image-overlap';
export { ImageSourceClassOverlapExtractor } from './source-class-overlap';
export {
  IMAGE_SOURCE_CLASSES,
  normalizeSourceClass,
  readManifestSourceClass,
  withManifestSourceClass,
} from './source-class';
export type { ImageSourceClass } from './source-class';
export {
  dhash,
  dhashFromHex,
  dhashToHex,
  hammingDistance,
  dhashSimilarity,
  dhashMatchBand,
} from './dhash';
export { phash, phashToHex } from './phash';
export { parseJpegExif } from './exif-parser';
export type { ParsedExif, ParsedExifGps } from './exif-parser';
export {
  rgbToBin,
  binToRgb,
  binToHex,
  computeHistogram,
  mergeHistograms,
  topK,
  histogramTotal,
  PALETTE_BIN_COUNT,
  TOP_K_COLORS,
  ALPHA_THRESHOLD,
} from './color-palette';
