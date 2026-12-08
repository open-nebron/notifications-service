import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { env } from '../config/env.js';

export interface NotificationDocument {
  _id?: ObjectId;
  userId: string;
  type: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  read: boolean;
  createdAt: Date;
}

export interface PushSubscriptionDocument {
  _id?: ObjectId;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: Date;
}

export interface ExpoPushTokenDocument {
  _id?: ObjectId;
  userId: string;
  token: string;
  deviceInfo: {
    platform?: 'ios' | 'android' | string;
    deviceName?: string;
    [key: string]: unknown;
  };
  createdAt: Date;
}

export interface NotificationPrefsDocument {
  _id?: ObjectId;
  userId: string;
  emailDigest: boolean;
  pushEnabled: boolean;
  mutedTypes: string[];
  lastReadAt?: Date | null;
  lastDigestSentAt?: Date | null;
  updatedAt?: Date;
}

let client: MongoClient | null = null;
let db: Db | null = null;

export async function connectMongo(
  url: string = env.MONGO_URL
): Promise<{ client: MongoClient; db: Db }> {
  if (client && db) {
    return { client, db };
  }

  client = new MongoClient(url, {
    maxPoolSize: 20,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
  });

  await client.connect();
  db = client.db();

  await ensureIndexes(db);
  return { client, db };
}

export async function ensureIndexes(database: Db): Promise<void> {
  const notifications = database.collection<NotificationDocument>('notifications');
  await notifications.createIndex(
    { userId: 1, createdAt: -1 },
    { name: 'idx_notifications_user_createdAt' }
  );
  await notifications.createIndex(
    { userId: 1, read: 1 },
    { name: 'idx_notifications_user_read' }
  );

  const pushSubscriptions = database.collection<PushSubscriptionDocument>('push_subscriptions');
  await pushSubscriptions.createIndex(
    { userId: 1 },
    { name: 'idx_push_subscriptions_userId' }
  );
  await pushSubscriptions.createIndex(
    { endpoint: 1 },
    { unique: true, name: 'idx_push_subscriptions_endpoint_unique' }
  );

  const expoPushTokens = database.collection<ExpoPushTokenDocument>('expo_push_tokens');
  await expoPushTokens.createIndex(
    { userId: 1 },
    { name: 'idx_expo_push_tokens_userId' }
  );
  await expoPushTokens.createIndex(
    { token: 1 },
    { unique: true, name: 'idx_expo_push_tokens_token_unique' }
  );

  const prefs = database.collection<NotificationPrefsDocument>('notification_prefs');
  await prefs.createIndex(
    { userId: 1 },
    { unique: true, name: 'idx_notification_prefs_userId_unique' }
  );
}

export function getDb(): Db {
  if (!db) {
    throw new Error('MongoDB is not connected. Call connectMongo() first.');
  }
  return db;
}

export function getNotificationsCollection(
  database: Db = getDb()
): Collection<NotificationDocument> {
  return database.collection<NotificationDocument>('notifications');
}

export function getPushSubscriptionsCollection(
  database: Db = getDb()
): Collection<PushSubscriptionDocument> {
  return database.collection<PushSubscriptionDocument>('push_subscriptions');
}

export function getExpoPushTokensCollection(
  database: Db = getDb()
): Collection<ExpoPushTokenDocument> {
  return database.collection<ExpoPushTokenDocument>('expo_push_tokens');
}

export function getNotificationPrefsCollection(
  database: Db = getDb()
): Collection<NotificationPrefsDocument> {
  return database.collection<NotificationPrefsDocument>('notification_prefs');
}

export async function isMongoHealthy(): Promise<boolean> {
  if (!db) return false;
  try {
    const res = await db.command({ ping: 1 });
    return res.ok === 1;
  } catch {
    return false;
  }
}

export async function closeMongo(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}
