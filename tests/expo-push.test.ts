import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import crypto from 'node:crypto';
import * as jose from 'jose';
import type { FastifyInstance } from 'fastify';
import type { Db } from 'mongodb';
import {
  connectMongo,
  closeMongo,
  getExpoPushTokensCollection,
} from '../src/plugins/mongo.js';
import { jwksService } from '../src/plugins/jwt.js';
import {
  ExpoPushService,
  type ExpoPushClientLike,
} from '../src/modules/push/expo-push.js';
import { NotificationsService } from '../src/modules/notifications/service.js';
import { PreferencesService } from '../src/modules/preferences/service.js';
import { buildApp } from '../src/app.js';

describe('Expo Mobile Push & Receipts (NOTIF-3)', () => {
  let db: Db;
  let mongoUrl: string;
  let app: FastifyInstance;
  let privateKey: jose.KeyLike;

  async function signUserToken(userId: string): Promise<string> {
    return new jose.SignJWT({ sub: userId, email: `${userId}@nebron.test`, sid: 'sess-expo' })
      .setProtectedHeader({ alg: 'RS256', kid: 'expo-key' })
      .setIssuer('nebron-auth')
      .setAudience(['core', 'notifications'])
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  beforeAll(async () => {
    await closeMongo();
    const dbName = `test_notif_expo_${crypto.randomUUID().replace(/-/g, '')}`;
    mongoUrl = `mongodb://localhost:27017/${dbName}`;
    const conn = await connectMongo(mongoUrl);
    db = conn.db;

    const kp = await jose.generateKeyPair('RS256');
    privateKey = kp.privateKey;
    const publicJwk = await jose.exportJWK(kp.publicKey);
    publicJwk.kid = 'expo-key';
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';
    jwksService.setLocalJwks({ keys: [publicJwk as jose.JWK] });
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
    await db.collection('expo_push_tokens').deleteMany({});
    await db.collection('notifications').deleteMany({});
    await db.collection('notification_prefs').deleteMany({});
  });

  it('registers mobile Expo push token via POST /notifications/mobile/subscribe', async () => {
    const expoPushService = new ExpoPushService({ db, receiptCheckDelayMs: 0 });
    app = await buildApp({ expoPushService });

    const unauth = await app.inject({
      method: 'POST',
      url: '/notifications/mobile/subscribe',
      payload: { token: 'ExponentPushToken[abc123]', platform: 'android' },
    });
    expect(unauth.statusCode).toBe(401);

    const jwt = await signUserToken('user-mobile-1');
    const res = await app.inject({
      method: 'POST',
      url: '/notifications/mobile/subscribe',
      headers: { authorization: `Bearer ${jwt}` },
      payload: {
        token: 'ExponentPushToken[abc123]',
        platform: 'android',
        deviceName: 'Vivo V2502',
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().ok).toBe(true);
    expect(res.json().subscription.platform).toBe('android');

    const stored = await getExpoPushTokensCollection(db).findOne({
      token: 'ExponentPushToken[abc123]',
    });
    expect(stored?.userId).toBe('user-mobile-1');
    expect(stored?.deviceInfo.platform).toBe('android');
    expect(stored?.deviceInfo.deviceName).toBe('Vivo V2502');

    await app.close();
  });

  it('chunks Expo messages, sends {title, body, data:{url}}, and removes dead tokens via tickets + receipts', async () => {
    const sentMessages: any[] = [];
    const mockExpo: ExpoPushClientLike = {
      chunkPushNotifications: (msgs) => [msgs],
      sendPushNotificationsAsync: vi.fn(async (chunk) => {
        sentMessages.push(...chunk);
        return chunk.map((msg) =>
          msg.to === 'ExponentPushToken[deadTicket]'
            ? {
                status: 'error' as const,
                message: 'DeviceNotRegistered',
                details: { error: 'DeviceNotRegistered' as const },
              }
            : msg.to === 'ExponentPushToken[deadReceipt]'
              ? { status: 'ok' as const, id: 'receipt-dead' }
              : { status: 'ok' as const, id: 'receipt-alive' }
        );
      }),
      chunkPushNotificationReceiptIds: (ids) => [ids],
      getPushNotificationReceiptsAsync: vi.fn(async () => ({
        'receipt-alive': { status: 'ok' as const },
        'receipt-dead': {
          status: 'error' as const,
          message: 'Not registered',
          details: { error: 'DeviceNotRegistered' as const },
        },
      })),
    };

    const expoPushService = new ExpoPushService({
      db,
      expoClient: mockExpo,
      receiptCheckDelayMs: 0,
    });

    await expoPushService.subscribeMobile({
      userId: 'user-mobile-2',
      token: 'ExponentPushToken[alive]',
      platform: 'android',
    });
    await expoPushService.subscribeMobile({
      userId: 'user-mobile-2',
      token: 'ExponentPushToken[deadTicket]',
      platform: 'ios',
    });
    await expoPushService.subscribeMobile({
      userId: 'user-mobile-2',
      token: 'ExponentPushToken[deadReceipt]',
      platform: 'android',
    });

    const preferencesService = new PreferencesService(db);
    const notificationsService = new NotificationsService({
      db,
      preferencesService,
      pushDispatcher: expoPushService,
    });

    await notificationsService.createAndFanoutNotification({
      userId: 'user-mobile-2',
      type: 'chat.message.created',
      title: 'New message from Mahesh',
      body: 'Hey from web!',
      data: { url: '/chat/conv-99', conversationId: 'conv-99' },
    });

    expect(sentMessages).toHaveLength(3);
    expect(sentMessages[0].title).toBe('New message from Mahesh');
    expect(sentMessages[0].body).toBe('Hey from web!');
    expect(sentMessages[0].data.url).toBe('/chat/conv-99');

    // Ticket-level dead token removed immediately
    const afterTickets = await getExpoPushTokensCollection(db)
      .find({ userId: 'user-mobile-2' })
      .toArray();
    expect(afterTickets.map((t) => t.token).sort()).toEqual([
      'ExponentPushToken[alive]',
      'ExponentPushToken[deadReceipt]',
    ]);

    // Run Expo receipt checker -> deadReceipt removed cleanly
    const receiptRes = await expoPushService.checkReceipts(
      new Map([
        ['receipt-alive', 'ExponentPushToken[alive]'],
        ['receipt-dead', 'ExponentPushToken[deadReceipt]'],
      ])
    );
    expect(receiptRes.checkedCount).toBe(2);
    expect(receiptRes.removedTokens).toEqual(['ExponentPushToken[deadReceipt]']);

    const remaining = await getExpoPushTokensCollection(db)
      .find({ userId: 'user-mobile-2' })
      .toArray();
    expect(remaining.map((t) => t.token)).toEqual(['ExponentPushToken[alive]']);
  });
});
