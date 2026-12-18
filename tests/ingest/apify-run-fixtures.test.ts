import { expect, it } from 'vitest';
import { acceptApifyRunRows } from '../../implementation/ingest/apify-run-import';
import { apifyRunActor, normalizeApifySeed } from '../../implementation/ingest/apify-run-actors';
import instagram from '../fixtures/apify-run/instagram-post-scraper.json';
import redditUser from '../fixtures/apify-run/reddit-user-scraper.json';
import bluesky from '../fixtures/apify-run/bluesky-scraper.json';
import mastodon from '../fixtures/apify-run/mastodon-scraper.json';
import tiktokProfile from '../fixtures/apify-run/tiktok-profile-scraper.json';
import tiktokGeneral from '../fixtures/apify-run/tiktok-scraper.json';
import youtubeVideos from '../fixtures/apify-run/youtube-scraper.json';
import youtubeComments from '../fixtures/apify-run/youtube-comments.json';
import facebook from '../fixtures/apify-run/facebook-posts-scraper.json';

// Synthetic rows built from live Apify samples taken on 2026-12-18 (common-thread#501): every handle, name, id,
// URL and text is a stand-in; field names, types, shapes and the date spread are the real ones.
// The acceptance loop is the one the import runs (acceptApifyRunRows); the window below is the sample window.
const start = Date.parse('2026-11-18T00:00:00Z');
const end = Date.parse('2026-12-19T00:00:00Z');
const collectedAt = Date.parse('2026-12-18T12:00:00Z');

type Case = {
  name: string; actor: string; platform: string; rows: readonly unknown[]; seeds: (rows: readonly any[]) => string[];
  accepted: number[]; rejected: Record<number, string>;
};

const cases: Case[] = [
  {
    name: 'instagram-post-scraper', actor: 'nH2AHrwxeTRJoN5hX', platform: 'instagram', rows: instagram, seeds: () => ['seedaccount'],
    accepted: [0, 1, 2, 3], rejected: { 4: 'account_not_in_seeds', 5: 'account_not_in_seeds' }, // collab posts owned by other accounts
  },
  {
    name: 'reddit-user-scraper', actor: 'UaMkJSpiRgiJDWVML', platform: 'reddit', rows: redditUser, seeds: () => ['seedaccount'],
    accepted: [0], rejected: { 1: 'outside_window', 2: 'outside_window', 3: 'outside_window', 4: 'outside_window' },
  },
  {
    name: 'bluesky-scraper', actor: 'WAJfBnZBYR9mJrk5d', platform: 'bluesky', rows: bluesky, seeds: () => ['seedaccount.bsky.social'],
    accepted: [0, 1, 2, 3], rejected: { 4: 'not_a_post' }, // 4: a repost (isRepost)
  },
  {
    name: 'mastodon-scraper', actor: 'mm751dQreQaigh0aR', platform: 'mastodon', rows: mastodon, seeds: () => ['seedaccount@mastodon.example'],
    accepted: [], rejected: { 0: 'not_a_post' }, // paid-plan-required message, not a status
  },
  {
    name: 'tiktok-profile-scraper', actor: '0FXVyOXXEmdGcV88a', platform: 'tiktok', rows: tiktokProfile, seeds: () => ['seedaccount'],
    accepted: [0, 1], rejected: { 2: 'outside_window', 3: 'outside_window' },
  },
  {
    name: 'tiktok-scraper', actor: 'GdWCkxBtKWOsKjdch', platform: 'tiktok', rows: tiktokGeneral, seeds: () => ['seedaccount'],
    accepted: [0, 1], rejected: { 2: 'outside_window', 3: 'outside_window' },
  },
  {
    name: 'youtube-scraper', actor: 'h7sDV53CddomktSi5', platform: 'youtube', rows: youtubeVideos, seeds: () => ['seedchannel'],
    accepted: [0, 2], rejected: { 1: 'outside_window', 3: 'outside_window', 4: 'outside_window' },
  },
  {
    name: 'youtube-comments', actor: 'Dmwhbpqwqy1xWKw4t', platform: 'youtube', rows: youtubeComments,
    seeds: (rows) => rows.map((row) => row.authorChannelId),
    accepted: [0, 1, 2], rejected: { 3: 'not_a_post', 4: 'not_a_post', 5: 'not_a_post' }, // empty comment text
  },
  {
    name: 'facebook-posts-scraper', actor: 'KoJrdxJCTtpon81KY', platform: 'facebook', rows: facebook,
    seeds: (rows) => [rows[0].user.id],
    accepted: [0, 1, 2, 3], rejected: { 4: 'not_a_post' }, // a share with sharedPost and no text
  },
];

