import fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { getAllowedOrigins } from './config/env.js';
import { buildLoggerOptions } from './plugins/logging.js';
import { registerDocs } from './plugins/docs.js';
import { fastifyErrorHandler } from './utils/errors.js';
import { createHealthRoutes, type HealthRouteDeps } from './modules/health/health.routes.js';
import {
  createInternalNotificationRoutes,
  createNotificationRoutes,
} from './modules/notifications/routes.js';
import { createPreferenceRoutes } from './modules/preferences/routes.js';
import { createPushRoutes } from './modules/push/routes.js';
import type { NotificationsService } from './modules/notifications/service.js';
import type { PreferencesService } from './modules/preferences/service.js';
import type { WebPushService } from './modules/push/web-push.js';
import type { ExpoPushService } from './modules/push/expo-push.js';

export interface BuildAppOptions {
  healthDeps?: HealthRouteDeps;
  notificationsService?: NotificationsService;
  preferencesService?: PreferencesService;
  webPushService?: WebPushService;
  expoPushService?: ExpoPushService;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = fastify({
    logger: buildLoggerOptions(),
    bodyLimit: 32768,
    trustProxy: true,
  });

  await app.register(helmet, {
    contentSecurityPolicy: false,
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      const allowedOrigins = getAllowedOrigins();
      if (allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
        cb(null, true);
        return;
      }
      cb(new Error('Not allowed by CORS'), false);
    },
    credentials: true,
  });

  await registerDocs(app);

  app.setErrorHandler(fastifyErrorHandler);
  app.setNotFoundHandler((_request, reply) => {
    reply.status(404).send({
      error: {
        code: 'not_found',
        message: 'Route not found',
      },
    });
  });

  await app.register(createHealthRoutes(options.healthDeps));
  await app.register(createNotificationRoutes(options.notificationsService));
  await app.register(createInternalNotificationRoutes(options.notificationsService));
  await app.register(createPreferenceRoutes(options.preferencesService));
  await app.register(createPushRoutes(options.webPushService, options.expoPushService));

  return app;
}
