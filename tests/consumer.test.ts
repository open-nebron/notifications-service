import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import type { Db } from 'mongodb';
import { Redis } from 'ioredis';
import { connectMongo, closeMongo, getNotificationsCollection } from '../src/plugins/mongo.js';
import {
  NotificationsEventConsumer,
  handleNotificationEvent,
} from '../src/modules/consumer/event-consumer.js';
import type { CoreDirectoryClient } from '../src/modules/core/core-client.js';
import { PreferencesService } from '../src/modules/preferences/service.js';
import { NotificationsService } from '../src/modules/notifications/service.js';
import type { PushDispatcher, PushDispatchInput } from '../src/modules/push/dispatcher.js';

describe('Notifications Event Consumer & Fanout (NOTIF-1)', () => {
  let db: Db;
  let mongoUrl: string;
  let redis: Redis;
  let subscriber: Redis;

  const mockCoreClient: CoreDirectoryClient = {
    async getUsersBatch(userIds: string[]) {
      const directory: Record<string, { name: string; username: string; avatarUrl: string | null }> = {
        'user-alice': { name: 'Alice Patel', username: 'alice', avatarUrl: 'https://cdn/alice.jpg' },
        'user-bob': { name: 'Bob Singh', username: 'bob', avatarUrl: null },
      };
      return userIds
        .filter((id) => directory[id])
        .map((id) => ({
          userId: id,
          name: directory[id].name,
          username: directory[id].username,
          avatarUrl: directory[id].avatarUrl,
        }));
    },
    async getBlockedIds(userId: string) {
      if (userId === 'user-blocked-receiver') return ['user-alice'];
      return [];
    },
    async getFollowerIds(userId: string) {
      if (userId === 'user-alice') return ['user-bob', 'user-blocked-receiver', 'user-alice'];
      return [];
    },
  };

  beforeAll(async () => {
    await closeMongo();
    const dbName = `test_notif_consumer_${crypto.randomUUID().replace(/-/g, '')}`;
    mongoUrl = `mongodb://localhost:27017/${dbName}`;
    const conn = await connectMongo(mongoUrl);
    db = conn.db;

    const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
    redis = new Redis(redisUrl);
    subscriber = new Redis(redisUrl);
    await redis.ping();
  });

  afterAll(async () => {
    try {
      await subscriber.quit();
    } catch {
      // ignore
    }
    try {
      await redis.quit();
    } catch {
      // ignore
    }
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

  it('parses both {type, payload} and {event} Redis stream record formats', () => {
    const consumer = new NotificationsEventConsumer();
    const a = consumer.parseMessage('1-0', [
      'type',
      'core.post.liked',
      'payload',
      JSON.stringify({ postId: 'p1', authorId: 'u2', userId: 'u1', at: '2026-01-01T00:00:00Z' }),
    ]);
    expect(a.type).toBe('core.post.liked');
    expect(a.data.postId).toBe('p1');

    const b = consumer.parseMessage('2-0', [
      'event',
      JSON.stringify({
        type: 'chat.message.created',
        payload: { conversationId: 'c1', senderId: 'u1', recipientIds: ['u2'] },
      }),
    ]);
    expect(b.type).toBe('chat.message.created');
    expect(b.data.conversationId).toBe('c1');
  });

  it('translates all 6 nebron.events types, publishes to ws:user, and triggers push dispatcher', async () => {
    const dispatched: PushDispatchInput[] = [];
    const pushDispatcher: PushDispatcher = {
      async dispatch(input) {
        dispatched.push(input);
      },
    };
    const preferencesService = new PreferencesService(db);
    const notificationsService = new NotificationsService({
      db,
      redis,
      preferencesService,
      pushDispatcher,
    });

    const receivedWs: Array<{ type: string; payload: any }> = [];
    await subscriber.subscribe('ws:user:user-bob');
    subscriber.on('message', (_ch, msg) => {
      receivedWs.push(JSON.parse(msg));
    });

    const deps = { db, redis, coreClient: mockCoreClient, notificationsService };

    await handleNotificationEvent(
      'chat.message.created',
      {
        messageId: 'm1',
        conversationId: 'conv-1',
        senderId: 'user-alice',
        recipientIds: ['user-bob'],
        bodyPreview: 'Hello from web!',
        encrypted: false,
        at: '2026-12-08T10:00:00Z',
      },
      deps
    );
    await handleNotificationEvent(
      'voice.call.ringing',
      {
        callId: 'call-1',
        callerId: 'user-alice',
        calleeId: 'user-bob',
        roomName: 'room-1',
        startedAt: '2026-12-08T10:01:00Z',
      },
      deps
    );
    await handleNotificationEvent(
      'core.post.liked',
      {
        postId: 'post-1',
        authorId: 'user-bob',
        userId: 'user-alice',
        at: '2026-12-08T10:02:00Z',
      },
      deps
    );
    await handleNotificationEvent(
      'core.comment.created',
      {
        commentId: 'c-1',
        postId: 'post-1',
        commentAuthorId: 'user-alice',
        postAuthorId: 'user-bob',
        body: 'Super cool post!',
        at: '2026-12-08T10:03:00Z',
      },
      deps
    );
    await handleNotificationEvent(
      'core.user.followed',
      {
        followerId: 'user-alice',
        followingId: 'user-bob',
        at: '2026-12-08T10:04:00Z',
      },
      deps
    );
    await handleNotificationEvent(
      'core.live.started',
      {
        streamId: 'live-1',
        hostId: 'user-alice',
        title: 'Evening Q&A',
        category: 'talk',
        at: '2026-12-08T10:05:00Z',
      },
      deps
    );

    // Small settle wait for Redis pub/sub delivery
    await new Promise((resolve) => setTimeout(resolve, 100));

    const saved = await getNotificationsCollection(db)
      .find({ userId: 'user-bob' })
      .sort({ createdAt: 1 })
      .toArray();

    expect(saved.map((n) => n.title)).toEqual([
      'New message from Alice Patel',
      'Incoming call from Alice Patel',
      'Alice Patel liked your post',
      'Alice Patel commented: Super cool post!',
      'Alice Patel started following you',
      'Alice Patel is live now',
    ]);
    expect(saved.map((n) => n.data.url)).toEqual([
      '/chat/conv-1',
      '/incoming-call/call-1',
      '/posts/post-1',
      '/posts/post-1',
      '/users/user-alice',
      '/live/live-1',
    ]);

    // Blocked receiver should have 0 notifications from live stream
    const blockedCount = await getNotificationsCollection(db).countDocuments({
      userId: 'user-blocked-receiver',
    });
    expect(blockedCount).toBe(0);

    // All 6 sent to ws:user:user-bob & pushDispatcher
    expect(receivedWs.filter((m) => m.type === 'notification.created')).toHaveLength(6);
    expect(dispatched).toHaveLength(6);

    await subscriber.unsubscribe('ws:user:user-bob');
  });

  it('respects mutedTypes, pushEnabled=false, self-actions, and encrypted message bodies', async () => {
    const dispatched: PushDispatchInput[] = [];
    const preferencesService = new PreferencesService(db);
    const notificationsService = new NotificationsService({
      db,
      redis,
      preferencesService,
      pushDispatcher: {
        async dispatch(input) {
          dispatched.push(input);
        },
      },
    });
    const deps = { db, redis, coreClient: mockCoreClient, notificationsService };

    await preferencesService.updatePreferences('user-bob', {
      pushEnabled: false,
      mutedTypes: ['core.post.liked'],
    });

    // Self-like ignored
    const selfCount = await handleNotificationEvent(
      'core.post.liked',
      { postId: 'p1', authorId: 'user-bob', userId: 'user-bob', at: new Date().toISOString() },
      deps
    );
    expect(selfCount).toBe(0);

    // Muted type skipped completely
    const mutedCount = await handleNotificationEvent(
      'core.post.liked',
      { postId: 'p1', authorId: 'user-bob', userId: 'user-alice', at: new Date().toISOString() },
      deps
    );
    expect(mutedCount).toBe(0);

    // Encrypted message saves in-app with generic body, skips push because pushEnabled=false
    const msgCount = await handleNotificationEvent(
      'chat.message.created',
      {
        messageId: 'm-enc',
        conversationId: 'conv-enc',
        senderId: 'user-alice',
        recipientIds: ['user-bob'],
        encrypted: true,
        bodyPreview: 'SHOULD_NOT_APPEAR',
        at: new Date().toISOString(),
      },
      deps
    );
    expect(msgCount).toBe(1);
    const docs = await getNotificationsCollection(db).find({ userId: 'user-bob' }).toArray();
    expect(docs).toHaveLength(1);
    expect(docs[0].body).toBe('Sent an encrypted message');
    expect(dispatched).toHaveLength(0);
  });
});