it.each(cases)('$name: fixture rows are accepted or rejected for the stated reason', (c) => {
  const actor = apifyRunActor(c.actor)!;
  expect(actor.platform).toBe(c.platform);
  const handles = new Set(c.seeds(c.rows).map((seed) => normalizeApifySeed(actor.platform, seed)).filter(Boolean));
  expect(handles.size).toBeGreaterThan(0);
  const { items, rejected } = acceptApifyRunRows(actor, c.rows, { handles, start, end }, collectedAt);
  expect(items).toHaveLength(c.accepted.length);
  expect(Object.fromEntries(rejected.map(({ index, reason }) => [index, reason]))).toEqual(c.rejected);
  expect(c.accepted.length + rejected.length).toBe(c.rows.length);
});

it('names the reason behind each rejected row shape', () => {
  expect(instagram.slice(4).map((row) => row.ownerUsername)).not.toContain('seedaccount'); // collab posts: another owner
  expect(bluesky[4].isRepost).toBe(true);
  expect(facebook[4]).toHaveProperty('sharedPost');
  expect((facebook[4] as { text?: string }).text ?? '').toBe(''); // a share with no text of its own
  expect(youtubeComments.slice(3).map((row) => row.comment)).toEqual(['', '', '']);
  expect(youtubeComments.slice(3).map((row) => row.commentHtml)).toEqual(['', '', '']);
  expect(mastodon).toHaveLength(1);
  expect(mastodon[0]).toMatchObject({ status: 'paid-plan-required', chargedUsd: 0 }); // not a status: no author, no text
  expect(mastodon[0]).not.toHaveProperty('author');
});

it.each([
  ['reddit-user-scraper', 'UaMkJSpiRgiJDWVML', redditUser, ['seedaccount'], 5],
  ['youtube-scraper', 'h7sDV53CddomktSi5', youtubeVideos, ['seedchannel'], 5],
  ['tiktok-scraper', 'GdWCkxBtKWOsKjdch', tiktokGeneral, ['seedaccount'], 4],
])('%s: without a date window every seed-owned row is accepted, so only the window rejected the old rows', (_name, id, rows, seeds, accepted) => {
  const actor = apifyRunActor(id)!;
  const handles = new Set(seeds.map((seed) => normalizeApifySeed(actor.platform, seed)));
  const result = acceptApifyRunRows(actor, rows, { handles, start: 0, end: Date.UTC(2100, 0, 1) }, collectedAt);
  expect(result.items).toHaveLength(accepted);
  expect(result.rejected).toEqual([]);
});

it('keeps accepted rows to the projected fields and a normalized timestamp', () => {
  const actor = apifyRunActor('nH2AHrwxeTRJoN5hX')!;
  const { items } = acceptApifyRunRows(actor, instagram, { handles: new Set(['seedaccount']), start, end }, collectedAt);
  expect(items).toHaveLength(4);
  for (const item of items) {
    expect(Object.keys(item).sort()).toEqual(expect.arrayContaining(['caption', 'id', 'ownerUsername', 'timestamp', 'url']));
    expect(item).not.toHaveProperty('latestComments');
    expect(item.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  }
});

it('keeps only synthetic hosts in the fixtures', () => {
  const allowed = /^https:\/\/(?:example\.test|(?:www\.)?(?:instagram|reddit|tiktok|youtube|facebook)\.com|bsky\.app)(?:[/?#]|$)/;
  const urls: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string' && /https?:\/\//.test(value)) urls.push(...(value.match(/https?:\/\/\S+/g) ?? []));
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  [instagram, redditUser, bluesky, tiktokProfile, tiktokGeneral, youtubeVideos, youtubeComments, facebook].forEach(walk);
  expect(urls.length).toBeGreaterThan(50);
  expect(urls.filter((url) => !allowed.test(url))).toEqual([]);
});
