import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import * as jose from 'jose';
import type { FastifyInstance } from 'fastify';
import type { Db } from 'mongodb';
import {
  connectMongo,
  closeMongo,
  getNotificationsCollection,
} from '../src/plugins/mongo.js';
import { jwksService } from '../src/plugins/jwt.js';
import { NotificationsService } from '../src/modules/notifications/service.js';
import { PreferencesService } from '../src/modules/preferences/service.js';
import { buildApp } from '../src/app.js';

describe('Notifications & Preferences Routes (NOTIF-1)', () => {
  let db: Db;
  let mongoUrl: string;
  let app: FastifyInstance;
  let privateKey: jose.KeyLike;
  let notificationsService: NotificationsService;

  async function signUserToken(userId: string): Promise<string> {
    return new jose.SignJWT({ sub: userId, email: `${userId}@nebron.test`, sid: 'sess-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer('nebron-auth')
      .setAudience(['core', 'notifications'])
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  beforeAll(async () => {
    await closeMongo();
    const dbName = `test_notif_routes_${crypto.randomUUID().replace(/-/g, '')}`;
    mongoUrl = `mongodb://localhost:27017/${dbName}`;
    const conn = await connectMongo(mongoUrl);
    db = conn.db;

    const kp = await jose.generateKeyPair('RS256');
    privateKey = kp.privateKey;
    const publicJwk = await jose.exportJWK(kp.publicKey);
    publicJwk.kid = 'test-key';
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';
    jwksService.setLocalJwks({ keys: [publicJwk as jose.JWK] });

    const preferencesService = new PreferencesService(db);
    notificationsService = new NotificationsService({ db, preferencesService });
    app = await buildApp({ notificationsService, preferencesService });
  });

  afterAll(async () => {
    if (app) await app.close();
    try {
      const conn = await connectMongo(mongoUrl);
      await conn.db.dropDatabase();
    } catch {
      // ignore
    }
    await closeMongo();
  });

  it('creates required MongoDB collections and unique/query indexes', async () => {
    const notifIndexes = await db.collection('notifications').indexes();
    expect(notifIndexes.some((i) => i.name === 'idx_notifications_user_createdAt')).toBe(true);
    expect(notifIndexes.some((i) => i.name === 'idx_notifications_user_read')).toBe(true);

    const webPushIndexes = await db.collection('push_subscriptions').indexes();
    expect(
      webPushIndexes.some((i) => i.name === 'idx_push_subscriptions_endpoint_unique' && i.unique)
    ).toBe(true);

    const expoIndexes = await db.collection('expo_push_tokens').indexes();
    expect(
      expoIndexes.some((i) => i.name === 'idx_expo_push_tokens_token_unique' && i.unique)
    ).toBe(true);

    const prefsIndexes = await db.collection('notification_prefs').indexes();
    expect(
      prefsIndexes.some((i) => i.name === 'idx_notification_prefs_userId_unique' && i.unique)
    ).toBe(true);
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/notifications' });
    expect(res.statusCode).toBe(401);

    const prefRes = await app.inject({ method: 'GET', url: '/preferences' });
    expect(prefRes.statusCode).toBe(401);
  });

  it('reads and updates user notification preferences', async () => {
    const token = await signUserToken('user-pref-1');

    const getRes = await app.inject({
      method: 'GET',
      url: '/preferences',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toEqual({
      userId: 'user-pref-1',
      emailDigest: false,
      pushEnabled: true,
      mutedTypes: [],
    });

    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/preferences',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        emailDigest: true,
        pushEnabled: false,
        mutedTypes: ['core.post.liked', 'core.post.liked', 'voice.call.ringing'],
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json()).toEqual({
      userId: 'user-pref-1',
      emailDigest: true,
      pushEnabled: false,
      mutedTypes: ['core.post.liked', 'voice.call.ringing'],
    });
  });

  it('lists paginated notifications, tracks unread count, and marks single/all as read', async () => {
    const userId = 'user-list-1';
    const otherUserId = 'user-other-1';
    const token = await signUserToken(userId);
    const otherToken = await signUserToken(otherUserId);

    const now = Date.now();
    await getNotificationsCollection(db).insertMany([
      {
        userId,
        type: 'core.post.liked',
        title: 'Alice liked your post',
        body: 'Tap to view your post',
        data: { postId: 'p1' },
        read: false,
        createdAt: new Date(now - 3000),
      },
      {
        userId,
        type: 'core.user.followed',
        title: 'Bob started following you',
        body: 'Tap to view profile',
        data: { followerId: 'u-bob' },
        read: false,
        createdAt: new Date(now - 2000),
      },
      {
        userId,
        type: 'chat.message.created',
        title: 'New message from Cara',
        body: 'Hey!',
        data: { conversationId: 'c1' },
        read: false,
        createdAt: new Date(now - 1000),
      },
    ]);

    const page1 = await app.inject({
      method: 'GET',
      url: '/notifications?limit=2',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(page1.statusCode).toBe(200);
    const body1 = page1.json();
    expect(body1.notifications).toHaveLength(2);
    expect(body1.notifications[0].title).toBe('New message from Cara');
    expect(body1.hasMore).toBe(true);
    expect(body1.nextCursor).toBeTruthy();
    expect(body1.unreadCount).toBe(3);

    const page2 = await app.inject({
      method: 'GET',
      url: `/notifications?limit=2&before=${body1.nextCursor}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(page2.statusCode).toBe(200);
    expect(page2.json().notifications).toHaveLength(1);
    expect(page2.json().notifications[0].title).toBe('Alice liked your post');
    expect(page2.json().hasMore).toBe(false);

    // Other user cannot mark someone else's notification read
    const targetId = body1.notifications[0].id;
    const wrongUserRes = await app.inject({
      method: 'PATCH',
      url: `/notifications/${targetId}/read`,
      headers: { authorization: `Bearer ${otherToken}` },
    });
    expect(wrongUserRes.statusCode).toBe(404);

    // Invalid ID returns 400
    const badIdRes = await app.inject({
      method: 'PATCH',
      url: '/notifications/not-an-objectid/read',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(badIdRes.statusCode).toBe(400);

    // Mark single read decrements unreadCount
    const readOneRes = await app.inject({
      method: 'PATCH',
      url: `/notifications/${targetId}/read`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(readOneRes.statusCode).toBe(200);
    expect(readOneRes.json().notification.read).toBe(true);
    expect(readOneRes.json().unreadCount).toBe(2);

    const countRes = await app.inject({
      method: 'GET',
      url: '/notifications/unread-count',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(countRes.statusCode).toBe(200);
    expect(countRes.json()).toEqual({ unreadCount: 2 });

    // Mark all read sets unreadCount to 0
    const readAllRes = await app.inject({
      method: 'PATCH',
      url: '/notifications/read-all',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(readAllRes.statusCode).toBe(200);
    expect(readAllRes.json()).toEqual({ updatedCount: 2, unreadCount: 0 });
  });
});
