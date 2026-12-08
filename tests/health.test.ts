import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db } from 'mongodb';
import { connectMongo, closeMongo } from '../src/plugins/mongo.js';
import { getRedisClient, closeRedis } from '../src/plugins/redis.js';
import { jwksService } from '../src/plugins/jwt.js';
import { buildApp } from '../src/app.js';

describe('Health Endpoint (NOTIF-1)', () => {
  let db: Db;
  let mongoUrl: string;
  let app: FastifyInstance;

  beforeAll(async () => {
    await closeMongo();
    const dbName = `test_notif_health_${crypto.randomUUID().replace(/-/g, '')}`;
    mongoUrl = `mongodb://localhost:27017/${dbName}`;
    const conn = await connectMongo(mongoUrl);
    db = conn.db;
    const redis = getRedisClient();
    await redis.ping();
    jwksService.setLocalJwks({ keys: [{ kty: 'RSA', kid: 'k1', n: 'abc', e: 'AQAB' }] });
  });

  afterAll(async () => {
    if (app) await app.close();
    try {
      const conn = await connectMongo(mongoUrl);
      await conn.db.dropDatabase();
    } catch {
      // already dropped
    }
    await closeMongo();
    await closeRedis();
  });

  it('returns 200 ok when mongo, redis, and jwks are healthy', async () => {
    app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      mongo: 'ok',
      redis: 'ok',
      jwks: 'ok',
      version: '1.0.0',
    });
    await app.close();
  });

  it('returns 200 degraded when redis is down but mongo is healthy', async () => {
    app = await buildApp({
      healthDeps: {
        checkMongo: async () => true,
        checkRedis: async () => false,
        checkJwks: () => true,
      },
    });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('degraded');
    expect(res.json().redis).toBe('down');
    await app.close();
  });

  it('returns 503 when mongo is down', async () => {
    await db.dropDatabase();
    await closeMongo();

    app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('degraded');
    expect(res.json().mongo).toBe('down');
    await app.close();

    const conn = await connectMongo(mongoUrl);
    db = conn.db;
  });
});
