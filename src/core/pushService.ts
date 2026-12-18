import crypto from "node:crypto";
import nodemailer from "nodemailer";
import * as webpush from "web-push";
import { logger } from "./logger.js";
import { getActiveTimezone, getZonedParts } from "./time.js";
import {
  assertSafeExternalUrlResolved,
  decryptString,
  encryptString,
  issueNotificationActionToken,
  isPanicLocked,
} from "./security.js";

export type ReminderBucket = "pre" | "pre_5" | "due" | "missed" | "snoozed" | "test";

export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  p256dhEnc: string;
  authEnc: string;
  deviceLabel: string;
  userAgent: string;
  createdAt: string;
  lastSuccessAt: string | null;
  failureCount: number;
}

export interface NotificationPreferences {
  pushEnabled: boolean;
  voiceAlarmsEnabled: boolean;
  emailBackupEnabled: boolean;
  defaultRemindBeforeMins: number;
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
}

export interface ReminderFeedEvent {
  id: number;
  todoId: number;
  task: string;
  bucket: ReminderBucket;
  title: string;
  body: string;
  dueTime: string | null;
  dueReadable: string;
  firedAt: string;
  acknowledged: boolean;
}

export interface PersistedPushConfig {
  vapidPublicKey: string;
  vapidPrivateKeyEnc: string;
  vapidSubject: string;
  subscriptions: PushSubscriptionRecord[];
  preferences: NotificationPreferences;
  reminderFeed: ReminderFeedEvent[];
  nextFeedId: number;
}

export function createDefaultNotificationPreferences(): NotificationPreferences {
  return {
    pushEnabled: true,
    voiceAlarmsEnabled: true,
    emailBackupEnabled: false,
    defaultRemindBeforeMins: 30,
    quietHoursEnabled: false,
    quietStart: "23:00",
    quietEnd: "07:00",
  };
}

export function createDefaultPushConfig(): PersistedPushConfig {
  return {
    vapidPublicKey: "",
    vapidPrivateKeyEnc: "",
    vapidSubject: "mailto:jarvis@localhost.invalid",
    subscriptions: [],
    preferences: createDefaultNotificationPreferences(),
    reminderFeed: [],
    nextFeedId: 1,
  };
}

let activePushConfig: PersistedPushConfig = createDefaultPushConfig();
let persistPushHook: ((cfg: PersistedPushConfig) => void) | null = null;
let vapidInitialized = false;
let resolvedPublicKey = "";
let resolvedPrivateKey = "";
let resolvedSubject = "mailto:jarvis@localhost.invalid";

