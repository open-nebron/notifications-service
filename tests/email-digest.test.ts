import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import crypto from 'node:crypto';
import type { Db } from 'mongodb';
import {
  connectMongo,
  closeMongo,
  getNotificationPrefsCollection,
  getNotificationsCollection,
} from '../src/plugins/mongo.js';
import { runEmailDigestJob } from '../src/jobs/email-digest.js';
import { NotificationsService } from '../src/modules/notifications/service.js';

describe('Hourly Email Digest Job (NOTIF-4)', () => {
  let db: Db;
  let mongoUrl: string;

  beforeAll(async () => {
    await closeMongo();
    const dbName = `test_notif_digest_${crypto.randomUUID().replace(/-/g, '')}`;
    mongoUrl = `mongodb://localhost:27017/${dbName}`;
    const conn = await connectMongo(mongoUrl);
    db = conn.db;
  });

  afterAll(async () => {
    try {
      const conn = await connectMongo(mongoUrl);
      await conn.db.dropDatabase();
    } catch {
      // ignore
    }
    await closeMongo();
  });

  beforeEach(async () => {
    await db.collection('notifications').deleteMany({});
    await db.collection('notification_prefs').deleteMany({});
  });

  it('sends Resend digest email for users with emailDigest=true and unread >24h without recent reads', async () => {
    const now = new Date('2026-12-08T18:00:00Z');
    const old26h = new Date(now.getTime() - 26 * 60 * 60 * 1000);
    const recent2h = new Date(now.getTime() - 2 * 60 * 60 * 1000);

    await getNotificationPrefsCollection(db).insertMany([
      // Eligible: emailDigest=true, no reads in >24h, stale unread notif
      { userId: 'u-due', emailDigest: true, pushEnabled: true, mutedTypes: [] },
      // Not eligible: read a notification 2h ago
      {
        userId: 'u-recent-read',
        emailDigest: true,
        pushEnabled: true,
        mutedTypes: [],
        lastReadAt: recent2h,
      },
      // Not eligible: emailDigest disabled
      { userId: 'u-disabled', emailDigest: false, pushEnabled: true, mutedTypes: [] },
      // Not eligible: only has fresh <24h unread notification
      { userId: 'u-fresh-only', emailDigest: true, pushEnabled: true, mutedTypes: [] },
    ]);

    await getNotificationsCollection(db).insertMany([
      {
        userId: 'u-due',
        type: 'core.post.liked',
        title: 'Alice liked your post',
        body: 'Tap to view your post',
        data: { url: '/posts/p1' },
        read: false,
        createdAt: old26h,
      },
      {
        userId: 'u-recent-read',
        type: 'core.post.liked',
        title: 'Bob liked your post',
        body: 'Tap to view your post',
        data: { url: '/posts/p2' },
        read: false,
        createdAt: old26h,
      },
      {
        userId: 'u-disabled',
        type: 'core.user.followed',
        title: 'Cara followed you',
        body: 'Tap to view profile',
        data: { url: '/users/cara' },
        read: false,
        createdAt: old26h,
      },
      {
        userId: 'u-fresh-only',
        type: 'chat.message.created',
        title: 'New message from Dan',
        body: 'Hey!',
        data: { url: '/chat/c1' },
        read: false,
        createdAt: recent2h,
      },
    ]);

    const sentRequests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const mockFetch = vi.fn(async (url: any, init: any) => {
      sentRequests.push({
        url: String(url),
        headers: init.headers,
        body: JSON.parse(init.body),
      });
      return new Response(JSON.stringify({ id: 'email_123' }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await runEmailDigestJob({
      db,
      now,
      resendApiKey: 're_test_key',
      resendFrom: 'Nebron <notifications@nebron.app>',
      webPublicUrl: 'https://nebron.app',
      authClient: {
        async getUserEmails(userIds) {
          return userIds.map((uid) => ({ userId: uid, email: `${uid}@nebron.test` }));
        },
      },
      fetchFn: mockFetch,
    });

    expect(result.sent).toBe(1);
    expect(result.errors).toEqual([]);
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0].url).toBe('https://api.resend.com/emails');
    expect(sentRequests[0].headers.Authorization).toBe('Bearer re_test_key');
    expect(sentRequests[0].body.to).toBe('u-due@nebron.test');
    expect(sentRequests[0].body.html).toContain('Alice liked your post');

    // Second immediate run does not double-send within 24h
    const secondRun = await runEmailDigestJob({
      db,
      now: new Date(now.getTime() + 60 * 60 * 1000),
      resendApiKey: 're_test_key',
      authClient: {
        async getUserEmails(userIds) {
          return userIds.map((uid) => ({ userId: uid, email: `${uid}@nebron.test` }));
        },
      },
      fetchFn: mockFetch,
    });
    expect(secondRun.sent).toBe(0);
    expect(sentRequests).toHaveLength(1);
  });

  it('records lastReadAt when user marks notifications read', async () => {
    const svc = new NotificationsService({ db });
    const created = await svc.createAndFanoutNotification({
      userId: 'u-mark-read',
      type: 'core.user.followed',
      title: 'Alice started following you',
      body: 'Tap to view profile',
    });
    expect(created).not.toBeNull();
    await svc.markRead('u-mark-read', created!.id);

    const prefs = await getNotificationPrefsCollection(db).findOne({ userId: 'u-mark-read' });
    expect(prefs?.lastReadAt).toBeInstanceOf(Date);
  });
});
