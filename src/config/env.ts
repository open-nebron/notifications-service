import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const optionalNonEmptyString = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().optional()
);

const envSchema = z
  .object({
    PORT: z.coerce.number().int().positive().default(4008),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    MONGO_URL: z.string().min(1).default('mongodb://localhost:27017/nebron_notifications'),
    REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
    AUTH_JWKS_URL: z.string().url().default('http://localhost:4001/.well-known/jwks.json'),
    JWT_ISSUER: z.string().min(1).default('nebron-auth'),
    JWT_AUDIENCE: z.string().min(1).default('notifications'),
    INTERNAL_TOKEN: z.string().min(1).default('dev-internal-token-change-me'),
    AUTH_URL: z.string().url().default('http://localhost:4001'),
    CORE_URL: z.string().url().default('http://localhost:4002'),
    EVENTS_STREAM: z.string().min(1).default('nebron.events'),
    CONSUMER_GROUP: z.string().min(1).default('notifications-service'),
    ALLOWED_ORIGINS: z.string().default('http://localhost:3000,http://localhost:8081'),
    WEB_PUBLIC_URL: z.string().url().default('http://localhost:3000'),
    VAPID_PUBLIC_KEY: optionalNonEmptyString,
    VAPID_PRIVATE_KEY: optionalNonEmptyString,
    VAPID_SUBJECT: z.string().min(1).default('mailto:notifications@nebron.app'),
    RESEND_API_KEY: optionalNonEmptyString,
    RESEND_FROM_EMAIL: z.string().min(1).default('Nebron <notifications@nebron.app>'),
  })
  .refine(
    (data) => {
      if (data.NODE_ENV === 'production') {
        return !!data.INTERNAL_TOKEN && data.INTERNAL_TOKEN !== 'dev-internal-token-change-me';
      }
      return true;
    },
    {
      message: 'INTERNAL_TOKEN must be explicitly configured in production',
    }
  );

export type EnvConfig = z.infer<typeof envSchema>;

export function parseEnv(raw: NodeJS.ProcessEnv = process.env): EnvConfig {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    console.error(
      '[Config] Invalid environment variables:',
      JSON.stringify(result.error.format(), null, 2)
    );
    throw new Error('Invalid notifications-service environment variables');
  }
  return result.data;
}

export const env: EnvConfig = parseEnv();

export function getAllowedOrigins(): string[] {
  return env.ALLOWED_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}
