import { normalizeTwitterHandle, tweetId, tweetText } from './apify-tweet-fields';
import { parseApifyTwitterItems } from './apify-twitter-parser';
import { mastodonAcctOf } from './mastodon-parser';
import { isRecord, type DetectedPlatform } from './platform-detect';
import { parseTimestamp } from '../extractors/temporal/helpers';

type Row = Record<string, unknown>;
type Projection = { account: string; id: string; at: number; row: Row };
export type TwitterUserScope = { owner: string; mode: 'profile' | 'follower' | 'following' };
type Project = (row: Row, handles: ReadonlySet<string>, collectedAt: number, userScope?: TwitterUserScope) => Projection | null;

const APIFY_RUN_ACTORS = {
  nfp1fpt5gUlBwPcor: { platform: 'twitter', project: twitterPost }, // apidojo/twitter-scraper-lite
  V38PZzpEgOfeeWvZY: { platform: 'twitter', project: twitterUser }, // apidojo/twitter-user-scraper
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
} satisfies Record<string, { platform: DetectedPlatform; project: Project }>;

export function apifyRunActor(id: unknown): { platform: DetectedPlatform; project: Project } | undefined {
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

export function normalizeApifySeed(platform: DetectedPlatform, value: unknown): string {
  const raw = text(value);
  if (platform === 'youtube' && /^UC[\w-]{22}$/.test(raw)) return raw;
  const account = raw.replace(/^@/, '').toLowerCase();
  switch (platform) {
    case 'twitter': return normalizeTwitterHandle(raw) ?? '';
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

function twitterTarget(value: unknown): Row | undefined {
  const item = record(value);
  const author = normalizeTwitterHandle(text(record(item.author ?? item.user).userName
    ?? record(item.author ?? item.user).screen_name));
  const id = idOf(item.id_str ?? item.id);
  return author && /^\d{1,32}$/.test(id) ? { id, author: { userName: author } } : undefined;
}

function twitterUrls(value: unknown) {
  return Array.isArray(value) ? value.flatMap((entry) => {
    const fields = record(entry);
    const expanded = sourceUrl(fields.expanded_url ?? fields.expandedUrl);
    const short = sourceUrl(fields.url);
    return expanded ? [{ expanded_url: expanded.href, ...(short ? { url: short.href } : {}) }] : [];
  }) : [];
}

const TWITTER_MEDIA_HOSTS = ['pbs.twimg.com', 'video.twimg.com'] as const;

function twitterProfile(value: unknown, account: string): Row {
  const raw = record(value);
  const fields = pick(raw, [
    'id', 'name', 'description', 'createdAt', 'location', 'followers', 'following', 'statusesCount',
    'isVerified', 'isBlueVerified', 'verifiedType', 'lang', 'pinnedTweetId',
  ]);
  const avatar = sourceUrl(raw.profilePicture ?? raw.profile_image_url_https, TWITTER_MEDIA_HOSTS);
  const banner = sourceUrl(raw.coverPicture ?? raw.profile_banner_url, TWITTER_MEDIA_HOSTS);
  const url = sourceUrl(raw.url);
  return {
    ...fields, userName: account,
    ...(avatar ? { profilePicture: avatar.href } : {}),
    ...(banner ? { coverPicture: banner.href } : {}),
    ...(url && !['x.com', 'twitter.com'].includes(url.hostname) ? { url: url.href } : {}),
    entities: {
      url: { urls: twitterUrls(record(record(raw.entities).url).urls) },
      description: { urls: twitterUrls(record(record(raw.entities).description).urls) },
    },
  };
}

function twitterPost(row: Row): Projection | null {
  const parsed = parseApifyTwitterItems([row])[0];
  if (!parsed) return null;
  const { account, tweet, collectedAt } = parsed;
  const id = tweetId(tweet) ?? '';
  const url = sourceUrl(row.url ?? row.twitterUrl, ['x.com', 'twitter.com']);
  if (!/^\d{1,32}$/.test(id) || url?.pathname.toLowerCase() !== '/' + account + '/status/' + id) return null;
  const entities = record(row.entities);
  const media = record(row.extendedEntities).media ?? entities.media;
  const allowedMedia = Array.isArray(media) ? media.flatMap((item) => {
    const fields = record(item);
    const mediaUrl = sourceUrl(fields.media_url_https ?? fields.media_url, TWITTER_MEDIA_HOSTS);
    return mediaUrl ? [{ ...pick(fields, ['type', 'expanded_url']), media_url_https: mediaUrl.href }] : [];
  }) : [];
  const target = twitterTarget(row.quotedTweet ?? row.quoted_status);
  const repost = twitterTarget(row.retweetedTweet ?? row.retweeted_status ?? row.retweet);
  const projected = {
    type: 'tweet', id, url: url.origin + url.pathname,
    text: tweetText(tweet),
    author: twitterProfile(row.author ?? row.user, account),
    ...pick(row, [
      'lang', 'language', 'source', 'isReply', 'isRetweet', 'isQuote', 'quoteId', 'conversationId',
      'inReplyToId', 'inReplyToTweetId', 'inReplyToStatusId', 'inReplyToUsername',
      'in_reply_to_status_id_str', 'in_reply_to_status_id', 'in_reply_to_screen_name',
    ]),
    ...(target ? { quotedTweet: target } : {}),
    ...(repost ? { retweetedTweet: repost } : {}),
    entities: {
      urls: twitterUrls(entities.urls),
      user_mentions: Array.isArray(entities.user_mentions)
        ? entities.user_mentions.map((mention) => pick(record(mention), ['screen_name', 'username'])) : [],
    },
    extendedEntities: { media: allowedMedia },
  };
  const result = timed(account, id, collectedAt, projected);
  if (result) result.row.createdAt = new Date(result.at).toISOString();
  return result;
}

export function twitterUserScope(input: unknown, handles: ReadonlySet<string>): TwitterUserScope | null {
  const { twitterHandles, getFollowers, getFollowing, getRetweeters, startUrls, searchTerms, twitterUserIds } = record(input);
  if (!Array.isArray(twitterHandles) || twitterHandles.length !== 1 || getRetweeters !== false
      || [startUrls, searchTerms, twitterUserIds].some((item) => Array.isArray(item) && item.length > 0)
      || typeof getFollowers !== 'boolean' || typeof getFollowing !== 'boolean'
      || (getFollowers && getFollowing)) return null;
  const owner = normalizeTwitterHandle(text(twitterHandles[0]));
  if (!owner || !handles.has(owner)) return null;
  return { owner, mode: getFollowers ? 'follower' : getFollowing ? 'following' : 'profile' };
}

function twitterUser(
  row: Row, _handles: ReadonlySet<string>, collectedAt: number, scope?: TwitterUserScope,
): Projection | null {
  const member = normalizeTwitterHandle(text(row.userName));
  if (!scope || !member || row.protected === true || row.type !== 'user') return null;
  if (scope.mode !== 'profile') {
    const reportedOwner = normalizeTwitterHandle(text(row.followingOf ?? row.followerOf));
    if (member === scope.owner || (reportedOwner && reportedOwner !== scope.owner)) return null;
    return timed(scope.owner, scope.mode + ':' + scope.owner + ':' + member, collectedAt,
      { ownerUsername: scope.owner, username: member, relationship: scope.mode });
  }
  if (member !== scope.owner) return null;
  return timed(member, 'profile:' + member, collectedAt, {
    account: member, importedProfile: twitterProfile(row, member),
  });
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
