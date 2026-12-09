import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { assertInternalToken, authenticateJwt } from '../../plugins/jwt.js';
import { defaultNotificationsService, NotificationsService } from './service.js';

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  before: z.string().optional(),
});

const notificationIdParamsSchema = z.object({
  id: z.string().min(1),
});

export function createNotificationRoutes(
  service: NotificationsService = defaultNotificationsService
): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    app.addHook('preHandler', authenticateJwt);

    app.get(
      '/notifications',
      {
        schema: {
          description: 'List notifications for the authenticated user',
          tags: ['Notifications'],
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        const query = listQuerySchema.parse(request.query ?? {});
        return service.listNotifications(request.user!.userId, query);
      }
    );

    app.get(
      '/notifications/unread-count',
      {
        schema: {
          description: 'Get unread notification count for the authenticated user',
          tags: ['Notifications'],
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        const unreadCount = await service.getUnreadCount(request.user!.userId);
        return { unreadCount };
      }
    );

    app.patch(
      '/notifications/read-all',
      {
        schema: {
          description: 'Mark all notifications as read for the authenticated user',
          tags: ['Notifications'],
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        return service.markAllRead(request.user!.userId);
      }
    );

    app.patch(
      '/notifications/:id/read',
      {
        schema: {
          description: 'Mark a single notification as read',
          tags: ['Notifications'],
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        const params = notificationIdParamsSchema.parse(request.params ?? {});
        return service.markRead(request.user!.userId, params.id);
      }
    );
  };
}

export function createInternalNotificationRoutes(
  service: NotificationsService = defaultNotificationsService
): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    app.get(
      '/internal/users/:userId/notifications',
      {
        schema: {
          description: 'Internal read of user notifications for delegated User Apps',
          tags: ['Internal'],
        },
      },
      async (request) => {
        assertInternalToken(request);
        const { userId } = request.params as { userId: string };
        const query = z
          .object({
            limit: z.coerce.number().int().min(1).max(50).default(20),
            before: z.string().optional(),
            unreadOnly: z
              .union([z.boolean(), z.enum(['true', 'false'])])
              .optional()
              .transform((v) => (v === undefined ? true : v === true || v === 'true')),
          })
          .parse(request.query ?? {});
        return service.listNotifications(userId, query);
      }
    );
  };
}
