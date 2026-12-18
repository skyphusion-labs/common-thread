import { mastodonAcctOf } from './mastodon-parser';
import { isRecord, type DetectedPlatform } from './platform-detect';
import { parseTimestamp } from '../extractors/temporal/helpers';

type Row = Record<string, unknown>;
type Projection = { account: string; id: string; at: number; row: Row };
type Project = (row: Row, handles: ReadonlySet<string>, collectedAt: number) => Projection | null;
/** Platforms that completed-run import supports. X is excluded: see docs/APIFY-PLATFORM-POLICY.md. */
export type RunPlatform = Exclude<DetectedPlatform, 'twitter'>;

const APIFY_RUN_ACTORS = {
  nH2AHrwxeTRJoN5hX: { platform: 'instagram', project: instagramPost }, // apify/instagram-post-scraper
  oAuCIx3ItNrs2okjQ: { platform: 'reddit', project: redditActivity }, // trudax/reddit-scraper-lite
  UaMkJSpiRgiJDWVML: { platform: 'reddit', project: redditActivity }, // harshmaur/reddit-user-scraper
  WAJfBnZBYR9mJrk5d: { platform: 'bluesky', project: blueskyPost }, // cryptosignals/bluesky-scraper
  mm751dQreQaigh0aR: { platform: 'mastodon', project: mastodonPost }, // newpo/mastodon-scraper
  '0FXVyOXXEmdGcV88a': { platform: 'tiktok', project: tiktokPost }, // clockworks/tiktok-profile-scraper
  GdWCkxBtKWOsKjdch: { platform: 'tiktok', project: tiktokPost }, // clockworks/tiktok-scraper
  h7sDV53CddomktSi5: { platform: 'youtube', project: youtubeVideo }, // streamers/youtube-scraper
  Dmwhbpqwqy1xWKw4t: { platform: 'youtube', project: youtubeComment }, // datasaurus/youtube-comments
  KoJrdxJCTtpon81KY: { platform: 'facebook', project: facebookPost }, // apify/facebook-posts-scraper
} satisfies Record<string, { platform: RunPlatform; project: Project }>;