function flushPushConfig(): void {
  if (persistPushHook) {
    try {
      persistPushHook(activePushConfig);
    } catch (err) {
      logger.warn("push", "Failed to persist push config", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export function attachPushPersistence(
  config: PersistedPushConfig | undefined,
  onPersist: (next: PersistedPushConfig) => void
): void {
  const def = createDefaultPushConfig();
  activePushConfig = {
    vapidPublicKey: config?.vapidPublicKey || "",
    vapidPrivateKeyEnc: config?.vapidPrivateKeyEnc || "",
    vapidSubject: config?.vapidSubject || def.vapidSubject,
    subscriptions: Array.isArray(config?.subscriptions) ? config.subscriptions : [],
    preferences: {
      ...createDefaultNotificationPreferences(),
      ...(config?.preferences || {}),
    },
    reminderFeed: Array.isArray(config?.reminderFeed) ? config.reminderFeed.slice(0, 60) : [],
    nextFeedId: Number(config?.nextFeedId || 1),
  };
  persistPushHook = onPersist;
  vapidInitialized = false;
  ensureVapidKeys();
}

export function getPushConfigSnapshot(): PersistedPushConfig {
  return activePushConfig;
}

function normalizeVapidSubject(raw: string): string {
  const clean = String(raw || "").trim();
  if (!clean) return "mailto:jarvis@localhost.invalid";
  if (clean.startsWith("mailto:") || clean.startsWith("https://")) return clean;
  if (clean.includes("@")) return `mailto:${clean}`;
  return "mailto:jarvis@localhost.invalid";
}

export function ensureVapidKeys(): { publicKey: string; subject: string } {
  if (vapidInitialized && resolvedPublicKey && resolvedPrivateKey) {
    return { publicKey: resolvedPublicKey, subject: resolvedSubject };
  }

  const envPub = (process.env.VAPID_PUBLIC_KEY || "").trim();
  const envPriv = (process.env.VAPID_PRIVATE_KEY || "").trim();
  const envSub = normalizeVapidSubject(process.env.VAPID_SUBJECT || activePushConfig.vapidSubject);

  let pub = envPub;
  let priv = envPriv;

  if (!pub || !priv) {
    const storedPub = (activePushConfig.vapidPublicKey || "").trim();
    const storedPriv = activePushConfig.vapidPrivateKeyEnc
      ? decryptString(activePushConfig.vapidPrivateKeyEnc).trim()
      : "";
    if (storedPub && storedPriv && !storedPriv.startsWith("enc:v1:")) {
      pub = storedPub;
      priv = storedPriv;
    } else {
      const generated = webpush.generateVAPIDKeys();
      pub = generated.publicKey;
      priv = generated.privateKey;
      activePushConfig.vapidPublicKey = pub;
      activePushConfig.vapidPrivateKeyEnc = encryptString(priv);
      activePushConfig.vapidSubject = envSub;
      flushPushConfig();
      logger.info("push", "Generated self-hosted VAPID keys for Web Push");
    }
  }

  try {
    webpush.setVapidDetails(envSub, pub, priv);
    resolvedPublicKey = pub;
    resolvedPrivateKey = priv;
    resolvedSubject = envSub;
    vapidInitialized = true;
  } catch (err) {
    logger.warn("push", "VAPID configuration invalid, regenerating keys", {
      error: err instanceof Error ? err.message : String(err),
    });
    const generated = webpush.generateVAPIDKeys();
    resolvedPublicKey = generated.publicKey;
    resolvedPrivateKey = generated.privateKey;
    resolvedSubject = envSub;
    activePushConfig.vapidPublicKey = resolvedPublicKey;
    activePushConfig.vapidPrivateKeyEnc = encryptString(resolvedPrivateKey);
    flushPushConfig();
    webpush.setVapidDetails(resolvedSubject, resolvedPublicKey, resolvedPrivateKey);
    vapidInitialized = true;
  }

  return { publicKey: resolvedPublicKey, subject: resolvedSubject };
}

export function getVapidPublicKey(): string {
  return ensureVapidKeys().publicKey;
}

export function getNotificationPreferences(): NotificationPreferences {
  return { ...activePushConfig.preferences };
}

export function updateNotificationPreferences(patch: Partial<NotificationPreferences>): NotificationPreferences {
  const cur = activePushConfig.preferences;
  const parseTime = (val: unknown, fallback: string) => {
    const s = String(val || "").trim();
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : fallback;
  };
  const next: NotificationPreferences = {
    pushEnabled: patch.pushEnabled !== undefined ? Boolean(patch.pushEnabled) : cur.pushEnabled,
    voiceAlarmsEnabled: patch.voiceAlarmsEnabled !== undefined ? Boolean(patch.voiceAlarmsEnabled) : cur.voiceAlarmsEnabled,
    emailBackupEnabled: patch.emailBackupEnabled !== undefined ? Boolean(patch.emailBackupEnabled) : cur.emailBackupEnabled,
    defaultRemindBeforeMins:
      patch.defaultRemindBeforeMins !== undefined
        ? Math.max(0, Math.min(1440, Math.round(Number(patch.defaultRemindBeforeMins) || 0)))
        : cur.defaultRemindBeforeMins,
    quietHoursEnabled: patch.quietHoursEnabled !== undefined ? Boolean(patch.quietHoursEnabled) : cur.quietHoursEnabled,
    quietStart: patch.quietStart !== undefined ? parseTime(patch.quietStart, cur.quietStart) : cur.quietStart,
    quietEnd: patch.quietEnd !== undefined ? parseTime(patch.quietEnd, cur.quietEnd) : cur.quietEnd,
  };
  activePushConfig.preferences = next;
  flushPushConfig();
  return { ...next };
}

export function isWithinQuietHours(timeZone: string = getActiveTimezone(), nowDate: Date = new Date()): boolean {
  const prefs = activePushConfig.preferences;
  if (!prefs.quietHoursEnabled) return false;
  const toMinutes = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };
  const start = toMinutes(prefs.quietStart || "23:00");
  const end = toMinutes(prefs.quietEnd || "07:00");
  if (start === end) return false;
  const z = getZonedParts(timeZone, nowDate);
  const nowMins = z.hour * 60 + z.minute;
  if (start < end) {
    return nowMins >= start && nowMins < end;
  }
  return nowMins >= start || nowMins < end;
}

export async function savePushSubscription(params: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  deviceLabel?: string;
  userAgent?: string;
}): Promise<{ id: string; deviceLabel: string; totalSubscriptions: number }> {
  const endpointUrl = await assertSafeExternalUrlResolved(params.endpoint);
  if (endpointUrl.protocol !== "https:") {
    throw new Error("Push subscription endpoint must use HTTPS.");
  }

  const endpoint = endpointUrl.toString();
  const id = crypto.createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
  const cleanLabel = String(params.deviceLabel || "Browser Device").trim().slice(0, 80) || "Browser Device";
  const cleanUa = String(params.userAgent || "").trim().slice(0, 180);
  const existing = activePushConfig.subscriptions.find((s) => s.id === id);

  if (existing) {
    existing.p256dhEnc = encryptString(params.keys.p256dh);
    existing.authEnc = encryptString(params.keys.auth);
    existing.deviceLabel = cleanLabel;
    existing.userAgent = cleanUa || existing.userAgent;
    existing.failureCount = 0;
  } else {
    activePushConfig.subscriptions.unshift({
      id,
      endpoint,
      p256dhEnc: encryptString(params.keys.p256dh),
      authEnc: encryptString(params.keys.auth),
      deviceLabel: cleanLabel,
      userAgent: cleanUa,
      createdAt: new Date().toISOString(),
      lastSuccessAt: null,
      failureCount: 0,
    });
    if (activePushConfig.subscriptions.length > 20) {
      activePushConfig.subscriptions.length = 20;
    }
  }
  flushPushConfig();
  return {
    id,
    deviceLabel: cleanLabel,
    totalSubscriptions: activePushConfig.subscriptions.length,
  };
}

export function removePushSubscription(endpointOrId: string): boolean {
  const raw = String(endpointOrId || "").trim();
  if (!raw) return false;
  const before = activePushConfig.subscriptions.length;
  activePushConfig.subscriptions = activePushConfig.subscriptions.filter(
    (s) => s.endpoint !== raw && s.id !== raw
  );
  if (activePushConfig.subscriptions.length !== before) {
    flushPushConfig();
    return true;
  }
  return false;
}

export function recordReminderFeedEvent(evt: {
  todoId: number;
  task: string;
  bucket: ReminderBucket;
  title: string;
  body: string;
  dueTime: string | null;
  dueReadable: string;
}): ReminderFeedEvent {
  const item: ReminderFeedEvent = {
    id: activePushConfig.nextFeedId++,
    todoId: evt.todoId,
    task: evt.task,
    bucket: evt.bucket,
    title: evt.title,
    body: evt.body,
    dueTime: evt.dueTime,
    dueReadable: evt.dueReadable,
    firedAt: new Date().toISOString(),
    acknowledged: false,
  };
  activePushConfig.reminderFeed.unshift(item);
  if (activePushConfig.reminderFeed.length > 40) {
    activePushConfig.reminderFeed.length = 40;
  }
  flushPushConfig();
  return { ...item };
}

export function getReminderFeed(includeAcknowledged = false): ReminderFeedEvent[] {
  const rows = includeAcknowledged
    ? activePushConfig.reminderFeed
    : activePushConfig.reminderFeed.filter((r) => !r.acknowledged);
  return rows.slice(0, 25).map((r) => ({ ...r }));
}

export function acknowledgeReminderFeed(ids?: number[], todoId?: number): number {
  let count = 0;
  const idSet = Array.isArray(ids) && ids.length ? new Set(ids.map(Number)) : null;
  for (const r of activePushConfig.reminderFeed) {
    if (r.acknowledged) continue;
    if (todoId !== undefined && r.todoId === todoId) {
      r.acknowledged = true;
      count++;
    } else if (idSet && idSet.has(r.id)) {
      r.acknowledged = true;
      count++;
    } else if (!idSet && todoId === undefined) {
      r.acknowledged = true;
      count++;
    }
  }
  if (count > 0) flushPushConfig();
  return count;
}

export function getPushPublicStatus(): {
  vapidPublicKey: string;
  subscriptionCount: number;
  subscriptions: Array<{ id: string; deviceLabel: string; createdAt: string; lastSuccessAt: string | null }>;
  preferences: NotificationPreferences;
  quietHoursActive: boolean;
  emailBackupReady: boolean;
  unreadFeedCount: number;
} {
  const { publicKey } = ensureVapidKeys();
  const gmailUser = (process.env.GMAIL_USER || "").trim();
  const gmailPass = (process.env.GMAIL_APP_PASSWORD || "").trim();
  const emailBackupReady = Boolean(
    gmailUser && gmailPass && !gmailUser.includes("your_email") && !gmailPass.includes("your_16_char")
  );
  return {
    vapidPublicKey: publicKey,
    subscriptionCount: activePushConfig.subscriptions.length,
    subscriptions: activePushConfig.subscriptions.map((s) => ({
      id: s.id,
      deviceLabel: s.deviceLabel,
      createdAt: s.createdAt,
      lastSuccessAt: s.lastSuccessAt,
    })),
    preferences: { ...activePushConfig.preferences },
    quietHoursActive: isWithinQuietHours(),
    emailBackupReady,
    unreadFeedCount: activePushConfig.reminderFeed.filter((r) => !r.acknowledged).length,
  };
}

export async function sendWebPushToAll(input: {
  title: string;
  body: string;
  todoId?: number;
  bucket?: ReminderBucket;
  dueTime?: string | null;
  tag?: string;
  urgent?: boolean;
}): Promise<{ sent: number; failed: number; removed: number; lastError?: string }> {
  if (isPanicLocked() || !activePushConfig.preferences.pushEnabled) {
    return { sent: 0, failed: 0, removed: 0 };
  }
  if (!activePushConfig.subscriptions.length) {
    return { sent: 0, failed: 0, removed: 0 };
  }

  ensureVapidKeys();
  const todoId = Number(input.todoId || 0);
  const bucket = input.bucket || "due";
  const actionable = todoId > 0;
  const actionTokens = actionable
    ? {
        done: issueNotificationActionToken(todoId, "done"),
        snooze_10: issueNotificationActionToken(todoId, "snooze_10"),
        snooze_60: issueNotificationActionToken(todoId, "snooze_60"),
      }
    : undefined;

  const payloadJson = JSON.stringify({
    title: input.title,
    body: input.body,
    tag: input.tag || (actionable ? `jarvis-reminder-${todoId}-${bucket}` : `jarvis-alert-${Date.now()}`),
    urgent: Boolean(input.urgent || bucket === "due" || bucket === "missed"),
    todoId: actionable ? todoId : null,
    bucket,
    dueTime: input.dueTime || null,
    url: "/?tab=tasks",
    actions: actionable
      ? [
          { action: "done", title: "✓ Done" },
          { action: "snooze_10", title: "⏰ +10m" },
          { action: "snooze_60", title: "💤 +1h" },
        ]
      : [],
    actionTokens,
  });

  let sent = 0;
  let failed = 0;
  let removed = 0;
  let lastError = "";
  const keepSubs: PushSubscriptionRecord[] = [];

  for (const sub of activePushConfig.subscriptions) {
    const p256dh = decryptString(sub.p256dhEnc);
    const auth = decryptString(sub.authEnc);
    if (!p256dh || !auth || p256dh.startsWith("enc:v1:")) {
      removed++;
      continue;
    }

    try {
      await webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh, auth },
        },
        payloadJson,
        {
          TTL: 3600,
          urgency: input.urgent ? "high" : "normal",
        }
      );
      sub.lastSuccessAt = new Date().toISOString();
      sub.failureCount = 0;
      keepSubs.push(sub);
      sent++;
    } catch (err: any) {
      const statusCode = Number(err?.statusCode || 0);
      const errMsg = err instanceof Error ? err.message : String(err);
      lastError = statusCode ? `HTTP ${statusCode}: ${errMsg}` : errMsg;
      if (statusCode === 404 || statusCode === 410 || statusCode === 401 || statusCode === 403) {
        removed++;
        if (statusCode === 401 || statusCode === 403) failed++;
        logger.info("push", "Pruned invalid/VAPID-mismatched Web Push subscription", { id: sub.id, statusCode });
      } else {
        sub.failureCount = (sub.failureCount || 0) + 1;
        if (sub.failureCount < 8) {
          keepSubs.push(sub);
        } else {
          removed++;
        }
        failed++;
        logger.warn("push", "Web Push delivery failed", {
          id: sub.id,
          statusCode,
          error: errMsg,
        });
      }
    }
  }

  activePushConfig.subscriptions = keepSubs;
  flushPushConfig();
  return lastError ? { sent, failed, removed, lastError } : { sent, failed, removed };
}

export async function sendBackupEmailReminder(subject: string, textBody: string): Promise<boolean> {
  if (isPanicLocked() || !activePushConfig.preferences.emailBackupEnabled) return false;
  const gmailUser = (process.env.GMAIL_USER || "").trim();
  const gmailPass = (process.env.GMAIL_APP_PASSWORD || "").trim();
  if (!gmailUser || !gmailPass || gmailUser.includes("your_email") || gmailPass.includes("your_16_char")) {
    return false;
  }
  try {
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user: gmailUser, pass: gmailPass },
    });
    await transporter.sendMail({
      from: gmailUser,
      to: gmailUser,
      subject: `[J.A.R.V.I.S Reminder] ${subject}`,
      text: textBody,
    });
    return true;
  } catch (err) {
    logger.warn("push", "Backup email reminder failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
