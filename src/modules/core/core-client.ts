import { env } from '../../config/env.js';

export interface CoreUserSummary {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified?: boolean;
}

export interface CoreDirectoryClient {
  getUsersBatch(userIds: string[]): Promise<CoreUserSummary[]>;
  getBlockedIds(userId: string): Promise<string[]>;
  getFollowerIds(userId: string): Promise<string[]>;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export class HttpCoreDirectoryClient implements CoreDirectoryClient {
  private readonly baseUrl: string;
  private readonly internalToken: string;
  private readonly timeoutMs: number;
  private readonly userCache = new Map<string, CacheEntry<CoreUserSummary>>();
  private readonly blockedCache = new Map<string, CacheEntry<string[]>>();

  constructor(
    baseUrl: string = env.CORE_URL,
    internalToken: string = env.INTERNAL_TOKEN,
    timeoutMs: number = 3000
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.internalToken = internalToken;
    this.timeoutMs = timeoutMs;
  }

  private async postJson<T>(path: string, body: unknown): Promise<T | null> {
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-token': this.internalToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  async getUsersBatch(userIds: string[]): Promise<CoreUserSummary[]> {
    const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
    if (uniqueIds.length === 0) return [];

    const now = Date.now();
    const results: CoreUserSummary[] = [];
    const missing: string[] = [];

    for (const uid of uniqueIds) {
      const cached = this.userCache.get(uid);
      if (cached && cached.expiresAt > now) {
        results.push(cached.value);
      } else {
        missing.push(uid);
      }
    }

    if (missing.length > 0) {
      const data = await this.postJson<{ users?: CoreUserSummary[] }>('/internal/users/batch', {
        userIds: missing,
      });
      for (const user of data?.users ?? []) {
        this.userCache.set(user.userId, {
          value: user,
          expiresAt: now + 60_000,
        });
        results.push(user);
      }
    }

    return results;
  }

  async getBlockedIds(userId: string): Promise<string[]> {
    if (!userId) return [];
    const now = Date.now();
    const cached = this.blockedCache.get(userId);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const data = await this.postJson<{ blockedIds?: string[] }>('/internal/users/blocked-ids', {
      userId,
      limit: 500,
    });
    const blockedIds = data?.blockedIds ?? [];
    if (data !== null) {
      this.blockedCache.set(userId, {
        value: blockedIds,
        expiresAt: now + 15_000,
      });
    }
    return blockedIds;
  }

  async getFollowerIds(userId: string): Promise<string[]> {
    if (!userId) return [];
    const data = await this.postJson<{ followerIds?: string[] }>('/internal/users/follower-ids', {
      userId,
      limit: 2000,
    });
    return data?.followerIds ?? [];
  }
}

export const defaultCoreDirectoryClient = new HttpCoreDirectoryClient();
