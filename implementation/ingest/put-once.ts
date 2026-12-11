/**
 * Put an artifact once per entry, however many attempts a step takes (#379).
 *
 * A Workflow step may run again after it wrote some of its entries. An entry's
 * bytes can differ between attempts (a best-effort image fetch that failed on
 * the first attempt and worked on the second). The first line stays in the log,
 * so the replay asks which artifact that line names and reuses it: no second
 * object, and the hash the job records is the hash of the line.
 */

import type { ManifestStore } from '../archive/manifest';
import { manifestEntryIdentity } from '../archive/manifest';

interface Putter {
  put(bytes: Uint8Array, meta: { mimeType: string; extension: string }): Promise<{ hash: string }>;
}

export async function putOnce(
  archive: Putter,
  manifest: ManifestStore,
  entry: { tool: string; source: string; imageType?: string },
  bytes: Uint8Array,
  meta: { mimeType: string; extension: string }
): Promise<string> {
  const prior = await manifest.priorHash(manifestEntryIdentity(entry.tool, entry.source, entry.imageType));
  if (prior) return prior;
  return (await archive.put(bytes, meta)).hash;
}
