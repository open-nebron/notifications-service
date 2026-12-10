import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import type { Db } from 'mongodb';
import type { Redis } from 'ioredis';
import { connectMongo, closeMongo, getNotificationsCollection } from '../src/plugins/mongo.js';
import { NotificationsService } from '../src/modules/notifications/service.js';
import { PreferencesService } from '../src/modules/preferences/service.js';
import type { PushDispatcher } from '../src/modules/push/dispatcher.js';

describe('STAGE PRES-2: DND (focus) Push Suppression, hidden & away Behavior', () => {
  let db: Db;

  beforeAll(async () => {
    await closeMongo();
    const dbName = `test_notif_dnd_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await connectMongo(`mongodb://localhost:27017/${dbName}`);
    db = conn.db;
  });

  afterAll(async () => {
    if (db) await db.dropDatabase();
    await closeMongo();
  });

  it('suppresses push in focus (while saving to DB), allows push in hidden/away, and sets muteSound', async () => {
    const store = new Map<string, string>();
    const published: Array<{ channel: string; payload: any }> = [];
    const fakeRedis = {
      get: async (key: string) => store.get(key) ?? null,
      publish: async (channel: string, msg: string) => {
        published.push({ channel, payload: JSON.parse(msg) });
        return 1;
      },
    } as unknown as Redis;

    const dispatchMock = vi.fn(async () => {});
    const pushDispatcher: PushDispatcher = { dispatch: dispatchMock };

    const service = new NotificationsService({
      db,
      redis: fakeRedis,
      preferencesService: new PreferencesService(db),
      pushDispatcher,
    });

    // 1. Focus (DND): save to DB, suppress push, set dndSuppressed=true, muteSound=true
    store.set('presence:state:user_focus', 'focus');
    const focusNotif = await service.createAndFanoutNotification({
      userId: 'user_focus',
      type: 'message',
      title: 'New DM',
      body: 'Hey!',
    });
    expect(focusNotif?.id).toBeTruthy();
    expect(dispatchMock).not.toHaveBeenCalled();
    const dbRow = await getNotificationsCollection(db).findOne({ userId: 'user_focus' });
    expect(dbRow?.body).toBe('Hey!');
    expect(published[0]?.payload?.payload?.dndSuppressed).toBe(true);
    expect(published[0]?.payload?.payload?.muteSound).toBe(true);

    // 2. Hidden: send push normally, dndSuppressed=false
    store.set('presence:state:user_hidden', 'hidden');
    await service.createAndFanoutNotification({
      userId: 'user_hidden',
      type: 'message',
      title: 'New DM',
      body: 'Secret hello',
    });
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(published[1]?.payload?.payload?.dndSuppressed).toBe(false);
    expect(published[1]?.payload?.payload?.muteSound).toBe(false);

    // 3. Away: send push, muteSound=true
    store.set('presence:state:user_away', 'away');
    await service.createAndFanoutNotification({
      userId: 'user_away',
      type: 'message',
      title: 'New DM',
      body: 'Away hello',
    });
    expect(dispatchMock).toHaveBeenCalledTimes(2);
    expect(published[2]?.payload?.payload?.dndSuppressed).toBe(false);
    expect(published[2]?.payload?.payload?.muteSound).toBe(true);
  });
});
