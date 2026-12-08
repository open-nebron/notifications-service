import type { Db } from 'mongodb';
import {
  getDb,
  getNotificationPrefsCollection,
  type NotificationPrefsDocument,
} from '../../plugins/mongo.js';

export interface NotificationPreferences {
  userId: string;
  emailDigest: boolean;
  pushEnabled: boolean;
  mutedTypes: string[];
}

export interface UpdatePreferencesInput {
  emailDigest?: boolean;
  pushEnabled?: boolean;
  mutedTypes?: string[];
}

const DEFAULT_PREFERENCES = {
  emailDigest: false,
  pushEnabled: true,
  mutedTypes: [] as string[],
};

const TYPE_ALIASES: Record<string, string[]> = {
  'chat.message.created': ['chat', 'message', 'messages', 'dm'],
  'voice.call.ringing': ['voice', 'call', 'calls'],
  'core.post.liked': ['like', 'likes', 'post_like'],
  'core.comment.created': ['comment', 'comments'],
  'core.user.followed': ['follow', 'follows'],
  'core.live.started': ['live', 'stream'],
};

export function isNotificationTypeMuted(mutedTypes: string[], type: string): boolean {
  if (!mutedTypes || mutedTypes.length === 0) return false;
  const normalized = new Set(mutedTypes.map((t) => t.trim().toLowerCase()).filter(Boolean));
  if (normalized.has('all') || normalized.has(type.toLowerCase())) {
    return true;
  }
  const aliases = TYPE_ALIASES[type] ?? [];
  return aliases.some((alias) => normalized.has(alias));
}

function serializePrefs(userId: string, doc: NotificationPrefsDocument | null): NotificationPreferences {
  return {
    userId,
    emailDigest: doc?.emailDigest ?? DEFAULT_PREFERENCES.emailDigest,
    pushEnabled: doc?.pushEnabled ?? DEFAULT_PREFERENCES.pushEnabled,
    mutedTypes: Array.isArray(doc?.mutedTypes) ? doc.mutedTypes : [],
  };
}

export class PreferencesService {
  private readonly customDb?: Db;

  constructor(customDb?: Db) {
    this.customDb = customDb;
  }

  private col() {
    return getNotificationPrefsCollection(this.customDb ?? getDb());
  }

  async getPreferences(userId: string): Promise<NotificationPreferences> {
    const existing = await this.col().findOne({ userId });
    return serializePrefs(userId, existing);
  }

  async updatePreferences(
    userId: string,
    patch: UpdatePreferencesInput
  ): Promise<NotificationPreferences> {
    const current = await this.getPreferences(userId);
    const nextMuted =
      patch.mutedTypes !== undefined
        ? Array.from(new Set(patch.mutedTypes.map((t) => t.trim()).filter(Boolean)))
        : current.mutedTypes;

    const updated = {
      emailDigest: patch.emailDigest ?? current.emailDigest,
      pushEnabled: patch.pushEnabled ?? current.pushEnabled,
      mutedTypes: nextMuted,
      updatedAt: new Date(),
    };

    await this.col().updateOne(
      { userId },
      {
        $set: updated,
        $setOnInsert: { userId },
      },
      { upsert: true }
    );

    return {
      userId,
      emailDigest: updated.emailDigest,
      pushEnabled: updated.pushEnabled,
      mutedTypes: updated.mutedTypes,
    };
  }
}

export const defaultPreferencesService = new PreferencesService();
