import { env } from './config/env.js';
import { connectMongo, closeMongo, getDb } from './plugins/mongo.js';
import { getRedisClient, closeRedis } from './plugins/redis.js';
import { jwksService } from './plugins/jwt.js';
import { notificationsEventConsumer } from './modules/consumer/event-consumer.js';
import { defaultNotificationsService } from './modules/notifications/service.js';
import { CompositePushDispatcher } from './modules/push/dispatcher.js';
import { defaultVapidKeyManager } from './modules/push/vapid.js';
import { defaultWebPushService } from './modules/push/web-push.js';
import { defaultExpoPushService } from './modules/push/expo-push.js';
import {
  startEmailDigestScheduler,
  stopEmailDigestScheduler,
} from './jobs/email-digest.js';
import { buildApp } from './app.js';

async function bootstrap() {
  console.log('[NotificationsService] Starting Nebron Notifications Service...');

  try {
    console.log(`[NotificationsService] Connecting to MongoDB at ${env.MONGO_URL}...`);
    await connectMongo();
    console.log('[NotificationsService] Connected to MongoDB (nebron_notifications)');
  } catch (err: any) {
    console.error('[NotificationsService] Failed to connect to MongoDB:', err?.message);
    process.exit(1);
  }

  try {
    const keys = await defaultVapidKeyManager.init(getDb());
    defaultNotificationsService.setPushDispatcher(
      new CompositePushDispatcher([defaultWebPushService, defaultExpoPushService])
    );
    console.log(
      `[NotificationsService] VAPID keys ready & Push dispatchers initialized (publicKey=${keys.publicKey.slice(0, 12)}...)`
    );
  } catch (err: any) {
    console.warn('[NotificationsService] VAPID key init warning:', err?.message);
  }

  try {
    console.log(`[NotificationsService] Connecting to Redis at ${env.REDIS_URL}...`);
    const redis = getRedisClient();
    await redis.ping();
    console.log('[NotificationsService] Connected to Redis');
  } catch (err: any) {
    console.warn('[NotificationsService] Redis connection warning (degraded mode):', err?.message);
  }

  try {
    console.log(`[NotificationsService] Initializing JWKS cache from ${env.AUTH_JWKS_URL}...`);
    await jwksService.init();
    console.log('[NotificationsService] JWKS cache initialized');
  } catch (err: any) {
    console.warn('[NotificationsService] JWKS initial load warning (will retry):', err?.message);
  }

  try {
    console.log(
      `[NotificationsService] Starting event consumer on stream '${env.EVENTS_STREAM}' (group '${env.CONSUMER_GROUP}')...`
    );
    await notificationsEventConsumer.start();
    console.log('[NotificationsService] Event consumer started');
  } catch (err: any) {
    console.warn('[NotificationsService] Event consumer warning:', err?.message);
  }

  const app = await buildApp();

  try {
    await app.listen({ port: env.PORT, host: '0.0.0.0' });
    startEmailDigestScheduler();
    console.log(`[NotificationsService] Listening on http://0.0.0.0:${env.PORT}`);
    console.log(
      `[NotificationsService] OpenAPI Documentation available at http://0.0.0.0:${env.PORT}/docs`
    );
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) {
    process.on(signal, async () => {
      console.log(`[NotificationsService] Received ${signal}, shutting down gracefully...`);
      try {
        stopEmailDigestScheduler();
        defaultExpoPushService.clearPendingTimers();
        await app.close();
        await notificationsEventConsumer.stop();
        jwksService.stopBackgroundRefresh();
        await closeMongo();
        await closeRedis();
        process.exit(0);
      } catch (err) {
        console.error('[NotificationsService] Shutdown error:', err);
        process.exit(1);
      }
    });
  }
}

bootstrap().catch((err) => {
  console.error('Fatal bootstrap error:', err);
  process.exit(1);
});
