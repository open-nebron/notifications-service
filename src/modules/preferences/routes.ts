import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticateJwt } from '../../plugins/jwt.js';
import { defaultPreferencesService, PreferencesService } from './service.js';

const updatePrefsBodySchema = z.object({
  emailDigest: z.boolean().optional(),
  pushEnabled: z.boolean().optional(),
  mutedTypes: z.array(z.string().min(1)).max(100).optional(),
});

export function createPreferenceRoutes(
  service: PreferencesService = defaultPreferencesService
): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    app.addHook('preHandler', authenticateJwt);

    app.get(
      '/preferences',
      {
        schema: {
          description: 'Get notification preferences for the authenticated user',
          tags: ['Preferences'],
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        return service.getPreferences(request.user!.userId);
      }
    );

    app.patch(
      '/preferences',
      {
        schema: {
          description: 'Update notification preferences for the authenticated user',
          tags: ['Preferences'],
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        const body = updatePrefsBodySchema.parse(request.body ?? {});
        return service.updatePreferences(request.user!.userId, body);
      }
    );
  };
}
