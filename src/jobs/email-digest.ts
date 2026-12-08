import type { Db } from 'mongodb';
import { env } from '../config/env.js';
import {
  getDb,
  getNotificationPrefsCollection,
  getNotificationsCollection,
  type NotificationDocument,
} from '../plugins/mongo.js';

export interface AuthEmailClient {
  getUserEmails(userIds: string[]): Promise<Array<{ userId: string; email: string }>>;
}

export class HttpAuthEmailClient implements AuthEmailClient {
  private readonly baseUrl: string;
  private readonly internalToken: string;

  constructor(
    baseUrl: string = env.AUTH_URL,
    internalToken: string = env.INTERNAL_TOKEN
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.internalToken = internalToken;
  }

  async getUserEmails(userIds: string[]): Promise<Array<{ userId: string; email: string }>> {
    if (userIds.length === 0) return [];
    try {
      const res = await fetch(`${this.baseUrl}/internal/users/emails`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-token': this.internalToken,
        },
        body: JSON.stringify({ userIds }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { users?: Array<{ userId: string; email: string }> };
      return data.users ?? [];
    } catch {
      return [];
    }
  }
}

export interface RunEmailDigestOptions {
  db?: Db;
  now?: Date;
  authClient?: AuthEmailClient;
  resendApiKey?: string;
  resendFrom?: string;
  webPublicUrl?: string;
  fetchFn?: typeof fetch;
}

export interface RunEmailDigestResult {
  checked: number;
  sent: number;
  skippedNoApiKey: number;
  errors: string[];
}

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildDigestHtml(
  items: NotificationDocument[],
  totalUnread: number,
  webPublicUrl: string
): string {
  const settingsUrl = `${webPublicUrl.replace(/\/+$/, '')}/settings/notifications`;
  const rows = items
    .map((item) => {
      const time = item.createdAt instanceof Date ? item.createdAt.toUTCString() : String(item.createdAt);
      return `<li style="margin-bottom:12px;">
        <strong>${escapeHtml(item.title)}</strong><br/>
        <span style="color:#4b5563;">${escapeHtml(item.body || '')}</span><br/>
        <small style="color:#9ca3af;">${escapeHtml(time)}</small>
      </li>`;
    })
    .join('');

  return `<div style="font-family:sans-serif;color:#111827;max-width:600px;margin:0 auto;">
    <h2 style="margin-bottom:8px;">You have ${totalUnread} unread notification${totalUnread === 1 ? '' : 's'} on Nebron</h2>
    <p style="color:#4b5563;">Here is a summary of what you missed over the past 24 hours:</p>
    <ul style="padding-left:18px;">${rows}</ul>
    <p style="margin-top:20px;">
      <a href="${escapeHtml(webPublicUrl)}" style="background:#18181b;color:#ffffff;padding:10px 16px;border-radius:8px;text-decoration:none;display:inline-block;">Open Nebron</a>
    </p>
    <p style="margin-top:20px;font-size:12px;color:#6b7280;">
      Manage your email digest preferences at <a href="${escapeHtml(settingsUrl)}">${escapeHtml(settingsUrl)}</a>.
    </p>
  </div>`;
}

/**
 * Hourly job: finds users with `emailDigest: true` who have unread notifications
 * sitting >24h without read activity, and dispatches a summary email via Resend.
 */
export async function runEmailDigestJob(
  options: RunEmailDigestOptions = {}
): Promise<RunEmailDigestResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const cutoff24h = new Date(now.getTime() - TWENTY_FOUR_HOURS_MS);
  const authClient = options.authClient ?? new HttpAuthEmailClient();
  const fetchFn = options.fetchFn ?? fetch;
  const apiKey = options.resendApiKey !== undefined ? options.resendApiKey : env.RESEND_API_KEY;
  const resendFrom = options.resendFrom ?? env.RESEND_FROM_EMAIL;
  const webPublicUrl = options.webPublicUrl ?? env.WEB_PUBLIC_URL;

  const prefsCol = getNotificationPrefsCollection(db);
  const notifCol = getNotificationsCollection(db);

  const candidates = await prefsCol
    .find({
      emailDigest: true,
      $and: [
        {
          $or: [
            { lastDigestSentAt: null },
            { lastDigestSentAt: { $exists: false } },
            { lastDigestSentAt: { $lte: cutoff24h } },
          ],
        },
        {
          $or: [
            { lastReadAt: null },
            { lastReadAt: { $exists: false } },
            { lastReadAt: { $lte: cutoff24h } },
          ],
        },
      ],
    })
    .toArray();

  if (candidates.length === 0) {
    return { checked: 0, sent: 0, skippedNoApiKey: 0, errors: [] };
  }

  const eligibleUsers: Array<{
    userId: string;
    unreadItems: NotificationDocument[];
    totalUnread: number;
  }> = [];

  for (const pref of candidates) {
    const staleUnreadCount = await notifCol.countDocuments({
      userId: pref.userId,
      read: false,
      createdAt: { $lte: cutoff24h },
    });
    if (staleUnreadCount === 0) continue;

    const [unreadItems, totalUnread] = await Promise.all([
      notifCol
        .find({ userId: pref.userId, read: false })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
      notifCol.countDocuments({ userId: pref.userId, read: false }),
    ]);

    if (unreadItems.length > 0) {
      eligibleUsers.push({
        userId: pref.userId,
        unreadItems,
        totalUnread,
      });
    }
  }

  if (eligibleUsers.length === 0) {
    return { checked: candidates.length, sent: 0, skippedNoApiKey: 0, errors: [] };
  }

  const emails = await authClient.getUserEmails(eligibleUsers.map((u) => u.userId));
  const emailMap = new Map(emails.map((e) => [e.userId, e.email]));

  let sent = 0;
  let skippedNoApiKey = 0;
  const errors: string[] = [];

  for (const entry of eligibleUsers) {
    const toEmail = emailMap.get(entry.userId);
    if (!toEmail) continue;

    try {
      const subject = `You have ${entry.totalUnread} unread notification${entry.totalUnread === 1 ? '' : 's'} on Nebron`;
      const html = buildDigestHtml(entry.unreadItems, entry.totalUnread, webPublicUrl);

      if (apiKey) {
        const res = await fetchFn('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: resendFrom,
            to: toEmail,
            subject,
            html,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          throw new Error(`Resend HTTP ${res.status}`);
        }
        sent += 1;
      } else {
        console.warn(
          `[EmailDigest] RESEND_API_KEY not configured; skipping digest for user ${entry.userId} (${toEmail})`
        );
        skippedNoApiKey += 1;
      }

      await prefsCol.updateOne(
        { userId: entry.userId },
        { $set: { lastDigestSentAt: now, updatedAt: now } }
      );
    } catch (err: any) {
      errors.push(`user=${entry.userId}: ${err?.message || 'unknown error'}`);
    }
  }

  return {
    checked: candidates.length,
    sent,
    skippedNoApiKey,
    errors,
  };
}

let digestTimer: NodeJS.Timeout | null = null;

export function startEmailDigestScheduler(intervalMs: number = ONE_HOUR_MS): void {
  if (digestTimer) return;
  digestTimer = setInterval(() => {
    runEmailDigestJob().catch((err) => {
      console.warn('[EmailDigest] Scheduled job warning:', err?.message);
    });
  }, intervalMs);
  digestTimer.unref();
}

export function stopEmailDigestScheduler(): void {
  if (digestTimer) {
    clearInterval(digestTimer);
    digestTimer = null;
  }
}
