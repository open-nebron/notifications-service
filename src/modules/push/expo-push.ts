import {
  Expo,
  type ExpoPushMessage,
  type ExpoPushReceipt,
  type ExpoPushTicket,
} from 'expo-server-sdk';
import type { Db } from 'mongodb';
import { getDb, getExpoPushTokensCollection } from '../../plugins/mongo.js';
import type { PushDispatchInput, PushDispatcher } from './dispatcher.js';

export interface SubscribeMobilePushInput {
  userId: string;
  token: string;
  platform: 'ios' | 'android';
  deviceName?: string;
}

export interface SerializedExpoToken {
  id: string;
  userId: string;
  token: string;
  platform: string;
  createdAt: string;
}

export interface ExpoPushClientLike {
  chunkPushNotifications(messages: ExpoPushMessage[]): ExpoPushMessage[][];
  sendPushNotificationsAsync(chunk: ExpoPushMessage[]): Promise<ExpoPushTicket[]>;
  chunkPushNotificationReceiptIds(receiptIds: string[]): string[][];
  getPushNotificationReceiptsAsync(
    receiptIds: string[]
  ): Promise<Record<string, ExpoPushReceipt>>;
}

export interface ExpoPushServiceDeps {
  db?: Db;
  expoClient?: ExpoPushClientLike;
  receiptCheckDelayMs?: number;
}

const DEAD_TOKEN_ERRORS = new Set(['DeviceNotRegistered', 'InvalidCredentials']);

export class ExpoPushService implements PushDispatcher {
  private readonly customDb?: Db;
  private readonly expoClient: ExpoPushClientLike;
  private readonly receiptCheckDelayMs: number;
  private readonly pendingTimers = new Set<NodeJS.Timeout>();

  constructor(deps: ExpoPushServiceDeps = {}) {
    this.customDb = deps.db;
    this.expoClient = deps.expoClient ?? new Expo();
    this.receiptCheckDelayMs = deps.receiptCheckDelayMs ?? 15_000;
  }

  private col() {
    return getExpoPushTokensCollection(this.customDb ?? getDb());
  }

  async subscribeMobile(input: SubscribeMobilePushInput): Promise<SerializedExpoToken> {
    const now = new Date();
    const deviceInfo = {
      platform: input.platform,
      ...(input.deviceName ? { deviceName: input.deviceName } : {}),
    };

    const updated = await this.col().findOneAndUpdate(
      { token: input.token },
      {
        $set: {
          userId: input.userId,
          deviceInfo,
        },
        $setOnInsert: {
          token: input.token,
          createdAt: now,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    return {
      id: updated?._id?.toString() ?? '',
      userId: input.userId,
      token: input.token,
      platform: input.platform,
      createdAt: (updated?.createdAt ?? now).toISOString(),
    };
  }

  async unsubscribeMobile(userId: string, token: string): Promise<boolean> {
    const res = await this.col().deleteOne({ userId, token });
    return res.deletedCount > 0;
  }

  async dispatch(input: PushDispatchInput): Promise<void> {
    const records = await this.col().find({ userId: input.userId }).toArray();
    if (records.length === 0) return;

    const validMessages: ExpoPushMessage[] = [];
    const invalidTokens: string[] = [];

    for (const record of records) {
      if (!Expo.isExpoPushToken(record.token)) {
        invalidTokens.push(record.token);
        continue;
      }
      validMessages.push({
        to: record.token,
        sound: 'default',
        title: input.notification.title,
        body: input.notification.body,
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
    }

    if (invalidTokens.length > 0) {
      await this.col().deleteMany({ token: { $in: invalidTokens } }).catch(() => {});
    }

    if (validMessages.length === 0) return;

    const chunks = this.expoClient.chunkPushNotifications(validMessages);
    const deadTokens = new Set<string>();
    const ticketToToken = new Map<string, string>();

    for (const chunk of chunks) {
      try {
        const tickets = await this.expoClient.sendPushNotificationsAsync(chunk);
        for (let i = 0; i < tickets.length; i += 1) {
          const ticket = tickets[i];
          const msg = chunk[i];
          const targetToken = typeof msg?.to === 'string' ? msg.to : '';
          if (!ticket || !targetToken) continue;

          if (ticket.status === 'ok' && ticket.id) {
            ticketToToken.set(ticket.id, targetToken);
          } else if (
            ticket.status === 'error' &&
            ticket.details?.error &&
            DEAD_TOKEN_ERRORS.has(ticket.details.error)
          ) {
            deadTokens.add(targetToken);
          }
        }
      } catch {
        // Best-effort chunk delivery
      }
    }

    if (deadTokens.size > 0) {
      await this.col()
        .deleteMany({ token: { $in: Array.from(deadTokens) } })
        .catch(() => {});
    }

    if (ticketToToken.size > 0 && this.receiptCheckDelayMs > 0) {
      const timer = setTimeout(() => {
        this.pendingTimers.delete(timer);
        this.checkReceipts(ticketToToken).catch(() => {});
      }, this.receiptCheckDelayMs);
      timer.unref();
      this.pendingTimers.add(timer);
    }
  }

  async checkReceipts(
    ticketToToken: Map<string, string>
  ): Promise<{ checkedCount: number; removedTokens: string[] }> {
    const receiptIds = Array.from(ticketToToken.keys());
    if (receiptIds.length === 0) {
      return { checkedCount: 0, removedTokens: [] };
    }

    const removedTokens: string[] = [];
    const chunks = this.expoClient.chunkPushNotificationReceiptIds(receiptIds);

    for (const chunk of chunks) {
      try {
        const receipts = await this.expoClient.getPushNotificationReceiptsAsync(chunk);
        for (const receiptId of chunk) {
          const receipt = receipts[receiptId];
          const token = ticketToToken.get(receiptId);
          if (!receipt || !token) continue;
          if (
            receipt.status === 'error' &&
            receipt.details?.error &&
            DEAD_TOKEN_ERRORS.has(receipt.details.error)
          ) {
            removedTokens.push(token);
          }
        }
      } catch {
        // Ignore transient receipt polling errors
      }
    }

    if (removedTokens.length > 0) {
      await this.col()
        .deleteMany({ token: { $in: removedTokens } })
        .catch(() => {});
    }

    return {
      checkedCount: receiptIds.length,
      removedTokens,
    };
  }

  public clearPendingTimers(): void {
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
  }
}

export const defaultExpoPushService = new ExpoPushService();
