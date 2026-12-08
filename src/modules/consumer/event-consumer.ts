import os from 'node:os';
import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import type { Db } from 'mongodb';
import { env } from '../../config/env.js';
import { getDb } from '../../plugins/mongo.js';
import { getRedisClient } from '../../plugins/redis.js';
import {
  defaultCoreDirectoryClient,
  type CoreDirectoryClient,
  type CoreUserSummary,
} from '../core/core-client.js';
import {
  defaultNotificationsService,
  NotificationsService,
  type CreateNotificationInput,
} from '../notifications/service.js';

export interface ParsedStreamEvent {
  id: string;
  type: string;
  data: Record<string, any>;
}

function toDate(value: unknown): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function truncateSnippet(text: unknown, maxLength = 80): string {
  if (typeof text !== 'string') return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 3).trimEnd()}...`;
}

function formatActorName(
  actorId: string,
  usersMap: Map<string, CoreUserSummary>,
  fallbackName?: unknown
): { name: string; avatarUrl: string | null } {
  const user = usersMap.get(actorId);
  const resolved =
    user?.name?.trim() ||
    (typeof fallbackName === 'string' && fallbackName.trim()) ||
    user?.username ||
    'Someone';
  return {
    name: resolved,
    avatarUrl: user?.avatarUrl ?? null,
  };
}

async function resolveActorsMap(
  coreClient: CoreDirectoryClient,
  actorIds: string[]
): Promise<Map<string, CoreUserSummary>> {
  const unique = Array.from(new Set(actorIds.filter(Boolean)));
  const map = new Map<string, CoreUserSummary>();
  if (unique.length === 0) return map;
  const users = await coreClient.getUsersBatch(unique);
  for (const user of users) {
    map.set(user.userId, user);
  }
  return map;
}

async function isActorBlockedForRecipient(
  coreClient: CoreDirectoryClient,
  recipientId: string,
  actorId: string
): Promise<boolean> {
  if (!recipientId || !actorId || recipientId === actorId) return false;
  const blockedIds = await coreClient.getBlockedIds(recipientId);
  return blockedIds.includes(actorId);
}

export interface HandleNotificationEventDeps {
  db?: Db;
  redis?: Redis;
  coreClient?: CoreDirectoryClient;
  notificationsService?: NotificationsService;
}

export async function handleNotificationEvent(
  eventType: string,
  rawData: unknown,
  deps: HandleNotificationEventDeps = {}
): Promise<number> {
  const data = (rawData && typeof rawData === 'object' ? rawData : {}) as Record<string, any>;
  const coreClient = deps.coreClient ?? defaultCoreDirectoryClient;
  const notificationsService =
    deps.notificationsService ??
    (deps.db || deps.redis
      ? new NotificationsService({ db: deps.db ?? getDb(), redis: deps.redis })
      : defaultNotificationsService);

  const pending: Array<{ actorId: string; input: CreateNotificationInput }> = [];

  switch (eventType) {
    case 'chat.message.created': {
      const senderId = typeof data.senderId === 'string' ? data.senderId : '';
      const conversationId =
        typeof data.conversationId === 'string' ? data.conversationId : '';
      const rawRecipients: string[] = Array.isArray(data.recipientIds)
        ? data.recipientIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
        : typeof data.recipientId === 'string' && data.recipientId
          ? [data.recipientId]
          : [];
      const recipients = Array.from(new Set(rawRecipients)).filter((id) => id !== senderId);
      if (!senderId || !conversationId || recipients.length === 0) return 0;

      const actors = await resolveActorsMap(coreClient, [senderId]);
      const actor = formatActorName(senderId, actors, data.senderName);
      const isEncrypted = Boolean(data.encrypted);
      const snippet = truncateSnippet(data.bodyPreview ?? data.body, 120);
      const body = isEncrypted ? 'Sent an encrypted message' : snippet || 'Sent a message';
      const createdAt = toDate(data.at ?? data.createdAt);

      for (const userId of recipients) {
        pending.push({
          actorId: senderId,
          input: {
            userId,
            type: 'chat.message.created',
            title: `New message from ${actor.name}`,
            body,
            data: {
              url: `/chat/${conversationId}`,
              conversationId,
              messageId: data.messageId ? String(data.messageId) : undefined,
              senderId,
              actorId: senderId,
              actorName: actor.name,
              actorAvatarUrl: actor.avatarUrl,
            },
            createdAt,
          },
        });
      }
      break;
    }

    case 'voice.call.ringing': {
      const callerId = typeof data.callerId === 'string' ? data.callerId : '';
      const calleeId = typeof data.calleeId === 'string' ? data.calleeId : '';
      const callId = typeof data.callId === 'string' ? data.callId : '';
      if (!callerId || !calleeId || !callId || callerId === calleeId) return 0;

      const actors = await resolveActorsMap(coreClient, [callerId]);
      const actor = formatActorName(callerId, actors, data.callerName);

      pending.push({
        actorId: callerId,
        input: {
          userId: calleeId,
          type: 'voice.call.ringing',
          title: `Incoming call from ${actor.name}`,
          body: 'Tap to answer call',
          data: {
            url: `/incoming-call/${callId}`,
            callId,
            callerId,
            roomName: typeof data.roomName === 'string' ? data.roomName : undefined,
            actorId: callerId,
            actorName: actor.name,
            actorAvatarUrl: actor.avatarUrl,
          },
          createdAt: toDate(data.startedAt ?? data.at),
        },
      });
      break;
    }

    case 'core.post.liked': {
      const actorId = typeof data.userId === 'string' ? data.userId : '';
      const recipientId = typeof data.authorId === 'string' ? data.authorId : '';
      const postId = typeof data.postId === 'string' ? data.postId : '';
      if (!actorId || !recipientId || !postId || actorId === recipientId) return 0;

      const actors = await resolveActorsMap(coreClient, [actorId]);
      const actor = formatActorName(actorId, actors, data.actorName);

      pending.push({
        actorId,
        input: {
          userId: recipientId,
          type: 'core.post.liked',
          title: `${actor.name} liked your post`,
          body: 'Tap to view your post',
          data: {
            url: `/posts/${postId}`,
            postId,
            actorId,
            actorName: actor.name,
            actorAvatarUrl: actor.avatarUrl,
          },
          createdAt: toDate(data.at),
        },
      });
      break;
    }

    case 'core.comment.created': {
      const actorId = typeof data.commentAuthorId === 'string' ? data.commentAuthorId : '';
      const recipientId = typeof data.postAuthorId === 'string' ? data.postAuthorId : '';
      const postId = typeof data.postId === 'string' ? data.postId : '';
      const commentId = typeof data.commentId === 'string' ? data.commentId : '';
      if (!actorId || !recipientId || (!postId && !data.reelId) || actorId === recipientId) return 0;

      const actors = await resolveActorsMap(coreClient, [actorId]);
      const actor = formatActorName(actorId, actors, data.actorName);
      const snippet = truncateSnippet(data.body, 80) || 'commented on your post';
      const isReel = data.targetType === 'reel' || Boolean(data.reelId);
      const targetId = isReel ? String(data.reelId || postId) : postId;

      pending.push({
        actorId,
        input: {
          userId: recipientId,
          type: 'core.comment.created',
          title: `${actor.name} commented: ${snippet}`,
          body: snippet,
          data: {
            url: isReel ? `/reels/${targetId}` : `/posts/${targetId}`,
            postId: postId || undefined,
            reelId: typeof data.reelId === 'string' ? data.reelId : undefined,
            commentId: commentId || undefined,
            actorId,
            actorName: actor.name,
            actorAvatarUrl: actor.avatarUrl,
          },
          createdAt: toDate(data.at),
        },
      });
      break;
    }

    case 'core.user.followed': {
      const followerId = typeof data.followerId === 'string' ? data.followerId : '';
      const followingId = typeof data.followingId === 'string' ? data.followingId : '';
      if (!followerId || !followingId || followerId === followingId) return 0;

      const actors = await resolveActorsMap(coreClient, [followerId]);
      const actor = formatActorName(followerId, actors, data.actorName);

      pending.push({
        actorId: followerId,
        input: {
          userId: followingId,
          type: 'core.user.followed',
          title: `${actor.name} started following you`,
          body: 'Tap to view profile',
          data: {
            url: `/users/${followerId}`,
            followerId,
            actorId: followerId,
            actorName: actor.name,
            actorAvatarUrl: actor.avatarUrl,
          },
          createdAt: toDate(data.at),
        },
      });
      break;
    }

    case 'core.live.started': {
      const hostId = typeof data.hostId === 'string' ? data.hostId : '';
      const streamId = typeof data.streamId === 'string' ? data.streamId : '';
      if (!hostId || !streamId) return 0;

      const rawFollowers: string[] = Array.isArray(data.followerIds)
        ? data.followerIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
        : await coreClient.getFollowerIds(hostId);
      const followers = Array.from(new Set(rawFollowers)).filter((id) => id !== hostId);
      if (followers.length === 0) return 0;

      const actors = await resolveActorsMap(coreClient, [hostId]);
      const actor = formatActorName(hostId, actors, data.hostName);
      const liveTitle = truncateSnippet(data.title, 100) || 'Tap to watch live stream';
      const createdAt = toDate(data.at);

      for (const followerId of followers) {
        pending.push({
          actorId: hostId,
          input: {
            userId: followerId,
            type: 'core.live.started',
            title: `${actor.name} is live now`,
            body: liveTitle,
            data: {
              url: `/live/${streamId}`,
              streamId,
              hostId,
              category: typeof data.category === 'string' ? data.category : undefined,
              actorId: hostId,
              actorName: actor.name,
              actorAvatarUrl: actor.avatarUrl,
            },
            createdAt,
          },
        });
      }
      break;
    }

    default:
      return 0;
  }

  let createdCount = 0;
  for (const item of pending) {
    const blocked = await isActorBlockedForRecipient(coreClient, item.input.userId, item.actorId);
    if (blocked) continue;
    const saved = await notificationsService.createAndFanoutNotification(item.input);
    if (saved) createdCount += 1;
  }
  return createdCount;
}

export interface NotificationsStreamConsumerOptions {
  redisUrl?: string;
  streamName?: string;
  groupName?: string;
  consumerName?: string;
  dlqStream?: string;
  maxRetries?: number;
  blockTimeoutMs?: number;
}

export class NotificationsEventConsumer {
  private redis: Redis | null = null;
  private isRunning = false;
  private loopPromise: Promise<void> | null = null;
  private readonly redisUrl: string;
  private readonly streamName: string;
  private readonly groupName: string;
  private readonly consumerName: string;
  private readonly dlqStream: string;
  private readonly maxRetries: number;
  private readonly blockTimeoutMs: number;
  private readonly retryCounts = new Map<string, number>();

  constructor(options: NotificationsStreamConsumerOptions = {}) {
    this.redisUrl = options.redisUrl ?? env.REDIS_URL;
    this.streamName = options.streamName ?? env.EVENTS_STREAM;
    this.groupName = options.groupName ?? env.CONSUMER_GROUP;
    this.consumerName =
      options.consumerName ?? `${os.hostname()}-${crypto.randomUUID().slice(0, 8)}`;
    this.dlqStream = options.dlqStream ?? `${this.streamName}.notifications.dlq`;
    this.maxRetries = options.maxRetries ?? 3;
    this.blockTimeoutMs = options.blockTimeoutMs ?? 2000;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;

    this.redis = new Redis(this.redisUrl, {
      maxRetriesPerRequest: null,
      lazyConnect: false,
    });

    this.isRunning = true;
    await this.initConsumerGroup();
    this.loopPromise = this.consumeLoop();
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
    if (this.redis) {
      try {
        await this.redis.quit();
      } catch {
        this.redis.disconnect();
      }
      this.redis = null;
    }
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
  }

  private async initConsumerGroup(): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.xgroup('CREATE', this.streamName, this.groupName, '$', 'MKSTREAM');
    } catch (err: any) {
      if (!err?.message?.includes('BUSYGROUP')) {
        console.error('[NotificationsConsumer] Failed to create consumer group:', err?.message);
      }
    }
  }

  public parseMessage(messageId: string, rawFields: string[]): ParsedStreamEvent {
    const fields: Record<string, string> = {};
    for (let i = 0; i < rawFields.length; i += 2) {
      fields[rawFields[i]] = rawFields[i + 1];
    }

    if (fields.event) {
      try {
        const parsed = JSON.parse(fields.event);
        return {
          id: messageId,
          type: parsed.type || fields.type || 'unknown',
          data: parsed.payload || parsed.data || parsed,
        };
      } catch {
        // fall through
      }
    }

    if (fields.payload) {
      try {
        const parsed = JSON.parse(fields.payload);
        return {
          id: messageId,
          type: fields.type || parsed.type || 'unknown',
          data: parsed.payload || parsed.data || parsed,
        };
      } catch {
        // fall through
      }
    }

    if (fields.type) {
      let data: any = fields.data;
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch {
          // keep string
        }
      }
      if (!data) {
        const { type: _t, ...rest } = fields;
        data = rest;
      }
      return { id: messageId, type: fields.type, data };
    }

    return { id: messageId, type: 'unknown', data: fields };
  }

  private async consumeLoop(): Promise<void> {
    while (this.isRunning && this.redis) {
      try {
        const response = (await (this.redis as any).xreadgroup(
          'GROUP',
          this.groupName,
          this.consumerName,
          'BLOCK',
          this.blockTimeoutMs,
          'COUNT',
          20,
          'STREAMS',
          this.streamName,
          '>'
        )) as [string, [string, string[]][]][] | null;

        if (!response || response.length === 0) continue;

        const cacheRedis = getRedisClient();
        for (const [, messages] of response) {
          for (const [messageId, rawFields] of messages) {
            const event = this.parseMessage(messageId, rawFields);
            try {
              await handleNotificationEvent(event.type, event.data, {
                db: getDb(),
                redis: cacheRedis,
              });
              await this.redis.xack(this.streamName, this.groupName, messageId);
              this.retryCounts.delete(messageId);
            } catch (err: any) {
              const retries = (this.retryCounts.get(messageId) ?? 0) + 1;
              this.retryCounts.set(messageId, retries);
              if (retries >= this.maxRetries) {
                await this.redis.xadd(
                  this.dlqStream,
                  '*',
                  'type',
                  event.type,
                  'payload',
                  JSON.stringify(event.data),
                  'error',
                  String(err?.message ?? 'unknown')
                );
                await this.redis.xack(this.streamName, this.groupName, messageId);
                this.retryCounts.delete(messageId);
              }
            }
          }
        }
      } catch (err: any) {
        if (!this.isRunning) break;
        console.error('[NotificationsConsumer] Loop error:', err?.message);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }
}

export const notificationsEventConsumer = new NotificationsEventConsumer();
