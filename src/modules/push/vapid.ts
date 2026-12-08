import * as webpushNamespace from 'web-push';
import type { Db } from 'mongodb';
import { env } from '../../config/env.js';

const webpush = (
  (webpushNamespace as unknown as { default?: typeof webpushNamespace }).default ?? webpushNamespace
) as typeof webpushNamespace;

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

interface VapidConfigDocument {
  _id: string;
  publicKey: string;
  privateKey: string;
  createdAt: Date;
}

export class VapidKeyManager {
  private keys: VapidKeys | null = null;

  public async init(db?: Db): Promise<VapidKeys> {
    if (this.keys) {
      return this.keys;
    }

    if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
      this.keys = {
        publicKey: env.VAPID_PUBLIC_KEY,
        privateKey: env.VAPID_PRIVATE_KEY,
      };
      this.configureWebPush(this.keys);
      return this.keys;
    }

    if (db) {
      const col = db.collection<VapidConfigDocument>('push_config');
      const existing = await col.findOne({ _id: 'vapid' });
      if (existing?.publicKey && existing?.privateKey) {
        this.keys = {
          publicKey: existing.publicKey,
          privateKey: existing.privateKey,
        };
        this.configureWebPush(this.keys);
        return this.keys;
      }

      const generated = webpush.generateVAPIDKeys();
      try {
        await col.insertOne({
          _id: 'vapid',
          publicKey: generated.publicKey,
          privateKey: generated.privateKey,
          createdAt: new Date(),
        });
        this.keys = generated;
      } catch {
        const concurrent = await col.findOne({ _id: 'vapid' });
        this.keys = concurrent
          ? { publicKey: concurrent.publicKey, privateKey: concurrent.privateKey }
          : generated;
      }
      this.configureWebPush(this.keys);
      return this.keys;
    }

    this.keys = webpush.generateVAPIDKeys();
    this.configureWebPush(this.keys);
    return this.keys;
  }

  private configureWebPush(keys: VapidKeys): void {
    webpush.setVapidDetails(env.VAPID_SUBJECT, keys.publicKey, keys.privateKey);
  }

  public getPublicKey(): string {
    if (!this.keys) {
      throw new Error('VAPID keys have not been initialized');
    }
    return this.keys.publicKey;
  }

  public setKeysForTest(keys: VapidKeys): void {
    this.keys = keys;
    this.configureWebPush(keys);
  }
}

export const defaultVapidKeyManager = new VapidKeyManager();
