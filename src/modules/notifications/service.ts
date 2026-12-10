import { ObjectId, type Db, type Filter } from 'mongodb';
import type { Redis } from 'ioredis';
import {
  getDb,
  getNotificationPrefsCollection,
  getNotificationsCollection,
  type NotificationDocument,
} from '../../plugins/mongo.js';
import { getRedisClient } from '../../plugins/redis.js';
import { BadRequestError, NotFoundError } from '../../utils/errors.js';
import {
  defaultPreferencesService,
  isNotificationTypeMuted,
  PreferencesService,
} from '../preferences/service.js';
import {
  NoopPushDispatcher,
  type PushDispatcher,
  type SerializedNotification,
} from '../push/dispatcher.js';

export interface CreateNotificationInput {
  userId: string;
  type: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  createdAt?: Date;
}

export interface ListNotificationsResult {
  notifications: SerializedNotification[];
  hasMore: boolean;
  nextCursor: string | null;
  unreadCount: number;
}

export function serializeNotification(doc: NotificationDocument): SerializedNotification {
  return {
    id: doc._id ? doc._id.toString() : '',
    userId: doc.userId,
    type: doc.type,
    title: doc.title,
    body: doc.body,
    data: doc.data ?? {},
    read: Boolean(doc.read),
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
  };
}

export interface NotificationsServiceDeps {
  db?: Db;
  redis?: Redis;
  preferencesService?: PreferencesService;
  pushDispatcher?: PushDispatcher;
}

export class NotificationsService {
  private readonly customDb?: Db;
  private readonly customRedis?: Redis;
  private readonly preferencesService: PreferencesService;
  private pushDispatcher: PushDispatcher;

  constructor(deps: NotificationsServiceDeps = {}) {
    this.customDb = deps.db;
    this.customRedis = deps.redis;
    this.preferencesService =
      deps.preferencesService ?? (deps.db ? new PreferencesService(deps.db) : defaultPreferencesService);
    this.pushDispatcher = deps.pushDispatcher ?? new NoopPushDispatcher();
  }

  public setPushDispatcher(dispatcher: PushDispatcher): void {
    this.pushDispatcher = dispatcher;
  }

  private col() {
    return getNotificationsCollection(this.customDb ?? getDb());
  }

  private redis(): Redis | null {
    if (this.customRedis) return this.customRedis;
    try {
      return getRedisClient();
    } catch {
      return null;
    }
  }

  async getUnreadCount(userId: string): Promise<number> {
    return this.col().countDocuments({ userId, read: false });
  }

  async listNotifications(
    userId: string,
    options: { limit?: number; before?: string; unreadOnly?: boolean } = {}
  ): Promise<ListNotificationsResult> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
    const filter: Filter<NotificationDocument> = { userId };
    if (options.unreadOnly) {
      filter.read = false;
    }

    if (options.before && options.before.trim()) {
      const before = options.before.trim();
      if (ObjectId.isValid(before)) {
        filter._id = { $lt: new ObjectId(before) };
      } else {
        const parsedDate = new Date(before);
        if (Number.isNaN(parsedDate.getTime())) {
          throw new BadRequestError('Invalid before cursor', 'invalid_cursor');
        }
        filter.createdAt = { $lt: parsedDate };
      }
    }

    const [docs, unreadCount] = await Promise.all([
      this.col()
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1)
        .toArray(),
      this.getUnreadCount(userId),
    ]);

    const hasMore = docs.length > limit;
    const sliced = hasMore ? docs.slice(0, limit) : docs;
    const notifications = sliced.map(serializeNotification);
    const last = notifications[notifications.length - 1];

    return {
      notifications,
      hasMore,
      nextCursor: hasMore && last ? last.id : null,
      unreadCount,
    };
  }

  private async recordLastReadAt(userId: string, readAt: Date = new Date()): Promise<void> {
    await getNotificationPrefsCollection(this.customDb ?? getDb())
      .updateOne(
        { userId },
        {
          $set: { lastReadAt: readAt, updatedAt: readAt },
          $setOnInsert: {
            userId,
            emailDigest: false,
            pushEnabled: true,
            mutedTypes: [],
          },
        },
        { upsert: true }
      )
      .catch(() => {});
  }

  async markRead(
    userId: string,
    notificationId: string
  ): Promise<{ notification: SerializedNotification; unreadCount: number }> {
    if (!ObjectId.isValid(notificationId)) {
      throw new BadRequestError('Invalid notification ID', 'invalid_notification_id');
    }

    const _id = new ObjectId(notificationId);
    const updated = await this.col().findOneAndUpdate(
      { _id, userId },
      { $set: { read: true } },
      { returnDocument: 'after' }
    );

    if (!updated) {
      throw new NotFoundError('Notification not found', 'notification_not_found');
    }

    await this.recordLastReadAt(userId);
    const unreadCount = await this.getUnreadCount(userId);
    return {
      notification: serializeNotification(updated),
      unreadCount,
    };
  }

  async markAllRead(userId: string): Promise<{ updatedCount: number; unreadCount: number }> {
    const res = await this.col().updateMany({ userId, read: false }, { $set: { read: true } });
    await this.recordLastReadAt(userId);
    return {
      updatedCount: res.modifiedCount,
      unreadCount: 0,
    };
  }

  async createAndFanoutNotification(
    input: CreateNotificationInput
  ): Promise<SerializedNotification | null> {
    const prefs = await this.preferencesService.getPreferences(input.userId);
    if (isNotificationTypeMuted(prefs.mutedTypes, input.type)) {
      return null;
    }

    const doc: NotificationDocument = {
      userId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body,
      data: input.data ?? {},
      read: false,
      createdAt: input.createdAt ?? new Date(),
    };

    const insertRes = await this.col().insertOne(doc);
    doc._id = insertRes.insertedId;
    const serialized = serializeNotification(doc);
    const unreadCount = await this.getUnreadCount(input.userId);

    const redisClient = this.redis();
    let presenceState: string | null = null;
    if (redisClient) {
      presenceState = await redisClient.get(`presence:state:${input.userId}`).catch(() => null);
    }
    const isFocusDnd = presenceState === 'focus';
    const isAway = presenceState === 'away';

    if (redisClient) {
      await redisClient
        .publish(
          `ws:user:${input.userId}`,
          JSON.stringify({
            type: 'notification.created',
            payload: {
              notification: serialized,
              unreadCount,
              presenceState: presenceState ?? 'active',
              dndSuppressed: isFocusDnd,
              muteSound: isFocusDnd || isAway,
            },
          })
        )
        .catch(() => {});
    }

    // DND (focus) suppresses Web Push & Mobile Push while still persisting to DB.
    // Hidden and away still receive push notifications normally.
    if (prefs.pushEnabled && !isFocusDnd) {
      await this.pushDispatcher
        .dispatch({
          userId: input.userId,
          notification: serialized,
        })
        .catch(() => {});
    }

    return serialized;
  }
}

export const defaultNotificationsService = new NotificationsService();
