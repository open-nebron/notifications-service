import * as webpushNamespace from 'web-push';
import type { Db } from 'mongodb';
import { getDb, getPushSubscriptionsCollection } from '../../plugins/mongo.js';
import type { PushDispatchInput, PushDispatcher } from './dispatcher.js';
import { defaultVapidKeyManager, type VapidKeyManager } from './vapid.js';

const webpush = (
  (webpushNamespace as unknown as { default?: typeof webpushNamespace }).default ?? webpushNamespace
) as typeof webpushNamespace;

export interface SubscribeWebPushInput {
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface SerializedPushSubscription {
  id: string;
  userId: string;
  endpoint: string;
  createdAt: string;
}

export type WebPushSendFn = (
  subscription: webpushNamespace.PushSubscription,
  payload: string
) => Promise<unknown>;

export interface WebPushServiceDeps {
  db?: Db;
  vapidManager?: VapidKeyManager;
  sendNotificationFn?: WebPushSendFn;
}

export class WebPushService implements PushDispatcher {
  private readonly customDb?: Db;
  private readonly vapidManager: VapidKeyManager;
  private readonly sendNotificationFn: WebPushSendFn;

  constructor(deps: WebPushServiceDeps = {}) {
    this.customDb = deps.db;
    this.vapidManager = deps.vapidManager ?? defaultVapidKeyManager;
    this.sendNotificationFn =
      deps.sendNotificationFn ??
      ((sub, payload) => webpush.sendNotification(sub, payload));
  }

  private col() {
    return getPushSubscriptionsCollection(this.customDb ?? getDb());
  }

  async getVapidPublicKey(): Promise<string> {
    try {
      return this.vapidManager.getPublicKey();
    } catch {
      const keys = await this.vapidManager.init(this.customDb);
      return keys.publicKey;
    }
  }

  async subscribe(input: SubscribeWebPushInput): Promise<SerializedPushSubscription> {
    const now = new Date();
    const updated = await this.col().findOneAndUpdate(
      { endpoint: input.endpoint },
      {
        $set: {
          userId: input.userId,
          p256dh: input.p256dh,
          auth: input.auth,
        },
        $setOnInsert: {
          endpoint: input.endpoint,
          createdAt: now,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    return {
      id: updated?._id?.toString() ?? '',
      userId: input.userId,
      endpoint: input.endpoint,
      createdAt: (updated?.createdAt ?? now).toISOString(),
    };
  }

  async unsubscribe(userId: string, endpoint: string): Promise<boolean> {
    const res = await this.col().deleteOne({ userId, endpoint });
    return res.deletedCount > 0;
  }

  async dispatch(input: PushDispatchInput): Promise<void> {
    const subscriptions = await this.col().find({ userId: input.userId }).toArray();
    if (subscriptions.length === 0) return;

    await this.getVapidPublicKey();

    const payload = JSON.stringify({
      title: input.notification.title,
      body: input.notification.body,
      tag: input.notification.type,
      data: {
        ...input.notification.data,
        notificationId: input.notification.id,
        type: input.notification.type,
        url:
          typeof input.notification.data?.url === 'string'
            ? input.notification.data.url
            : '/',
      },
    });

    await Promise.all(
      subscriptions.map(async (sub) => {
        try {
          await this.sendNotificationFn(
            {
              endpoint: sub.endpoint,
              keys: {
                p256dh: sub.p256dh,
                auth: sub.auth,
              },
            },
            payload
          );
        } catch (err: any) {
          const statusCode = err?.statusCode ?? err?.status;
          if (statusCode === 410 || statusCode === 404) {
            await this.col().deleteOne({ endpoint: sub.endpoint }).catch(() => {});
          }
        }
      })
    );
  }
}

export const defaultWebPushService = new WebPushService();
