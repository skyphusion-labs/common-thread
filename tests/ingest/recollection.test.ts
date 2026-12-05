import { describe, expect, it } from 'vitest';
import { ManifestStore } from '../../implementation/archive/manifest';
import {
  APIFY_TWITTER_TIMELINE_TOOL,
  archiveAccountTimelines,
} from '../../implementation/ingest/apify-timeline';
import { selectManifestEntriesForExtraction } from '../../implementation/ingest/recollection';
import { TwitterEngagementEventExtractor } from '../../implementation/extractors/network/engagement-events';
import { runEventExtractors } from '../../implementation/extractors/event-runner';
import type { ManifestEntry } from '../../implementation/archive/types';
import worker from '../../implementation/workers/index';
import { createInvestigation } from '../helpers/db';
import { createFakeR2 } from '../helpers/fake-r2';
import { env, testDb } from '../helpers/test-env';

function timelineEntry(
  account: string,
  hash: string,
  collectedAt: string
): ManifestEntry {
  return {
    hash,
    source: `https://x.com/${account}/timeline`,
    collectedAt,
    investigationId: 'inv-test',
    account,
    collectionMethod: {
      tool: APIFY_TWITTER_TIMELINE_TOOL,
      version: '1',
      platform: 'twitter',
    },
    status: 'present',
  };
}

describe('Twitter timeline collections', () => {
  it('selectManifestEntriesForExtraction keeps only the latest timeline per account', () => {
    const entries = [
      timelineEntry('alice', 'a'.repeat(64), '2024-01-01T00:00:00.000Z'),
      timelineEntry('alice', 'b'.repeat(64), '2024-06-01T00:00:00.000Z'),
      {
        hash: 'd'.repeat(64),
        source: 'https://x.com/alice/profile',
        collectedAt: '2024-06-02T00:00:00.000Z',
        investigationId: 'inv-test',
        account: 'alice',
        collectionMethod: { tool: 'apify-twitter-profile', version: '1' },
        status: 'present',
      },
    ];
    const selected = selectManifestEntriesForExtraction(entries);
    const timelineHashes = selected
      .filter((e) => e.collectionMethod.tool === APIFY_TWITTER_TIMELINE_TOOL)
      .map((e) => e.hash);
    expect(timelineHashes).toEqual(['b'.repeat(64)]);
    expect(selected.some((e) => e.collectionMethod.tool === 'apify-twitter-profile')).toBe(
      true
    );
  });

  it('archives a later partial export without recording an omitted post as deleted', async () => {
    const investigationId = `partial-recollection-${crypto.randomUUID()}`;
    const db = testDb();
    const { accessToken } = await createInvestigation(db, { id: investigationId });
    const archive = createFakeR2();
    const manifest = new ManifestStore({ bucket: archive, investigationId });

    const post = (id: string, createdAt: string) => ({
      type: 'tweet',
      id,
      url: `https://x.com/alice_synth/status/${id}`,
      author: { userName: 'alice_synth' },
      createdAt,
      text: 'Synthetic post from a timeline export',
    });
    const earlier = post('101', '2026-01-01T00:00:00.000Z');
    const newer = post('102', '2026-01-02T00:00:00.000Z');
    const upload = (posts: Array<typeof earlier>) => worker.fetch(
      new Request(`http://localhost/investigations/${investigationId}/ingest/apify-twitter`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(posts),
      }),
      { ...env, ARCHIVE: archive }
    );

    expect((await upload([earlier, newer])).status).toBe(200);
    expect((await upload([newer])).status).toBe(200);

    const timelines = (await manifest.list({ status: 'present' }))
      .filter((entry) => entry.collectionMethod.tool === APIFY_TWITTER_TIMELINE_TOOL);
    expect(timelines.map((entry) => entry.collectionMethod.config)).toEqual([
      { tweet_count: 2, coverage: 'partial' },
      { tweet_count: 1, coverage: 'partial' },
    ]);
    expect(await manifest.list({ status: 'absent' })).toEqual([]);
    const deletion = await db.prepare(
      "SELECT id FROM event_features WHERE investigation_id = ? AND event_type = 'tweet_deletion'"
    ).bind(investigationId).first();
    expect(deletion).toBeNull();
  });

  it('event extractors use only the latest timeline and stamp collection_window', async () => {
    const archive = createFakeR2();
    const investigationId = `recollection-extract-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });

    const olderAt = '2024-01-01T12:00:00.000Z';
    const newerAt = '2024-06-01T12:00:00.000Z';

    await archiveAccountTimelines(
      { ARCHIVE: archive },
      {
        investigationId,
        timelines: [
          {
            account: 'carol',
            tweets: [
              {
                id: 'old-reply',
                createdAt: '2024-01-01T10:00:00.000Z',
                inReplyToId: 'news-1',
                inReplyToUsername: 'news_outlet',
                text: 'old',
              },
            ],
          },
        ],
        collectedAt: olderAt,
      }
    );

    await archiveAccountTimelines(
      { ARCHIVE: archive },
      {
        investigationId,
        timelines: [
          {
            account: 'carol',
            tweets: [
              {
                id: 'new-reply',
                createdAt: '2024-06-01T10:00:00.000Z',
                inReplyToId: 'news-2',
                inReplyToUsername: 'news_outlet',
                text: 'new',
              },
            ],
          },
        ],
        collectedAt: newerAt,
      }
    );

    const runs = await runEventExtractors(
      { DB: testDb(), ARCHIVE: archive },
      {
        investigationId,
        extractors: [new TwitterEngagementEventExtractor()],
      }
    );
    expect(runs[0].outputEventCount).toBe(1);

    const row = await testDb()
      .prepare(
        `SELECT event_data_json FROM event_features
         WHERE investigation_id = ? AND account_identifier = 'carol'`
      )
      .bind(investigationId)
      .first<{ event_data_json: string }>();
    const data = JSON.parse(row!.event_data_json);
    expect(data.source_post_id).toBe('new-reply');
    expect(data.collection_window).toBe(newerAt);
  });
});
