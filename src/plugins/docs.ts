import type { FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';

export async function registerDocs(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Nebron Notifications Service API',
        description:
          'Notification persistence, preferences, Redis Streams consumer, Web Push, Expo Push, and Email Digest API',
        version: '1.0.0',
      },
      servers: [
        {
          url: '/',
          description: 'Current environment',
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'RS256 JWT issued by auth-service',
          },
          internalToken: {
            type: 'apiKey',
            in: 'header',
            name: 'x-internal-token',
            description: 'Shared INTERNAL_TOKEN for service-to-service operations',
          },
        },
      },
      tags: [
        { name: 'Health', description: 'Service readiness and dependency checks' },
        { name: 'Notifications', description: 'User notifications and read status endpoints' },
        { name: 'Preferences', description: 'User notification preferences endpoints' },
        { name: 'Push', description: 'VAPID public key and Web Push / Mobile subscription endpoints' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
    staticCSP: true,
  });
}
