import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticateJwt } from '../../plugins/jwt.js';
import { defaultWebPushService, WebPushService } from './web-push.js';
import { defaultExpoPushService, ExpoPushService } from './expo-push.js';

const subscribeBodySchema = z
  .object({
    endpoint: z.string().url(),
    keys: z
      .object({
        p256dh: z.string().min(1),
        auth: z.string().min(1),
      })
      .optional(),
    p256dh: z.string().min(1).optional(),
    auth: z.string().min(1).optional(),
  })
  .refine((data) => Boolean((data.keys?.p256dh ?? data.p256dh) && (data.keys?.auth ?? data.auth)), {
    message: 'Push subscription keys (p256dh and auth) are required',
  });

const unsubscribeBodySchema = z.object({
  endpoint: z.string().url(),
});

const mobileSubscribeBodySchema = z.object({
  token: z.string().trim().min(1),
  platform: z.enum(['ios', 'android']),
  deviceName: z.string().trim().max(120).optional(),
});

const mobileUnsubscribeBodySchema = z.object({
  token: z.string().trim().min(1),
});

export function createPushRoutes(
  webPushService: WebPushService = defaultWebPushService,
  expoPushService: ExpoPushService = defaultExpoPushService
): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    app.get(
      '/push/vapid-public-key',
      {
        schema: {
          description: 'Return the server VAPID public key for browser Web Push subscription',
          tags: ['Push'],
        },
      },
      async () => {
        const publicKey = await webPushService.getVapidPublicKey();
        return { publicKey };
      }
    );

    app.register(async (authedApp) => {
      authedApp.addHook('preHandler', authenticateJwt);

      authedApp.post(
        '/push/subscribe',
        {
          schema: {
            description: 'Register a browser Web Push subscription for the authenticated user',
            tags: ['Push'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const parsed = subscribeBodySchema.parse(request.body ?? {});
          const p256dh = parsed.keys?.p256dh ?? parsed.p256dh!;
          const auth = parsed.keys?.auth ?? parsed.auth!;
          const subscription = await webPushService.subscribe({
            userId: request.user!.userId,
            endpoint: parsed.endpoint,
            p256dh,
            auth,
          });
          return reply.status(201).send({ ok: true, subscription });
        }
      );

      authedApp.delete(
        '/push/subscribe',
        {
          schema: {
            description: 'Remove a browser Web Push subscription for the authenticated user',
            tags: ['Push'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const parsed = unsubscribeBodySchema.parse(request.body ?? {});
          const removed = await webPushService.unsubscribe(
            request.user!.userId,
            parsed.endpoint
          );
          return { ok: true, removed };
        }
      );

      authedApp.post(
        '/notifications/mobile/subscribe',
        {
          schema: {
            description: 'Register an Expo Push notification token for mobile devices',
            tags: ['Push'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const parsed = mobileSubscribeBodySchema.parse(request.body ?? {});
          const subscription = await expoPushService.subscribeMobile({
            userId: request.user!.userId,
            token: parsed.token,
            platform: parsed.platform,
            deviceName: parsed.deviceName,
          });
          return reply.status(201).send({ ok: true, subscription });
        }
      );

      authedApp.delete(
        '/notifications/mobile/subscribe',
        {
          schema: {
            description: 'Remove an Expo Push notification token for mobile devices',
            tags: ['Push'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const parsed = mobileUnsubscribeBodySchema.parse(request.body ?? {});
          const removed = await expoPushService.unsubscribeMobile(
            request.user!.userId,
            parsed.token
          );
          return { ok: true, removed };
        }
      );
    });
  };
}