export function apifyRunActor(id: unknown): { platform: RunPlatform; project: Project } | undefined {
  return typeof id === 'string' && Object.hasOwn(APIFY_RUN_ACTORS, id)
    ? APIFY_RUN_ACTORS[id as keyof typeof APIFY_RUN_ACTORS]
    : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function record(value: unknown): Row {
  return isRecord(value) ? value : {};
}

function idOf(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  const id = text(value);
  return /^[\w.-]{1,128}$/.test(id) ? id : '';
}

function sourceUrl(value: unknown, hosts?: readonly string[]): URL | null {
  try {
    const url = new URL(text(value));
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.replace(/^www\./, '');
    if (hosts && !hosts.includes(host)) return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

export function normalizeApifySeed(platform: RunPlatform, value: unknown): string {
  const raw = text(value);
  if (platform === 'youtube' && /^UC[\w-]{22}$/.test(raw)) return raw;
  const account = raw.replace(/^@/, '').toLowerCase();
  switch (platform) {
    case 'instagram': return /^[a-z0-9_.]{1,30}$/.test(account) ? account : '';
    case 'reddit': return /^[a-z0-9_-]{1,20}$/.test(account.replace(/^u\//, '')) ? account.replace(/^u\//, '') : '';
    case 'bluesky': return /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(account) ? account : '';
    case 'mastodon': return /^[a-z0-9_]+@(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(account) ? account : '';
    case 'tiktok': return /^[a-z0-9_.]{1,24}$/.test(account) ? account : '';
    case 'youtube': return /^[\p{L}\p{N}_.-]{1,100}$/u.test(account) ? account : '';
    case 'facebook': return /^\d{1,32}$/.test(account) ? account : '';
  }
}

function pick(row: Row, keys: readonly string[]): Row {
  return Object.fromEntries(keys.flatMap((key) => {
    const value = row[key];
    return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
      ? [[key, value]] : [];
  }));
}

function timed(account: string, id: string, value: unknown, row: Row): Projection | null {
  if (typeof value !== 'number' && (typeof value !== 'string'
      || !/(?:T| )\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}| [+-]\d{4} \d{4})$/i.test(value))) return null;
  const at = parseTimestamp(value);
  return account && id && at !== null ? { account, id, at, row } : null;
}

function instagramPost(row: Row): Projection | null {
  const account = normalizeApifySeed('instagram', row.ownerUsername);
  const id = idOf(row.id) || idOf(row.shortCode);
  const url = sourceUrl(row.url, ['instagram.com']);
  if (!url || !/^\/(?:p|reel|tv)\/[\w-]+\/?$/.test(url.pathname)) return null;
  const result = timed(account, id, row.timestamp, {
    ...pick(row, ['ownerId', 'caption', 'type', 'productType', 'shortCode']),
    id, ownerUsername: account, url: url.origin + url.pathname,
  });
  if (result) result.row.timestamp = new Date(result.at).toISOString();
  return result;
}

function redditActivity(row: Row, _handles: ReadonlySet<string>, collectedAt: number): Projection | null {
  const account = normalizeApifySeed('reddit', row.username ?? row.authorName);
  const kind = text(row.dataType).toLowerCase();
  if (kind === 'user' || kind === 'user_profile') {
    const profileUrl = sourceUrl(row.profileUrl ?? row.url, ['reddit.com']);
    if (profileUrl?.pathname.toLowerCase().replace(/\/$/, '') !== '/user/' + account) return null;
    return timed(account, 'profile:' + account, collectedAt, {
      account,
      importedRedditProfile: pick({
        id: row.parsedId ?? row.id, name: account, link_karma: row.linkKarma, comment_karma: row.commentKarma,
        created_utc: typeof row.createdAt === 'string' ? Date.parse(row.createdAt) / 1000 : undefined,
        total_karma: row.totalKarma, is_mod: row.isMod,
      }, ['id', 'name', 'link_karma', 'comment_karma', 'total_karma', 'is_mod', 'created_utc']),
    });
  }
  if (kind !== 'post' && kind !== 'comment') return null;
  if (account === 'automoderator' || ['[removed]', '[deleted]'].includes(text(row.body))) return null;
  const id = idOf(row.parsedId ?? row.id).replace(/^t[13]_/, '');
  const url = sourceUrl(row.url ?? row.postUrl, ['reddit.com', 'old.reddit.com']);
  if (!url || !(text(row.body) || (kind === 'post' && text(row.title)))) return null;
  if (kind === 'comment' && !row.url) {
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + id + '/';
  }
  const result = timed(account, kind + ':' + id, (kind === 'comment' ? row.commentCreatedAt : undefined) ?? row.createdAt, {
    id, username: account, url: url.origin + url.pathname, dataType: kind,
    ...pick(row, kind === 'comment' ? ['body', 'parentId'] : ['title', 'body']),
    subreddit: text(row.parsedCommunityName ?? row.communityName ?? row.subredditName),
  });
  if (!id || !result) return null;
  result.row.createdAt = new Date(result.at).toISOString();
  return result;
}

function blueskyPost(row: Row): Projection | null {
  const account = normalizeApifySeed('bluesky', row.authorHandle);
  const uri = text(row.uri);
  const did = /^at:\/\/(did:[\w:%.-]+)\/app\.bsky\.feed\.post\/([\w.-]+)$/.exec(uri);
  if (!did || row.authorDid !== did[1] || row.isRepost === true || !text(row.text)) return null;
  const result = timed(account, uri, row.createdAt, {
    uri, authorDid: did[1], authorHandle: account, text: row.text,
    postUrl: 'https://bsky.app/profile/' + did[1] + '/post/' + did[2],
  });
  if (result) result.row.createdAt = new Date(result.at).toISOString();
  return result;
}

function mastodonPost(row: Row): Projection | null {
  const account = normalizeApifySeed('mastodon', mastodonAcctOf(row));
  const canonical = sourceUrl(row.uri ?? row.url);
  const url = sourceUrl(row.url) ?? canonical;
  if (!canonical || !url || !account || canonical.hostname !== account.split('@')[1]
      || row.isBoost === true || isRecord(row.reblog)
      || (row.visibility !== undefined && row.visibility !== 'public')
      || !text(row.text)) return null;
  const result = timed(account, canonical.origin + canonical.pathname, row.createdAt ?? row.created_at, {
    id: idOf(row.id), author: { acct: account, id: idOf(record(row.author).id) },
    text: row.text, uri: canonical.origin + canonical.pathname, url: url.origin + url.pathname,
  });
  if (result) result.row.createdAt = new Date(result.at).toISOString();
  return result;
}

function tiktokPost(row: Row): Projection | null {
  const author = record(row.authorMeta);
  const account = normalizeApifySeed('tiktok', author.name);
  const id = idOf(row.id);
  const url = sourceUrl(row.webVideoUrl, ['tiktok.com']);
  if (!/^\d+$/.test(id) || url?.pathname.toLowerCase() !== '/@' + account + '/video/' + id
      || row.isStory === true || text(row.fromProfileSection).toLowerCase() === 'reposts' || !text(row.text)) return null;
  const timestamp = /^\d+$/.test(text(row.createTime)) ? Number(row.createTime) : row.createTime;
  const result = timed(account, id, row.createTimeISO ?? timestamp, {
    id, authorMeta: { name: account, id: idOf(author.id) }, text: row.text, webVideoUrl: url.origin + url.pathname,
  });
  if (result) result.row.createTimeISO = new Date(result.at).toISOString();
  return result;
}

function youtubeVideo(row: Row, handles: ReadonlySet<string>): Projection | null {
  const channelId = text(row.channelId);
  if (!/^UC[\w-]{22}$/.test(channelId)) return null;
  const account = handles.has(channelId) ? channelId : normalizeApifySeed('youtube', row.channelUsername);
  const id = text(row.id);
  const url = sourceUrl(row.url, ['youtube.com', 'm.youtube.com', 'youtu.be']);
  const urlId = url?.searchParams.get('v') ?? url?.pathname.split('/').filter(Boolean).at(-1);
  if (!/^[\w-]{11}$/.test(id) || id !== urlId || !text(row.title ?? row.text)) return null;
  const result = timed(account, 'video:' + id, row.date, {
    id, channelId, channelUsername: account, title: text(row.title), text: text(row.text),
    url: 'https://www.youtube.com/watch?v=' + id,
  });
  if (result) result.row.date = new Date(result.at).toISOString();
  return result;
}

function youtubeComment(row: Row, handles: ReadonlySet<string>): Projection | null {
  const channelId = text(row.authorChannelId);
  const account = handles.has(channelId) ? channelId : '';
  const videoId = text(row.videoId);
  const id = idOf(row.id);
  if (!/^UC[\w-]{22}$/.test(channelId) || !/^[\w-]{11}$/.test(videoId) || !id
      || !text(row.comment) || !/^\d{4}-\d\d-\d\dT/.test(text(row.publishedAt))) return null;
  const result = timed(account, 'comment:' + id, row.publishedAt, {
    id, videoId, authorChannelId: channelId, author: account, comment: row.comment,
    url: 'https://www.youtube.com/watch?v=' + videoId + '&lc=' + id,
  });
  if (result) result.row.publishedAt = new Date(result.at).toISOString();
  return result;
}

function facebookPost(row: Row, handles: ReadonlySet<string>): Projection | null {
  const user = record(row.user);
  const pageId = idOf(user.id);
  const page = sourceUrl(row.facebookUrl, ['facebook.com'])?.pathname.toLowerCase().replace(/^\/|\/$/g, '');
  const id = idOf(row.postId);
  const url = sourceUrl(row.url, ['facebook.com', 'm.facebook.com']);
  const canonical = sourceUrl(row.topLevelUrl, ['facebook.com', 'm.facebook.com']);
  if (!/^\d+$/.test(pageId) || !id || !url || row.personalProfile === true || !text(row.text)
      || (row.facebookId !== undefined && idOf(row.facebookId) !== pageId)) return null;
  const belongsToPage = canonical?.pathname.replace(/\/$/, '') === '/' + pageId + '/posts/' + id
    || url.pathname.replace(/\/$/, '') === '/' + pageId + '/posts/' + id;
  const slugInPermalink = /^\/([a-z0-9.]+)\/posts\/[\w]+\/?$/i.exec(url.pathname)?.[1]?.toLowerCase();
  if (!belongsToPage && !(idOf(row.facebookId) === pageId && slugInPermalink && slugInPermalink === page)) return null;
  if (!handles.has(pageId)) return null;
  const account = pageId;
  const result = timed(account, pageId + ':' + id, row.time ?? row.timestamp, {
    postId: id, pageId, handle: account, text: row.text,
    url: belongsToPage ? `https://www.facebook.com/${pageId}/posts/${id}` : url.origin + url.pathname,
  });
  if (result) result.row.time = new Date(result.at).toISOString();
  return result;
}
