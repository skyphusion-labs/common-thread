/**
 * The name an engagement extractor sees for one account (#561, paper section
 * 4.4). Platform and identifier together are the account: one identifier on two
 * platforms is two accounts.
 *
 * The key is only for work in memory. The separator is NUL, and a platform name
 * holds no NUL, so the first NUL always ends the platform, for any identifier
 * text. No key is stored: see withoutActorKeys.
 */
const SEPARATOR = '\0';

export function actorKey(platform: string, identifier: string): string {
  return `${platform}${SEPARATOR}${identifier}`;
}

/** Take the platform part off every actor key in a feature value. */
export function withoutActorKeys(value: unknown, platforms: ReadonlySet<string>): unknown {
  if (typeof value === 'string') {
    const end = value.indexOf(SEPARATOR);
    return end >= 0 && platforms.has(value.slice(0, end)) ? value.slice(end + 1) : value;
  }
  if (Array.isArray(value)) return value.map(child => withoutActorKeys(child, platforms));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, withoutActorKeys(child, platforms)])
    );
  }
  return value;
}
