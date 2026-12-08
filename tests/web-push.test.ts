import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import * as jose from 'jose';
import * as webpushNamespace from 'web-push';
const webpush = (
  (webpushNamespace as unknown as { default?: typeof webpushNamespace }).default ?? webpushNamespace
) as typeof webpushNamespace;
import type { FastifyInstance } from 'fastify';
import type { Db } from 'mongodb';
import {
  connectMongo,
  closeMongo,
  getPushSubscriptionsCollection,
} from '../src/plugins/mongo.js';
import { jwksService } from '../src/plugins/jwt.js';
import { VapidKeyManager } from '../src/modules/push/vapid.js';
import { WebPushService } from '../src/modules/push/web-push.js';
import { NotificationsService } from '../src/modules/notifications/service.js';
import { PreferencesService } from '../src/modules/preferences/service.js';
import { buildApp } from '../src/app.js';

describe('Web Push & VAPID (NOTIF-2)', () => {
  let db: Db;
  let mongoUrl: string;
  let app: FastifyInstance;
  let privateKey: jose.KeyLike;
  let vapidManager: VapidKeyManager;

  async function signUserToken(userId: string): Promise<string> {
    return new jose.SignJWT({ sub: userId, email: `${userId}@nebron.test`, sid: 'sess-webpush' })
      .setProtectedHeader({ alg: 'RS256', kid: 'webpush-key' })
      .setIssuer('nebron-auth')
      .setAudience(['core', 'notifications'])
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  beforeAll(async () => {
    await closeMongo();
    const dbName = `test_notif_webpush_${crypto.randomUUID().replace(/-/g, '')}`;
    mongoUrl = `mongodb://localhost:27017/${dbName}`;
    const conn = await connectMongo(mongoUrl);
    db = conn.db;

    const kp = await jose.generateKeyPair('RS256');
    privateKey = kp.privateKey;
    const publicJwk = await jose.exportJWK(kp.publicKey);
    publicJwk.kid = 'webpush-key';
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';
    jwksService.setLocalJwks({ keys: [publicJwk as jose.JWK] });

    vapidManager = new VapidKeyManager();
    await vapidManager.init(db);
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

  beforeEach(async () => {
    await db.collection('push_subscriptions').deleteMany({});
    await db.collection('notifications').deleteMany({});
    await db.collection('notification_prefs').deleteMany({});
  });

  it('exposes generated VAPID public key via GET /push/vapid-public-key and persists /push/subscribe', async () => {
    const webPushService = new WebPushService({ db, vapidManager });
    const preferencesService = new PreferencesService(db);
    const notificationsService = new NotificationsService({
      db,
      preferencesService,
      pushDispatcher: webPushService,
    });
    app = await buildApp({ notificationsService, preferencesService, webPushService });

    const keyRes = await app.inject({ method: 'GET', url: '/push/vapid-public-key' });
    expect(keyRes.statusCode).toBe(200);
    const { publicKey } = keyRes.json();
    expect(typeof publicKey).toBe('string');
    expect(publicKey.length).toBeGreaterThan(20);

    // Unauthenticated subscribe fails
    const unauthRes = await app.inject({
      method: 'POST',
      url: '/push/subscribe',
      payload: { endpoint: 'https://push.example.com/sub1', keys: { p256dh: 'p1', auth: 'a1' } },
    });
    expect(unauthRes.statusCode).toBe(401);

    // Authenticated subscribe succeeds
    const token = await signUserToken('user-web-1');
    const subRes = await app.inject({
      method: 'POST',
      url: '/push/subscribe',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        endpoint: 'https://push.example.com/sub1',
        keys: { p256dh: 'p256dh-key-1', auth: 'auth-secret-1' },
      },
    });
    expect(subRes.statusCode).toBe(201);
    expect(subRes.json().ok).toBe(true);

    const stored = await getPushSubscriptionsCollection(db).findOne({
      endpoint: 'https://push.example.com/sub1',
    });
    expect(stored?.userId).toBe('user-web-1');
    expect(stored?.p256dh).toBe('p256dh-key-1');
    expect(stored?.auth).toBe('auth-secret-1');

    await app.close();
  });

  it('sends web push payload and removes expired subscriptions on 410 Gone', async () => {
    const sentPayloads: Array<{ endpoint: string; payload: any }> = [];
    const keys = webpush.generateVAPIDKeys();
    const localVapid = new VapidKeyManager();
    localVapid.setKeysForTest(keys);

    const webPushService = new WebPushService({
      db,
      vapidManager: localVapid,
      sendNotificationFn: async (sub, payload) => {
        if (sub.endpoint.includes('expired')) {
          const err: any = new Error('Gone');
          err.statusCode = 410;
          throw err;
        }
        sentPayloads.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
      },
    });

    await webPushService.subscribe({
      userId: 'user-web-2',
      endpoint: 'https://push.example.com/active',
      p256dh: 'p-active',
      auth: 'a-active',
    });
    await webPushService.subscribe({
      userId: 'user-web-2',
      endpoint: 'https://push.example.com/expired',
      p256dh: 'p-expired',
      auth: 'a-expired',
    });

    const preferencesService = new PreferencesService(db);
    const notificationsService = new NotificationsService({
      db,
      preferencesService,
      pushDispatcher: webPushService,
    });

    await notificationsService.createAndFanoutNotification({
      userId: 'user-web-2',
      type: 'chat.message.created',
      title: 'New message from Alice',
      body: 'Hello!',
      data: { url: '/chat/conv-42', conversationId: 'conv-42' },
    });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].endpoint).toBe('https://push.example.com/active');
    expect(sentPayloads[0].payload.title).toBe('New message from Alice');
    expect(sentPayloads[0].payload.data.url).toBe('/chat/conv-42');

    // Expired subscription (410) was deleted, active remains
    const remaining = await getPushSubscriptionsCollection(db)
      .find({ userId: 'user-web-2' })
      .toArray();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].endpoint).toBe('https://push.example.com/active');
  });
});
