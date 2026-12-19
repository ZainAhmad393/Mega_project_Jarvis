import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express, { Request, Response, NextFunction } from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import multer from "multer";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import dotenv from "dotenv";

import { db } from "./src/db/database.js";
import { logger } from "./src/core/logger.js";
import { asyncHandler, globalErrorHandler, ValidationError } from "./src/core/errors.js";
import { rateLimitMiddleware, SlidingWindowLimiter } from "./src/core/rateLimiter.js";
import { contextManager, isKnownLocationCity } from "./src/core/contextManager.js";
import { latencyTracker } from "./src/core/latencyTracker.js";
import { getActiveTimezone, getGreetingByHour, getZonedParts } from "./src/core/time.js";
import { normalizeLanguagePreference } from "./src/core/language.js";
import {
  type TrustLevel,
  type AccessTokenClaims,
  verifyStartupSecrets,
  isOwnerSetupRequired,
  claimInitialOwnerPin,
  verifyPin,
  getActiveOwnerPinHash,
  checkAuthLockout,
  recordAuthFailure,
  resetAuthFailures,
  generateTotpSecret,
  buildTotpUri,
  enableTotpForOwner,
  disableTotpForOwner,
  verifyTotpOrRecovery,
  ACCESS_TOKEN_TTL_SEC,
  REFRESH_TOKEN_TTL_MS,
  issueAccessToken,
  verifyAccessToken,
  createRefreshTokenSession,
  rotateRefreshToken,
  revokeRefreshToken,
  createGuestPasscodeSession,
  redeemGuestCode,
  isPanicLocked,
  setPanicLocked,
  recordSecurityAudit,
  getSecurityAuditLog,
  getSecurityAlerts,
  acknowledgeSecurityAlerts,
  getSecurityStateSnapshot,
  issueVaultDownloadToken,
  verifyVaultDownloadToken,
  verifyNotificationActionToken,
  assertSafeExternalUrlResolved,
  assertSafeMobileDeepLink,
  isCompanionDeviceRevoked,
} from "./src/core/security.js";
import {
  beginPasskeyAuthentication,
  beginPasskeyRegistration,
  claimCompanionPairing,
  createCompanionPairing,
  deletePasskeyById,
  deriveCompanionDeviceId,
  finishPasskeyAuthentication,
  finishPasskeyRegistration,
  getPasskeySummary,
  listCompanionDevices,
  revokeCompanionDevice,
  touchCompanionDevice,
  upsertCompanionDevice,
} from "./src/core/companionAuth.js";
import {
  ensureVapidKeys,
  getVapidPublicKey,
  getPushPublicStatus,
  savePushSubscription,
  removePushSubscription,
  updateNotificationPreferences,
  isWithinQuietHours,
  recordReminderFeedEvent,
  getReminderFeed,
  acknowledgeReminderFeed,
  sendWebPushToAll,
  sendBackupEmailReminder,
  type ReminderBucket,
} from "./src/core/pushService.js";
import { memory } from "./src/memory.js";
import * as tools from "./src/tools.js";
import * as voice from "./src/voiceService.js";
import { jarvisAI } from "./src/aiClient.js";
import { virtualLife } from "./src/virtualLife.js";
import { keyManager } from "./src/keyManager.js";
import { createExcelWorkbook, getPcEnvironmentInfo } from "./src/pcAutomation.js";
import { LiveVoiceSessionManager } from "./src/liveVoiceBridge.js";
import { desktopAgentHub, DesktopCommandType } from "./src/desktopAgentHub.js";
import { visionEngine, VisionMode } from "./src/visionEngine.js";
import {
  workspaceService,
  getPublicFirebaseWorkspaceConfig,
  setSessionWorkspaceToken,
  clearSessionWorkspaceToken,
  getActiveWorkspaceToken,
} from "./src/workspaceService.js";
import { proactiveEngine } from "./src/proactiveEngine.js";
import { runAgentPlan, onAgentPlanUpdate } from "./src/agentPlanner.js";

dotenv.config();

interface AuthedRequest extends Request {
  auth?: AccessTokenClaims;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BASE_DIR = fs.existsSync(path.join(__dirname, "face", "index.html"))
  ? __dirname
  : fs.existsSync(path.join(__dirname, "..", "face", "index.html"))
    ? path.resolve(__dirname, "..")
    : process.cwd();
const FACE_DIR = path.join(BASE_DIR, "face");

const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 3000);
const HOST = "0.0.0.0";
const REFRESH_COOKIE_NAME = "jarvis_refresh";

type OutputMode = "voice_text" | "text" | "voice";
function normalizeOutputMode(raw: unknown): OutputMode {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "text" || v === "text_only" || v === "text-only") return "text";
  if (v === "voice" || v === "voice_only" || v === "voice-only" || v === "audio" || v === "audio_only") return "voice";
  return "voice_text";
}

const loginLimiter = new SlidingWindowLimiter({ windowMs: 60_000, max: 12, keyPrefix: "login" });

function parseZodBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const pathStr = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new ValidationError(`${pathStr}${first?.message || "Invalid request payload"}`);
  }
  return parsed.data;
}

function getTimeAwareGreeting(languagePref?: string | null): { text: string; timeBucket: string; effectiveLang: string } {
  const loc = contextManager.getResolvedLocation();
  const z = getZonedParts(loc.timezone);
  const g = getGreetingByHour(z.hour);
  const timeBucket = g.replace(/^Good\s+/i, "").toLowerCase() || "day";
  const pref = String(languagePref || jarvisAI.getPreferredLanguage() || "auto").trim().toLowerCase();
  const placeClause = isKnownLocationCity(loc.city) ? ` in ${loc.city}` : "";
  if (pref === "ur" || pref === "roman") {
    const urGreet =
      z.hour < 12
        ? "Assalamualaikum aur Subah Bakhair, Sir."
        : z.hour < 17
          ? "Assalamualaikum, Sir."
          : "Assalamualaikum aur Sham Bakhair, Sir.";
    return {
      text: `${urGreet} Jarvis online hai${placeClause ? ` (${loc.city})` : ""}. Bataiye main aap ki kya madad kar sakta hoon?`,
      timeBucket,
      effectiveLang: "roman",
    };
  }
  return {
    text: `${g}, Sir. Jarvis is online and ready${placeClause}. How may I assist you?`,
    timeBucket,
    effectiveLang: "en",
  };
}

let cachedHtmlVersion = "";
let cachedHtmlMtimeMs = -1;
let cachedIndexBody = "";
let cachedSwBody = "";
let cachedImportMapSha256 = "";

function computeAssetBuildHash(): string {
  const pkgPath = path.join(BASE_DIR, "package.json");
  const idxPath = path.join(FACE_DIR, "index.html");
  const appJsPath = path.join(FACE_DIR, "app.js");
  const voiceGuardPath = path.join(FACE_DIR, "voiceGuard.js");
  const turnManagerPath = path.join(FACE_DIR, "turnManager.js");
  const shellJsPath = path.join(FACE_DIR, "shell.js");
  const swPath = path.join(FACE_DIR, "sw.js");
  const manPath = path.join(FACE_DIR, "manifest.json");
  const icon192Path = path.join(FACE_DIR, "icons", "icon-192.png");
  const icon512Path = path.join(FACE_DIR, "icons", "icon-512.png");
  const iconMaskPath = path.join(FACE_DIR, "icons", "icon-maskable-512.png");
  const appleIconPath = path.join(FACE_DIR, "icons", "apple-touch-icon.png");
  let pkgVer = "2.5.2";
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (pkg?.version) pkgVer = String(pkg.version);
  } catch {}
  const hash = crypto.createHash("sha256").update(pkgVer);
  for (const p of [idxPath, appJsPath, voiceGuardPath, turnManagerPath, shellJsPath, swPath, manPath, icon192Path, icon512Path, iconMaskPath, appleIconPath]) {
    try {
      hash.update(fs.readFileSync(p));
    } catch {}
  }
  return `${pkgVer}-${hash.digest("hex").slice(0, 10)}`;
}

function getBuildVersionAndAssets(): { version: string; indexHtml: string; swJs: string; importMapSha256: string } {
  const idxPath = path.join(FACE_DIR, "index.html");
  const appJsPath = path.join(FACE_DIR, "app.js");
  const voiceGuardPath = path.join(FACE_DIR, "voiceGuard.js");
  const turnManagerPath = path.join(FACE_DIR, "turnManager.js");
  const shellJsPath = path.join(FACE_DIR, "shell.js");
  const swPath = path.join(FACE_DIR, "sw.js");
  const manPath = path.join(FACE_DIR, "manifest.json");
  let maxMtime = 0;
  for (const p of [idxPath, appJsPath, voiceGuardPath, turnManagerPath, shellJsPath, swPath, manPath]) {
    try {
      maxMtime = Math.max(maxMtime, fs.statSync(p).mtimeMs);
    } catch {}
  }

  if (cachedHtmlVersion && maxMtime === cachedHtmlMtimeMs && cachedIndexBody) {
    return {
      version: cachedHtmlVersion,
      indexHtml: cachedIndexBody,
      swJs: cachedSwBody,
      importMapSha256: cachedImportMapSha256,
    };
  }

  const version = computeAssetBuildHash();
  let html = "";
  let importMapSha256 = "";
  try {
    html = fs.readFileSync(idxPath, "utf8");
    const vTag = `?v=${version}`;
    html = html
      .replace("</head>", `  <meta name="jarvis-build" content="${version}">\n</head>`)
      .replaceAll('/face/manifest.json"', `/face/manifest.json${vTag}"`)
      .replaceAll('/face/icons/apple-touch-icon.png"', `/face/icons/apple-touch-icon.png${vTag}"`)
      .replaceAll('/face/icons/icon-192.png"', `/face/icons/icon-192.png${vTag}"`)
      .replaceAll('/favicon.jpg"', `/favicon.jpg${vTag}"`)
      .replaceAll("'/face/model.vrm'", `'/face/model.vrm${vTag}'`)
      .replaceAll("/face/voiceGuard.js", `/face/voiceGuard.js${vTag}`)
      .replaceAll("/face/turnManager.js", `/face/turnManager.js${vTag}`)
      .replaceAll("/face/shell.js", `/face/shell.js${vTag}`)
      .replaceAll("/face/vendor/three.module.js", `/face/vendor/three.module.js${vTag}`)
      .replaceAll("/face/vendor/GLTFLoader.js", `/face/vendor/GLTFLoader.js${vTag}`)
      .replaceAll("/face/vendor/OrbitControls.js", `/face/vendor/OrbitControls.js${vTag}`)
      .replaceAll("/face/vendor/three-vrm.module.js", `/face/vendor/three-vrm.module.js${vTag}`)
      .replaceAll("__JARVIS_BUILD_HASH__", version);

    const imMatch = html.match(/<script\s+type=["']importmap["'][^>]*>([\s\S]*?)<\/script>/i);
    if (imMatch && imMatch[1]) {
      importMapSha256 = crypto.createHash("sha256").update(imMatch[1], "utf8").digest("base64");
    }
  } catch {
    html = "";
  }

  let sw = "";
  try {
    sw = fs.readFileSync(swPath, "utf8").replaceAll("__JARVIS_BUILD_HASH__", version);
  } catch {
    sw = "";
  }

  cachedHtmlMtimeMs = maxMtime;
  cachedHtmlVersion = version;
  cachedIndexBody = html;
  cachedSwBody = sw;
  cachedImportMapSha256 = importMapSha256;
  return { version, indexHtml: html, swJs: sw, importMapSha256 };
}

function extractClientIp(req: http.IncomingMessage | Request): string {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim();
  }
  const xri = req.headers["x-real-ip"];
  if (typeof xri === "string" && xri.trim()) {
    return xri.trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function isHttpsRequest(req: Request): boolean {
  const xfp = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return req.secure || xfp === "https";
}

function getAllowedOriginSet(): Set<string> {
  const set = new Set<string>();
  const raw = (process.env.ALLOWED_ORIGINS || "").trim();
  if (raw) {
    for (const part of raw.split(",")) {
      const clean = part.trim().replace(/\/+$/, "");
      if (clean) set.add(clean);
    }
  }
  for (const envUrl of [
    process.env.APP_URL,
    process.env.SHARED_APP_URL,
    process.env.RENDER_EXTERNAL_URL,
    process.env.RENDER_EXTERNAL_HOSTNAME ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}` : "",
    process.env.PUBLIC_URL,
  ]) {
    const clean = String(envUrl || "").trim().replace(/\/+$/, "");
    if (clean) {
      try {
        set.add(new URL(clean).origin);
      } catch {
        set.add(clean);
      }
    }
  }
  return set;
}

function isOriginAllowed(
  origin: string | undefined,
  reqOrHost?: Pick<http.IncomingMessage, "headers"> | string | string[]
): boolean {
  if (!origin || origin === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  const cleanOrigin = `${parsed.protocol}//${parsed.host}`;
  if (getAllowedOriginSet().has(cleanOrigin)) return true;

  const candidateHosts: string[] = [];
  if (typeof reqOrHost === "string") {
    candidateHosts.push(reqOrHost);
  } else if (Array.isArray(reqOrHost)) {
    candidateHosts.push(...reqOrHost);
  } else if (reqOrHost && typeof reqOrHost === "object" && reqOrHost.headers) {
    for (const rawHdr of [
      reqOrHost.headers["x-forwarded-host"],
      reqOrHost.headers["x-original-host"],
      reqOrHost.headers.host,
    ]) {
      if (typeof rawHdr === "string") {
        rawHdr.split(",").forEach((h) => candidateHosts.push(h.trim()));
      } else if (Array.isArray(rawHdr)) {
        rawHdr.forEach((h) => candidateHosts.push(String(h).trim()));
      }
    }
  }

  const originHostLower = parsed.host.toLowerCase();
  const originHostnameLower = parsed.hostname.toLowerCase();
  for (const h of candidateHosts) {
    const cleanH = h.toLowerCase();
    if (!cleanH) continue;
    if (originHostLower === cleanH || originHostnameLower === cleanH) {
      return true;
    }
  }

  // AI Studio / Cloud Run HTTPS preview iframe proxy support when proxy rewrites Host to localhost
  if (
    parsed.protocol === "https:" &&
    /^ais-(dev|pre)-[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/i.test(originHostnameLower)
  ) {
    return true;
  }

  if (process.env.NODE_ENV !== "production") {
    const p = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    if ((originHostnameLower === "localhost" || originHostnameLower === "127.0.0.1") && p === String(PORT)) {
      return true;
    }
  }
  return false;
}

function getRefreshCookieSameSite(req: Request): "strict" | "none" {
  if (!isHttpsRequest(req)) return "strict";
  const hostHints = [
    String(req.headers["x-forwarded-host"] || ""),
    String(req.headers.origin || ""),
    String(req.headers.host || ""),
  ]
    .join(" ")
    .toLowerCase();
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (secFetchSite === "cross-site" || /\.run\.app\b/.test(hostHints)) {
    return "none";
  }
  return "strict";
}

function setRefreshCookie(req: Request, res: Response, rawRefreshToken: string, maxAgeMs: number): void {
  const https = isHttpsRequest(req);
  res.cookie(REFRESH_COOKIE_NAME, rawRefreshToken, {
    httpOnly: true,
    sameSite: getRefreshCookieSameSite(req),
    secure: https,
    path: "/api/auth",
    maxAge: maxAgeMs,
  });
}

function clearRefreshCookie(req: Request, res: Response): void {
  const https = isHttpsRequest(req);
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: getRefreshCookieSameSite(req),
    secure: https,
    path: "/api/auth",
  });
}

function requireCsrfHeaderOrSameOrigin(req: Request, res: Response, next: NextFunction): void {
  const xrw = String(req.headers["x-requested-with"] || "").trim();
  const origin = req.headers.origin;
  const referer = req.headers.referer;

  if (origin && !isOriginAllowed(origin, req)) {
    res.status(403).json({ detail: "Cross-origin request rejected." });
    return;
  }
  if (!origin && referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!isOriginAllowed(refOrigin, req)) {
        res.status(403).json({ detail: "Invalid request referer." });
        return;
      }
    } catch {
      res.status(403).json({ detail: "Malformed referer." });
      return;
    }
  }
  if (xrw !== "JarvisHUD" && !origin && !referer) {
    res.status(403).json({ detail: "Missing anti-CSRF header." });
    return;
  }
  next();
}

function extractBearerToken(req: Request): string | null {
  const authHdr = String(req.headers.authorization || "");
  if (authHdr.startsWith("Bearer ")) return authHdr.slice(7).trim();
  return null;
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  if (isOwnerSetupRequired()) {
    res.status(401).json({ detail: "Initial owner passphrase setup required.", setup_required: true });
    return;
  }
  if (isPanicLocked()) {
    res.status(423).json({ detail: "Jarvis is locked (Panic Lock active).", panic_locked: true });
    return;
  }
  const token = extractBearerToken(req);
  const claims = verifyAccessToken(token);
  if (!claims) {
    res.status(401).json({ detail: "Authentication required" });
    return;
  }
  req.auth = claims;
  if (claims.deviceId) {
    touchCompanionDevice(claims.deviceId, extractClientIp(req));
  }
  next();
}

function requireOwner(req: AuthedRequest, res: Response, next: NextFunction): void {
  if (!req.auth || req.auth.trustLevel !== "owner") {
    res.status(403).json({ detail: "Owner authorization required. Guest sessions have restricted access." });
    return;
  }
  next();
}

function resolveWebAuthnContext(req: Request): { rpID: string; origin: string } {
  const reqOriginRaw = String(req.headers.origin || "").trim();
  const xfp = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const proto = xfp || (req.secure ? "https" : "http");
  const hostHdr = String(req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`).split(",")[0].trim();
  const origin =
    reqOriginRaw && isOriginAllowed(reqOriginRaw, req)
      ? reqOriginRaw.replace(/\/+$/, "")
      : `${proto}://${hostHdr}`;
  let rpID = "localhost";
  try {
    rpID = new URL(origin).hostname || "localhost";
  } catch {
    rpID = "localhost";
  }
  return { rpID, origin };
}

class ConnectionManager {
  public activeConnections = new Set<WebSocket>();
  private connectionTrust = new Map<WebSocket, TrustLevel>();
  private connectionMeta = new Map<WebSocket, { sessionId: string; deviceId?: string }>();
  public currentState = "idle";
  public currentSentiment = "neutral";

  connect(ws: WebSocket, trustLevel: TrustLevel = "guest", sessionId = "", deviceId?: string): void {
    this.activeConnections.add(ws);
    this.connectionTrust.set(ws, trustLevel);
    this.connectionMeta.set(ws, { sessionId, deviceId });
    this.sendJson(ws, {
      type: "state",
      state: this.currentState,
      sentiment: this.currentSentiment,
    });
  }

  disconnect(ws: WebSocket): void {
    this.activeConnections.delete(ws);
    this.connectionTrust.delete(ws);
    this.connectionMeta.delete(ws);
  }

  disconnectDeviceSessions(deviceId: string, revokedSessionIds: string[] = []): number {
    const sessSet = new Set(revokedSessionIds);
    let closed = 0;
    for (const conn of Array.from(this.activeConnections)) {
      const meta = this.connectionMeta.get(conn);
      if (meta && ((deviceId && meta.deviceId === deviceId) || (meta.sessionId && sessSet.has(meta.sessionId)))) {
        try {
          conn.close(4401, "Companion device revoked");
        } catch {
          // ignore
        }
        this.disconnect(conn);
        closed++;
      }
    }
    return closed;
  }

  disconnectAll(code = 4401, reason = "Session revoked"): void {
    for (const conn of Array.from(this.activeConnections)) {
      try {
        conn.close(code, reason);
      } catch {
        // ignore
      }
      this.disconnect(conn);
    }
  }

  sendJson(ws: WebSocket, data: Record<string, any>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  broadcast(data: Record<string, any>, ownerOnly = false): void {
    const payload = JSON.stringify(data);
    for (const conn of Array.from(this.activeConnections)) {
      if (ownerOnly && this.connectionTrust.get(conn) !== "owner") {
        continue;
      }
      if (conn.readyState === WebSocket.OPEN) {
        try {
          conn.send(payload);
        } catch {
          this.disconnect(conn);
        }
      } else {
        this.disconnect(conn);
      }
    }
  }

  setState(state: string, sentiment?: string | null, text?: string | null): void {
    this.currentState = state;
    if (sentiment) this.currentSentiment = sentiment;
    const payload: Record<string, any> = {
      type: "state",
      state: this.currentState,
      sentiment: this.currentSentiment,
    };
    if (text) payload.text = text;
    this.broadcast(payload, false);
  }
}

const manager = new ConnectionManager();
virtualLife.onChange((snapshot) => {
  manager.broadcast({ type: "life_update", snapshot }, true);
});
contextManager.onChange((location, debug) => {
  manager.broadcast(
    {
      type: "context_update",
      location,
      debug,
      virtual_life: virtualLife.getSnapshot(),
    },
    true
  );
});
desktopAgentHub.onStatusChange(() => {
  manager.broadcast(
    {
      type: "desktop_status",
      connected: desktopAgentHub.isConnected(),
      agent: desktopAgentHub.getAgentInfo(),
    },
    true
  );
});
proactiveEngine.onAlert(async (alert) => {
  if (isPanicLocked()) return;
  let audioB64: string | null = null;
  let audioMime: string | null = null;
  const pref = jarvisAI.getPreferredLanguage();
  const alertLang = pref === "auto" ? null : pref;
  const vc = voice.getVoiceConfig();
  const alertVoice = vc.voiceName;
  let alertTts: Awaited<ReturnType<typeof voice.generateTtsAudio>> = null;
  if (alert.speak && manager.activeConnections.size > 0) {
    alertTts = await voice.generateTtsAudio(alert.message, alertLang, { lockedVoiceName: alertVoice });
    if (alertTts) {
      audioB64 = alertTts.audio.toString("base64");
      audioMime = alertTts.mimeType;
    }
  }
  manager.broadcast(
    {
      type: "proactive_alert",
      alert,
      title: alert.title,
      text: alert.message,
      audio_base64: audioB64,
      audio_mime: audioMime,
      voice_name: alertTts?.voiceName || alertVoice,
      tts_model: alertTts?.model || vc.model,
      tts_source: alertTts ? "gemini-tts" : "none",
      active_key: alertTts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
      tts_latency_ms: alertTts?.latencyMs ?? 0,
      detected_language: alertTts?.detectedLanguage || voice.detectLanguage(alert.message),
      tts_failed: Boolean(alert.speak && manager.activeConnections.size > 0 && !alertTts),
    },
    true
  );
  manager.broadcast(
    {
      type: "alert_state",
      active: true,
      reason: alert.title || "Proactive Monitor Alert",
    },
    true
  );
  if (alert.category === "monitor" || alert.category === "briefing") {
    void sendWebPushToAll({
      title: alert.title || "J.A.R.V.I.S Alert",
      body: alert.message,
      bucket: "due",
      tag: `jarvis-proactive-${alert.category}`,
      urgent: alert.sentiment === "sorrow",
    });
  }
});
onAgentPlanUpdate((plan) => {
  manager.broadcast({ type: "agent_plan_update", plan }, true);
});

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

const ALLOWED_AUDIO_MIMES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/wave",
  "audio/x-wav",
  "audio/mp4",
  "audio/aac",
  "video/webm",
]);
const ALLOWED_AUDIO_EXTS = new Set([".webm", ".ogg", ".mp3", ".wav", ".m4a", ".mp4", ".aac"]);
const ALLOWED_VCF_EXTS = new Set([".vcf"]);

const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const mime = String(file.mimetype || "").toLowerCase().split(";")[0].trim();
    if (ALLOWED_AUDIO_MIMES.has(mime) || (mime === "application/octet-stream" && ALLOWED_AUDIO_EXTS.has(ext))) {
      cb(null, true);
      return;
    }
    cb(new ValidationError(`Disallowed audio upload type (${mime || ext || "unknown"})`));
  },
});

const uploadVcf = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const mime = String(file.mimetype || "").toLowerCase().split(";")[0].trim();
    if (ALLOWED_VCF_EXTS.has(ext) || mime === "text/vcard" || mime === "text/x-vcard") {
      cb(null, true);
      return;
    }
    cb(new ValidationError("Only .vcf vCard files are permitted for contact import."));
  },
});

let cachedHelmetHash = "__init__";
let cachedHelmetMw: ReturnType<typeof helmet> | null = null;
app.use((req: Request, res: Response, next: NextFunction) => {
  const { importMapSha256 } = getBuildVersionAndAssets();
  if (!cachedHelmetMw || cachedHelmetHash !== importMapSha256) {
    cachedHelmetHash = importMapSha256;
    cachedHelmetMw = helmet({
      frameguard: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
      hsts: process.env.NODE_ENV === "production" ? { maxAge: 31_536_000, includeSubDomains: true } : false,
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: [
            "'self'",
            "https://www.gstatic.com",
            "https://apis.google.com",
            ...(importMapSha256 ? [`'sha256-${importMapSha256}'`] : []),
          ],
          styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
          fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
          imgSrc: ["'self'", "data:", "blob:", "https:"],
          mediaSrc: ["'self'", "blob:", "data:"],
          connectSrc: [
            "'self'",
            "blob:",
            "data:",
            "ws:",
            "wss:",
            "https://www.gstatic.com",
            "https://*.googleapis.com",
            "https://identitytoolkit.googleapis.com",
            "https://securetoken.googleapis.com",
            "https://accounts.google.com",
          ],
          frameSrc: ["'self'", "https://accounts.google.com", "https://*.firebaseapp.com"],
          workerSrc: ["'self'", "blob:"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: [
            "'self'",
            "https://aistudio.google.com",
            "https://*.google.com",
            "https://*.googleusercontent.com",
            "https://*.scf.usercontent.goog",
          ],
          upgradeInsecureRequests: process.env.NODE_ENV === "production" ? [] : null,
        },
      },
    });
  }
  cachedHelmetMw(req, res, next);
});

app.use((req: Request, res: Response, next: NextFunction) => {
  const reqId = crypto.randomUUID().slice(0, 8);
  const start = performance.now();
  res.setHeader("X-Request-ID", reqId);
  res.on("finish", () => {
    const ms = (performance.now() - start).toFixed(2);
    if (!res.headersSent) res.setHeader("X-Process-Time-ms", ms);
  });
  next();
});

const apiRateLimiter = rateLimitMiddleware({
  windowMs: 60_000,
  max: 120,
  keyPrefix: "api",
});
const aiRateLimiter = rateLimitMiddleware({
  windowMs: 60_000,
  max: 30,
  keyPrefix: "ai",
  message: "AI rate limit reached briefly, Sir. Please wait a moment.",
});
const wsMessageLimiter = new SlidingWindowLimiter({
  windowMs: 60_000,
  max: 25,
  keyPrefix: "ws",
});

app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin) {
    if (!isOriginAllowed(origin, req)) {
      if (req.method === "OPTIONS" || req.path.startsWith("/api/")) {
        res.status(403).json({ detail: "CORS origin not allowed." });
        return;
      }
    } else {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Workspace-Token,X-Requested-With");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

app.use(express.json({ limit: "8mb" }));
app.use(cookieParser());
app.get(["/", "/face", "/face/", "/face/index.html"], (_req: Request, res: Response, next: NextFunction) => {
  const { version, indexHtml } = getBuildVersionAndAssets();
  if (!indexHtml) {
    next();
    return;
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("X-Jarvis-Build", version);
  res.send(indexHtml);
});
app.get("/face/sw.js", (_req: Request, res: Response) => {
  const { version, swJs } = getBuildVersionAndAssets();
  if (!swJs) {
    res.status(404).end();
    return;
  }
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Service-Worker-Allowed", "/");
  res.setHeader("X-Jarvis-Build", version);
  res.send(swJs);
});
app.use("/face", (req: Request, res: Response, next: NextFunction) => {
  const curVer = getBuildVersionAndAssets().version;
  const reqVer = typeof req.query.v === "string" ? req.query.v.trim() : "";
  if (reqVer && reqVer === curVer && /\.(js|mjs|css|vrm|jpg|jpeg|png|webp|woff2?)$/i.test(req.path)) {
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  } else {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
  next();
});
app.use(
  "/face",
  express.static(FACE_DIR, {
    etag: true,
    lastModified: true,
  })
);
app.use("/api", apiRateLimiter);

// ---------------- Mandatory Auth, Setup, TOTP 2FA, Rotating Refresh & Security Endpoints ----------------
const setupPinSchema = z.object({
  pin: z.string().trim().regex(/^\d{4}$/, "Owner PIN must be exactly 4 digits (0-9)"),
});

const loginSchema = z.object({
  pin: z.string().max(128).optional().default(""),
  totp_code: z.string().max(32).optional().default(""),
  guest_code: z.string().max(64).optional().default(""),
  unlock_panic: z.boolean().optional(),
});

app.get("/api/auth/status", (req: Request, res: Response) => {
  const tok = extractBearerToken(req);
  const claims = !isPanicLocked() ? verifyAccessToken(tok) : null;
  const sec = getSecurityStateSnapshot();
  const pinSrc = getActiveOwnerPinHash().source;
  const envPinLen = String(process.env.JARVIS_PIN || "").trim().replace(/^['"]|['"]$/g, "").trim().length;
  res.json({
    auth_required: true,
    setup_required: isOwnerSetupRequired(),
    pin_source: pinSrc === "none" ? "none" : pinSrc === "db_claimed" ? "db" : "env",
    pin_mode: pinSrc,
    env_pin_len: envPinLen,
    storage_mode: db.getMode(),
    totp_enabled: Boolean(sec.totpEnabled),
    passkey_enabled: getPasskeySummary().enabled,
    panic_locked: isPanicLocked(),
    authenticated: Boolean(claims),
    role: claims?.role || "guest",
    trust_level: claims?.trustLevel || "guest",
    device_id: claims?.deviceId || null,
  });
});

app.post(
  "/api/auth/setup",
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    const { pin } = parseZodBody(setupPinSchema, req.body);
    const result = await claimInitialOwnerPin(pin, ip);
    if (!result.ok) {
      res.status(409).json({ detail: result.error || "Owner passphrase already configured." });
      return;
    }
    const ua = String(req.headers["user-agent"] || "");
    const session = createRefreshTokenSession({ role: "owner", trustLevel: "owner", userAgent: ua, ip });
    const accessToken = issueAccessToken({ role: "owner", trustLevel: "owner", sessionId: session.sessionId });
    setRefreshCookie(req, res, session.rawRefreshToken, REFRESH_TOKEN_TTL_MS);
    res.json({
      authenticated: true,
      token: accessToken,
      expires_in: ACCESS_TOKEN_TTL_SEC,
      role: "owner",
      trust_level: "owner",
    });
  })
);

app.post(
  "/api/auth/login",
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    const ua = String(req.headers["user-agent"] || "");
    const rl = loginLimiter.consume(ip);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      res.status(429).json({ detail: `Too many login requests. Wait ${rl.retryAfterSec}s.` });
      return;
    }
    const lockout = checkAuthLockout(ip);
    if (!lockout.allowed) {
      res.setHeader("Retry-After", String(lockout.retryAfterSec));
      res.status(429).json({
        detail: `Account temporarily locked due to failed attempts. Retry in ${lockout.retryAfterSec}s.`,
      });
      return;
    }

    const body = parseZodBody(loginSchema, req.body);

    if (body.guest_code.trim()) {
      if (isPanicLocked()) {
        res.status(423).json({ detail: "Panic lock is active. Only owner authentication can unlock Jarvis." });
        return;
      }
      const g = redeemGuestCode(body.guest_code);
      if (!g.valid || !g.expiresAt) {
        const fail = recordAuthFailure(ip, "Invalid or expired guest passcode");
        if (fail.retryAfterSec > 0) res.setHeader("Retry-After", String(fail.retryAfterSec));
        res.status(401).json({ detail: "Invalid or expired guest passcode." });
        return;
      }
      resetAuthFailures(ip);
      loginLimiter.reset(ip);
      const ttlMs = Math.max(60_000, g.expiresAt - Date.now());
      const session = createRefreshTokenSession({
        role: "guest",
        trustLevel: "guest",
        userAgent: ua,
        ip,
        ttlMs,
      });
      const accessToken = issueAccessToken({
        role: "guest",
        trustLevel: "guest",
        sessionId: session.sessionId,
        guestExpiresAt: g.expiresAt,
      });
      setRefreshCookie(req, res, session.rawRefreshToken, ttlMs);
      recordSecurityAudit("guest_login", "info", "guest", "guest", ip, "Guest passcode redeemed");
      res.json({
        authenticated: true,
        token: accessToken,
        expires_in: Math.min(ACCESS_TOKEN_TTL_SEC, Math.floor(ttlMs / 1000)),
        role: "guest",
        trust_level: "guest",
        guest_expires_at: g.expiresAt,
      });
      return;
    }

    const pinInfo = getActiveOwnerPinHash();
    if (!pinInfo.hash) {
      res.status(401).json({ detail: "Initial owner passphrase setup required.", setup_required: true });
      return;
    }

    const pinValid = await verifyPin(body.pin.trim(), pinInfo.hash);
    if (!pinValid) {
      const fail = recordAuthFailure(ip, "Invalid owner PIN/passphrase attempt");
      memory.logIssue("login_failed", "auth", "Invalid owner login attempt");
      if (fail.retryAfterSec > 0) {
        res.setHeader("Retry-After", String(fail.retryAfterSec));
        res.status(429).json({ detail: `Invalid PIN. Locked for ${fail.retryAfterSec}s.` });
        return;
      }
      res.status(401).json({ detail: "Invalid PIN or passphrase." });
      return;
    }

    const sec = getSecurityStateSnapshot();
    if (sec.totpEnabled) {
      if (!body.totp_code.trim()) {
        res.status(401).json({ detail: "2FA authenticator or recovery code required.", totp_required: true });
        return;
      }
      const totpOk = await verifyTotpOrRecovery(body.totp_code);
      if (!totpOk) {
        const fail = recordAuthFailure(ip, "Invalid 2FA authenticator code");
        if (fail.retryAfterSec > 0) res.setHeader("Retry-After", String(fail.retryAfterSec));
        res.status(401).json({ detail: "Invalid 2FA code.", totp_required: true });
        return;
      }
    }

    if (isPanicLocked()) {
      setPanicLocked(false, ip);
    }

    resetAuthFailures(ip);
    loginLimiter.reset(ip);
    const session = createRefreshTokenSession({ role: "owner", trustLevel: "owner", userAgent: ua, ip });
    const accessToken = issueAccessToken({ role: "owner", trustLevel: "owner", sessionId: session.sessionId });
    setRefreshCookie(req, res, session.rawRefreshToken, REFRESH_TOKEN_TTL_MS);
    recordSecurityAudit("owner_login", "info", "owner", "owner", ip, `Owner authenticated (${pinInfo.source})`);
    res.json({
      authenticated: true,
      token: accessToken,
      expires_in: ACCESS_TOKEN_TTL_SEC,
      role: "owner",
      trust_level: "owner",
    });
  })
);

app.post("/api/auth/refresh", requireCsrfHeaderOrSameOrigin, (req: Request, res: Response) => {
  const ip = extractClientIp(req);
  if (isOwnerSetupRequired()) {
    res.status(401).json({ detail: "Initial owner passphrase setup required.", setup_required: true });
    return;
  }
  if (isPanicLocked()) {
    clearRefreshCookie(req, res);
    res.status(423).json({ detail: "Panic lock active.", panic_locked: true });
    return;
  }
  const rawRefresh = String(req.cookies?.[REFRESH_COOKIE_NAME] || "");
  if (!rawRefresh) {
    res.status(401).json({ detail: "No active session cookie." });
    return;
  }
  const rot = rotateRefreshToken(rawRefresh, {
    userAgent: String(req.headers["user-agent"] || ""),
    ip,
  });
  if (!rot.ok) {
    clearRefreshCookie(req, res);
    res.status(401).json({ detail: rot.reason });
    return;
  }
  const ttlMs =
    rot.claims.role === "guest" && rot.claims.guestExpiresAt
      ? Math.max(60_000, rot.claims.guestExpiresAt - Date.now())
      : REFRESH_TOKEN_TTL_MS;
  setRefreshCookie(req, res, rot.rawRefreshToken, ttlMs);
  res.json({
    authenticated: true,
    token: rot.accessToken,
    expires_in: ACCESS_TOKEN_TTL_SEC,
    role: rot.claims.role,
    trust_level: rot.claims.trustLevel,
    device_id: rot.claims.deviceId || null,
  });
});

app.post("/api/auth/logout", requireCsrfHeaderOrSameOrigin, (req: Request, res: Response) => {
  const rawRefresh = req.cookies?.[REFRESH_COOKIE_NAME] ? String(req.cookies[REFRESH_COOKIE_NAME]) : null;
  const claims = verifyAccessToken(extractBearerToken(req));
  revokeRefreshToken(rawRefresh, claims?.sessionId || null);
  clearRefreshCookie(req, res);
  res.json({ authenticated: false });
});

// ---------------- Secure Mobile Companion: Biometric Passkeys, QR Pairing, Safe Launcher & Remote Lock ----------------
const passkeyVerifySchema = z.object({
  challengeId: z.string().trim().min(4).max(120),
  response: z.record(z.string(), z.any()),
});

app.post(
  "/api/auth/passkey/begin",
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    const rl = loginLimiter.consume(ip);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      res.status(429).json({ detail: `Too many requests. Wait ${rl.retryAfterSec}s.` });
      return;
    }
    const lockout = checkAuthLockout(ip);
    if (!lockout.allowed) {
      res.setHeader("Retry-After", String(lockout.retryAfterSec));
      res.status(429).json({ detail: `Account temporarily locked. Retry in ${lockout.retryAfterSec}s.` });
      return;
    }
    if (isOwnerSetupRequired()) {
      res.status(401).json({ detail: "Initial owner passphrase setup required.", setup_required: true });
      return;
    }
    if (isPanicLocked()) {
      res.status(423).json({ detail: "Panic lock is active. Unlock with your Owner passphrase first." });
      return;
    }
    const { rpID, origin } = resolveWebAuthnContext(req);
    const begun = await beginPasskeyAuthentication({ rpID, origin });
    if (!begun) {
      res.status(404).json({ detail: "No biometric passkey is registered on this companion yet." });
      return;
    }
    res.json(begun);
  })
);

app.post(
  "/api/auth/passkey/verify",
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    const ua = String(req.headers["user-agent"] || "");
    const rl = loginLimiter.consume(ip);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      res.status(429).json({ detail: `Too many requests. Wait ${rl.retryAfterSec}s.` });
      return;
    }
    const lockout = checkAuthLockout(ip);
    if (!lockout.allowed) {
      res.setHeader("Retry-After", String(lockout.retryAfterSec));
      res.status(429).json({ detail: `Account temporarily locked. Retry in ${lockout.retryAfterSec}s.` });
      return;
    }
    if (isPanicLocked()) {
      res.status(423).json({ detail: "Panic lock is active. Unlock with your Owner passphrase first." });
      return;
    }

    const body = parseZodBody(passkeyVerifySchema, req.body);
    const { rpID, origin } = resolveWebAuthnContext(req);
    const authRes = await finishPasskeyAuthentication({
      challengeId: body.challengeId,
      response: body.response as any,
      expectedOrigin: origin,
      expectedRPID: rpID,
      ip,
      userAgent: ua,
    });
    if (!authRes.ok) {
      const fail = recordAuthFailure(ip, authRes.error);
      if (fail.retryAfterSec > 0) res.setHeader("Retry-After", String(fail.retryAfterSec));
      res.status(401).json({ detail: authRes.error });
      return;
    }

    resetAuthFailures(ip);
    loginLimiter.reset(ip);
    const session = createRefreshTokenSession({
      role: "owner",
      trustLevel: "owner",
      deviceId: authRes.deviceId,
      userAgent: ua,
      ip,
    });
    const accessToken = issueAccessToken({
      role: "owner",
      trustLevel: "owner",
      sessionId: session.sessionId,
      deviceId: authRes.deviceId,
    });
    setRefreshCookie(req, res, session.rawRefreshToken, REFRESH_TOKEN_TTL_MS);
    res.json({
      authenticated: true,
      token: accessToken,
      expires_in: ACCESS_TOKEN_TTL_SEC,
      role: "owner",
      trust_level: "owner",
      device_id: authRes.deviceId,
      label: authRes.label,
    });
  })
);

const companionClaimSchema = z.object({
  pair_code: z.string().trim().min(6).max(64),
  label: z.string().trim().max(64).optional(),
  platform: z.enum(["android", "ios", "desktop", "unknown"]).optional(),
  device_id: z.string().trim().max(64).optional(),
});

app.post(
  "/api/companion/pair/claim",
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    const ua = String(req.headers["user-agent"] || "");
    const rl = loginLimiter.consume(ip);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      res.status(429).json({ detail: `Too many requests. Wait ${rl.retryAfterSec}s.` });
      return;
    }
    const lockout = checkAuthLockout(ip);
    if (!lockout.allowed) {
      res.setHeader("Retry-After", String(lockout.retryAfterSec));
      res.status(429).json({ detail: `Temporarily locked. Retry in ${lockout.retryAfterSec}s.` });
      return;
    }
    if (isPanicLocked()) {
      res.status(423).json({ detail: "Panic lock is active. Pairing is disabled until owner unlocks." });
      return;
    }

    const body = parseZodBody(companionClaimSchema, req.body);
    const claimed = claimCompanionPairing({
      pairCode: body.pair_code,
      label: body.label,
      platform: body.platform,
      userAgent: ua,
      ip,
      deviceIdHint: body.device_id,
    });
    if (!claimed.ok) {
      const fail = recordAuthFailure(ip, claimed.error);
      if (fail.retryAfterSec > 0) res.setHeader("Retry-After", String(fail.retryAfterSec));
      res.status(401).json({ detail: claimed.error });
      return;
    }

    resetAuthFailures(ip);
    loginLimiter.reset(ip);
    const session = createRefreshTokenSession({
      role: "owner",
      trustLevel: "owner",
      deviceId: claimed.device.deviceId,
      userAgent: ua,
      ip,
    });
    const accessToken = issueAccessToken({
      role: "owner",
      trustLevel: "owner",
      sessionId: session.sessionId,
      deviceId: claimed.device.deviceId,
    });
    setRefreshCookie(req, res, session.rawRefreshToken, REFRESH_TOKEN_TTL_MS);
    res.json({
      authenticated: true,
      token: accessToken,
      expires_in: ACCESS_TOKEN_TTL_SEC,
      role: "owner",
      trust_level: "owner",
      device_id: claimed.device.deviceId,
      device: claimed.device,
    });
  })
);

app.get("/api/companion/devices", requireAuth, requireOwner, (req: AuthedRequest, res: Response) => {
  res.json({
    devices: listCompanionDevices(),
    passkeys: getPasskeySummary(),
    current_device_id: req.auth?.deviceId || null,
    financial_shield: "enforced",
    pc_connected: desktopAgentHub.isConnected(),
  });
});

app.post(
  "/api/companion/pair/create",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (req: Request, res: Response) => {
    const body = parseZodBody(z.object({ label_hint: z.string().trim().max(64).optional() }), req.body || {});
    const { origin } = resolveWebAuthnContext(req);
    const created = await createCompanionPairing({
      origin,
      createdByIp: extractClientIp(req),
      labelHint: body.label_hint,
    });
    res.json({
      pair_id: created.pairId,
      pair_code: created.pairCode,
      pair_url: created.pairUrl,
      qr_data_url: created.qrDataUrl,
      expires_at: created.expiresAt,
      ttl_sec: created.ttlSec,
    });
  })
);

app.post(
  "/api/companion/devices/register-current",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  (req: AuthedRequest, res: Response) => {
    const ip = extractClientIp(req);
    const ua = String(req.headers["user-agent"] || "");
    const body = parseZodBody(
      z.object({
        label: z.string().trim().max(64).optional(),
        platform: z.enum(["android", "ios", "desktop", "unknown"]).optional(),
        device_id: z.string().trim().max(64).optional(),
      }),
      req.body || {}
    );
    const deviceId =
      req.auth?.deviceId ||
      deriveCompanionDeviceId({
        explicitDeviceId: body.device_id,
        userAgent: ua,
        platform: body.platform,
      });
    const device = upsertCompanionDevice({
      deviceId,
      label: body.label,
      platform: body.platform,
      userAgent: ua,
      ip,
    });
    const session = createRefreshTokenSession({
      role: "owner",
      trustLevel: "owner",
      deviceId: device.deviceId,
      userAgent: ua,
      ip,
    });
    const accessToken = issueAccessToken({
      role: "owner",
      trustLevel: "owner",
      sessionId: session.sessionId,
      deviceId: device.deviceId,
    });
    setRefreshCookie(req, res, session.rawRefreshToken, REFRESH_TOKEN_TTL_MS);
    res.json({
      ok: true,
      device,
      device_id: device.deviceId,
      token: accessToken,
      expires_in: ACCESS_TOKEN_TTL_SEC,
      devices: listCompanionDevices(),
    });
  }
);

app.post(
  "/api/companion/devices/:deviceId/revoke",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  (req: Request, res: Response) => {
    const deviceId = String(req.params.deviceId || "").trim();
    const out = revokeCompanionDevice(deviceId, extractClientIp(req));
    if (!out.ok) {
      res.status(404).json({ detail: "Companion device not found." });
      return;
    }
    const disconnectedWs = manager.disconnectDeviceSessions(deviceId, out.revokedSessionIds);
    res.json({
      ok: true,
      disconnected_ws: disconnectedWs,
      devices: listCompanionDevices(),
      passkeys: getPasskeySummary(),
    });
  }
);

app.post(
  "/api/companion/passkey/register-options",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const ua = String(req.headers["user-agent"] || "");
    const body = parseZodBody(
      z.object({
        label: z.string().trim().max(64).optional(),
        device_id: z.string().trim().max(64).optional(),
        platform: z.enum(["android", "ios", "desktop", "unknown"]).optional(),
      }),
      req.body || {}
    );
    const deviceId =
      req.auth?.deviceId ||
      deriveCompanionDeviceId({
        explicitDeviceId: body.device_id,
        userAgent: ua,
        platform: body.platform,
      });
    const { rpID, origin } = resolveWebAuthnContext(req);
    const out = await beginPasskeyRegistration({
      rpID,
      origin,
      deviceId,
      label: body.label,
    });
    res.json({ ...out, deviceId });
  })
);

app.post(
  "/api/companion/passkey/register-verify",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    const ua = String(req.headers["user-agent"] || "");
    const body = parseZodBody(
      z.object({
        challengeId: z.string().trim().min(4).max(120),
        response: z.record(z.string(), z.any()),
        platform: z.enum(["android", "ios", "desktop", "unknown"]).optional(),
      }),
      req.body
    );
    const { rpID, origin } = resolveWebAuthnContext(req);
    const verified = await finishPasskeyRegistration({
      challengeId: body.challengeId,
      response: body.response as any,
      expectedOrigin: origin,
      expectedRPID: rpID,
      ip,
      userAgent: ua,
      platform: body.platform,
    });
    if (!verified.ok) {
      res.status(400).json({ detail: verified.error });
      return;
    }
    res.json({
      ok: true,
      passkey: verified.passkey,
      devices: listCompanionDevices(),
      passkeys: getPasskeySummary(),
    });
  })
);

app.delete(
  "/api/companion/passkeys/:id",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  (req: Request, res: Response) => {
    const deleted = deletePasskeyById(String(req.params.id || "").trim(), extractClientIp(req));
    res.json({
      deleted,
      passkeys: getPasskeySummary(),
      devices: listCompanionDevices(),
    });
  }
);

app.post(
  "/api/companion/safe-launch",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  (req: Request, res: Response) => {
    const body = parseZodBody(
      z.object({
        url: z.string().trim().min(1).max(1024),
        native_url: z.string().trim().max(1024).optional(),
      }),
      req.body
    );
    try {
      const safeUrl = assertSafeMobileDeepLink(body.url, "mobile_companion_launch");
      const safeNative = body.native_url
        ? assertSafeMobileDeepLink(body.native_url, "mobile_companion_native_launch")
        : null;
      res.json({ safe: true, url: safeUrl, native_url: safeNative });
    } catch (err) {
      res.status(403).json({
        safe: false,
        detail: err instanceof Error ? err.message : "Blocked by mobile security policy.",
      });
    }
  }
);

app.post(
  "/api/companion/remote-lock",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    const { target } = parseZodBody(z.object({ target: z.enum(["pc", "all"]) }), req.body);
    if (target === "pc") {
      const closed = desktopAgentHub.disconnectAgent("Disconnected remotely from Mobile Companion");
      recordSecurityAudit("remote_pc_lock", "warn", "owner", "owner", ip, `Owner remotely disconnected PC Desktop Agent (active=${closed})`);
      res.json({ ok: true, target: "pc", pc_disconnected: closed, pc_connected: desktopAgentHub.isConnected() });
      return;
    }
    setPanicLocked(true, ip);
    clearRefreshCookie(req, res);
    desktopAgentHub.disconnectAgent("Global Panic Lock activated");
    manager.disconnectAll(4401, "Remote Panic Lock activated");
    res.json({ ok: true, target: "all", panic_locked: true });
  }
);

app.get("/api/security/overview", requireAuth, requireOwner, (_req: Request, res: Response) => {
  const sec = getSecurityStateSnapshot();
  const pinInfo = getActiveOwnerPinHash();
  res.json({
    totp_enabled: Boolean(sec.totpEnabled),
    panic_locked: isPanicLocked(),
    retention_days: sec.retentionDays || 90,
    pin_source: pinInfo.source,
    setup_required: isOwnerSetupRequired(),
    active_sessions: sec.refreshTokens.filter((t) => !t.revokedAt && Date.parse(t.expiresAt) > Date.now()).length,
    alerts: getSecurityAlerts(25),
    audit_log: getSecurityAuditLog(50),
  });
});

app.post("/api/security/totp/setup", requireAuth, requireOwner, (_req: Request, res: Response) => {
  const secret = generateTotpSecret();
  const uri = buildTotpUri(secret, "Zain");
  res.json({ secret, otpauth_uri: uri });
});

const totpEnableSchema = z.object({
  secret: z.string().min(16).max(128),
  code: z.string().regex(/^\d{6}$/, "6-digit code required"),
});

app.post(
  "/api/security/totp/enable",
  requireAuth,
  requireOwner,
  asyncHandler(async (req: Request, res: Response) => {
    const { secret, code } = parseZodBody(totpEnableSchema, req.body);
    const out = await enableTotpForOwner(secret, code);
    if (!out.ok) {
      throw new ValidationError(out.error || "Invalid authenticator verification code.");
    }
    res.json({ ok: true, recovery_codes: out.recoveryCodes || [] });
  })
);

const totpDisableSchema = z.object({
  pin: z.string().min(1).max(128),
});

app.post(
  "/api/security/totp/disable",
  requireAuth,
  requireOwner,
  asyncHandler(async (req: Request, res: Response) => {
    const { pin } = parseZodBody(totpDisableSchema, req.body);
    const pinInfo = getActiveOwnerPinHash();
    if (!pinInfo.hash || !(await verifyPin(pin.trim(), pinInfo.hash))) {
      res.status(401).json({ detail: "Valid owner PIN required to disable 2FA." });
      return;
    }
    disableTotpForOwner();
    res.json({ ok: true });
  })
);

app.post("/api/security/panic", requireAuth, requireOwner, (req: Request, res: Response) => {
  const ip = extractClientIp(req);
  setPanicLocked(true, ip);
  clearRefreshCookie(req, res);
  manager.disconnectAll(4401, "Panic Lock activated");
  res.json({ panic_locked: true });
});

const guestPassSchema = z.object({
  minutes: z.coerce.number().int().min(5).max(240).default(30),
});

app.post("/api/security/guest-pass", requireAuth, requireOwner, (req: Request, res: Response) => {
  const { minutes } = parseZodBody(guestPassSchema, req.body);
  const created = createGuestPasscodeSession(minutes);
  res.json({
    guest_code: created.guestCode,
    expires_at: created.expiresAt,
    minutes,
  });
});

const retentionSchema = z.object({
  days: z.coerce.number().int().min(1).max(3650),
});

app.post("/api/security/retention", requireAuth, requireOwner, (req: Request, res: Response) => {
  const { days } = parseZodBody(retentionSchema, req.body);
  getSecurityStateSnapshot().retentionDays = days;
  const pruned = memory.pruneByRetentionDays(days);
  db.flushLocalSync();
  recordSecurityAudit("retention_updated", "info", "owner", "owner", extractClientIp(req), `Retention set to ${days}d`);
  res.json({ retention_days: days, pruned });
});

app.get("/api/security/export", requireAuth, requireOwner, (req: Request, res: Response) => {
  const payload = memory.exportAllUserData();
  recordSecurityAudit("user_data_exported", "info", "owner", "owner", extractClientIp(req), "Owner exported user data JSON");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="jarvis-export-${new Date().toISOString().slice(0, 10)}.json"`);
  res.send(JSON.stringify(payload, null, 2));
});

const wipeSchema = z.object({
  pin: z.string().min(1).max(128),
  confirm: z.literal("WIPE"),
});

app.post(
  "/api/security/wipe",
  requireAuth,
  requireOwner,
  asyncHandler(async (req: Request, res: Response) => {
    const { pin } = parseZodBody(wipeSchema, req.body);
    const pinInfo = getActiveOwnerPinHash();
    if (!pinInfo.hash || !(await verifyPin(pin.trim(), pinInfo.hash))) {
      res.status(401).json({ detail: "Valid owner PIN required to wipe data." });
      return;
    }
    memory.wipeAllUserData(true);
    jarvisAI.reset();
    res.json({ status: "wiped" });
  })
);

app.post("/api/security/alerts/ack", requireAuth, requireOwner, (_req: Request, res: Response) => {
  acknowledgeSecurityAlerts();
  res.json({ ok: true, alerts: getSecurityAlerts(25) });
});

function buildDashboardPayload(trustLevel: TrustLevel = "owner"): Record<string, any> {
  const isOwner = trustLevel === "owner";
  const pending = isOwner ? memory.getTodos("pending") : [];
  pending.forEach((t, idx) => {
    t.number = idx + 1;
    t.due_readable = tools.formatDueReadable(t.due_time);
    t.snoozed_readable = t.snoozed_until ? tools.formatDueReadable(t.snoozed_until) : null;
  });
  const completed = isOwner ? memory.getCompletedHistory(30) : [];
  completed.forEach((c) => {
    c.completed_readable = tools.formatDueReadable(c.completed_at);
  });

  return {
    trust_level: trustLevel,
    todos: pending,
    completed_tasks: completed,
    push_status: isOwner ? getPushPublicStatus() : null,
    reminder_feed: isOwner ? getReminderFeed(false) : [],
    task_report_daily: isOwner ? memory.getTaskReport("daily") : { completed_today: 0, pending_count: 0 },
    task_report_weekly: isOwner ? memory.getTaskReport("weekly") : { completed_week: 0 },
    contacts: isOwner ? memory.listContacts() : [],
    memories: isOwner ? memory.recall() : [],
    skills: isOwner ? memory.getSkills() : [],
    episodes: isOwner ? memory.getRecentEpisodes(12) : [],
    virtual_life: isOwner ? virtualLife.getSnapshot() : { mood: "calm", highlights: [], worldUpdates: [] },
    key_status: keyManager.getPublicStatus(),
    files: isOwner ? memory.listWorkspaceFiles() : [],
    pc_env: isOwner ? getPcEnvironmentInfo() : { available: false },
    desktop_agent: isOwner
      ? {
          connected: desktopAgentHub.isConnected(),
          agent: desktopAgentHub.getAgentInfo(),
        }
      : { connected: false, agent: null },
    monitors: isOwner ? memory.listMonitors() : [],
    patterns: isOwner ? memory.analyzeUserPatterns() : null,
    agent_plans: isOwner ? memory.listAgentPlanRuns(8) : [],
    whatsapp_cloud_configured: isOwner
      ? Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID)
      : false,
    system_report_weekly: isOwner ? memory.getSystemReport("weekly") : { issues: [], unresolved_count: 0 },
    system_report_monthly: isOwner ? memory.getSystemReport("monthly") : { issues: [], unresolved_count: 0 },
    user_mood: jarvisAI.getLastUserMood(),
    chat_history: isOwner ? memory.getRecentChatMessages(30) : [],
    location_context: contextManager.getResolvedLocation(),
    time_debug: contextManager.getDebugInfo(),
    quota_telemetry: keyManager.getQuotaTelemetry(),
    latency_telemetry: latencyTracker.getTelemetry(),
    voice_config: voice.getVoiceConfig(),
    voice_diagnostics: voice.getVoiceDiagnosticsSnapshot(),
    build_version: getBuildVersionAndAssets().version,
  };
}

app.get("/api/dashboard", requireAuth, (req: AuthedRequest, res: Response) => {
  res.json(buildDashboardPayload(req.auth?.trustLevel || "guest"));
});

const contextSchema = z.object({
  timezone: z.string().max(80).nullable().optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lon: z.number().min(-180).max(180).nullable().optional(),
  accuracy: z.number().min(0).max(1_000_000).nullable().optional(),
  city: z.string().max(120).nullable().optional(),
  country: z.string().max(120).nullable().optional(),
  utcOffsetMinutes: z.number().min(-840).max(840).nullable().optional(),
  locale: z.string().max(40).nullable().optional(),
  permissionDenied: z.boolean().optional(),
  permissionState: z.enum(["granted", "denied", "prompt"]).optional(),
  geoError: z.string().max(240).nullable().optional(),
});

app.get("/api/context", requireAuth, (_req: Request, res: Response) => {
  res.json({
    location: contextManager.getResolvedLocation(),
    debug: contextManager.getDebugInfo(),
  });
});

app.post(
  "/api/context",
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const body = parseZodBody(contextSchema, req.body);
    const clientIp = extractClientIp(req);
    const location = await contextManager.updateClientContext({
      timezone: body.timezone ?? null,
      lat: body.lat ?? null,
      lon: body.lon ?? null,
      accuracy: body.accuracy ?? null,
      city: body.city ?? null,
      country: body.country ?? null,
      utcOffsetMinutes: body.utcOffsetMinutes ?? null,
      locale: body.locale ?? null,
      permissionDenied: body.permissionDenied,
      permissionState: body.permissionState,
      geoError: body.geoError ?? null,
      clientIp,
    });
    res.json({
      status: "ok",
      location,
      debug: contextManager.getDebugInfo(),
      virtual_life: virtualLife.getSnapshot(),
    });
  })
);

app.post(
  "/api/location/manual",
  requireAuth,
  requireOwner,
  asyncHandler(async (req: Request, res: Response) => {
    const { city } = parseZodBody(z.object({ city: z.string().trim().min(1).max(120) }), req.body);
    const location = await contextManager.setManualLocation(city);
    res.json({
      status: "ok",
      location,
      debug: contextManager.getDebugInfo(),
      virtual_life: virtualLife.getSnapshot(),
    });
  })
);

app.delete(
  "/api/location/manual",
  requireAuth,
  requireOwner,
  asyncHandler(async (req: Request, res: Response) => {
    contextManager.clearManualLocation();
    const clientIp = extractClientIp(req);
    const location = await contextManager.updateClientContext({ clientIp });
    res.json({
      status: "ok",
      location,
      debug: contextManager.getDebugInfo(),
      virtual_life: virtualLife.getSnapshot(),
    });
  })
);

app.get("/api/hud/telemetry", requireAuth, requireOwner, (_req: Request, res: Response) => {
  const mem = process.memoryUsage();
  const sysReport = memory.getSystemReport("weekly");
  const keyStatus = keyManager.getPublicStatus();
  const life = virtualLife.getSnapshot();
  res.json({
    rss_mb: Math.round(mem.rss / (1024 * 1024)),
    heap_mb: Math.round(mem.heapUsed / (1024 * 1024)),
    uptime_sec: Math.round(process.uptime()),
    load_avg: Number((os.loadavg()[0] || 0).toFixed(2)),
    cpu_count: os.cpus().length || 1,
    free_mem_mb: Math.round(os.freemem() / (1024 * 1024)),
    total_mem_mb: Math.round(os.totalmem() / (1024 * 1024)),
    ws_clients: manager.activeConnections.size,
    db_mode: db.getMode(),
    pgvector: db.hasPgVector(),
    tools_count: tools.toolRegistry.getAll().length,
    desktop_agent_connected: desktopAgentHub.isConnected(),
    desktop_agent_device: desktopAgentHub.getAgentInfo()?.deviceName || null,
    user_mood: jarvisAI.getLastUserMood(),
    jarvis_state: manager.currentState,
    life_mood: life.mood,
    unresolved_issues: Number(sysReport.unresolved_count || 0),
    active_key: keyStatus.activeLabel || "None",
    location_context: contextManager.getResolvedLocation(),
    time_debug: contextManager.getDebugInfo(),
    quota_summary: keyManager.getQuotaTelemetry().summary,
    latency_summary: latencyTracker.getSummary(),
    voice_diagnostics: voice.getVoiceDiagnosticsSnapshot(),
    build_version: getBuildVersionAndAssets().version,
  });
});

app.get(
  "/api/hud/weather",
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const rawCity = String(req.query.city || "").trim().slice(0, 120);
    const wx = await tools.getWeather(rawCity);
    res.json({
      ...wx,
      location_context: contextManager.getResolvedLocation(),
    });
  })
);

app.get("/api/memories", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ memories: memory.recall() });
});

const memorySaveSchema = z.object({
  key: z.string().trim().min(1, "Memory key is required").max(160),
  value: z.string().trim().min(1, "Memory value is required").max(4000),
  category: z.string().trim().max(60).optional().default("personal"),
});

app.post("/api/memories", requireAuth, requireOwner, (req: Request, res: Response) => {
  const { key, value, category } = parseZodBody(memorySaveSchema, req.body);
  try {
    const fact = memory.remember(key, value, category || "personal");
    res.json({ status: "saved", fact, memories: memory.recall() });
  } catch (err) {
    throw new ValidationError(err instanceof Error ? err.message : "Blocked by security policy");
  }
});

app.delete("/api/memories/:key", requireAuth, requireOwner, (req: Request, res: Response) => {
  const deleted = memory.forgetMemory(String(req.params.key || ""));
  res.json({ deleted, memories: memory.recall() });
});

app.post("/api/memories/clear", requireAuth, requireOwner, (_req: Request, res: Response) => {
  const cleared = memory.clearMemories();
  res.json({ cleared, memories: [] });
});

app.get("/api/tools", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ tools: tools.toolRegistry.listManifest() });
});

app.get(
  "/api/memory/search",
  requireAuth,
  requireOwner,
  asyncHandler(async (req: Request, res: Response) => {
    const q = String(req.query.q || "").trim().slice(0, 300);
    const limit = Math.min(20, Math.max(1, Number(req.query.limit || 5)));
    if (!q) {
      throw new ValidationError("Query parameter 'q' is required.");
    }
    const matches = await memory.searchSemanticMemory(q, limit);
    res.json({ query: q, count: matches.length, matches });
  })
);

app.get("/api/keys", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({
    ...keyManager.getPublicStatus(),
    quota_telemetry: keyManager.getQuotaTelemetry(),
  });
});

app.get("/api/quota", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json(keyManager.getQuotaTelemetry());
});

app.get("/api/latency", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json(latencyTracker.getTelemetry());
});

app.post("/api/quota/flush-learn", requireAuth, requireOwner, asyncHandler(async (_req: Request, res: Response) => {
  const savedCount = await jarvisAI.flushLearnBatch();
  res.json({
    status: "ok",
    saved_facts: savedCount,
    quota_telemetry: keyManager.getQuotaTelemetry(),
  });
}));

app.post("/api/keys/select", requireAuth, requireOwner, (req: Request, res: Response) => {
  const { id } = parseZodBody(z.object({ id: z.string().trim().min(1).max(60).default("auto") }), req.body);
  const result = keyManager.setSelectedKey(id);
  res.json(result);
});

app.post("/api/keys/probe", requireAuth, requireOwner, async (_req: Request, res: Response) => {
  const result = await keyManager.probeAndSelectBestFreeKey();
  res.json(result);
});

app.get("/api/voice/config", requireAuth, (_req: Request, res: Response) => {
  const cfg = voice.getVoiceConfig();
  res.json({
    ...cfg,
    presets: voice.VOICE_PRESETS,
    diagnostics: voice.getVoiceDiagnosticsSnapshot(),
    build_version: getBuildVersionAndAssets().version,
  });
});

app.post("/api/voice/config", requireAuth, requireOwner, (req: Request, res: Response) => {
  const body = parseZodBody(
    z.object({
      voiceName: z.string().trim().max(60).optional(),
      voice: z.string().trim().max(60).optional(),
    }),
    req.body
  );
  const nextCfg = voice.setVoiceConfig({
    voiceName: body.voiceName || body.voice,
  });
  memory.remember("__jarvis_voice_name", nextCfg.voiceName, "system");
  memory.remember("__jarvis_voice_config", JSON.stringify(nextCfg), "system");
  manager.broadcast({ type: "voice_config", voiceName: nextCfg.voiceName, config: nextCfg }, false);
  res.json({
    ...nextCfg,
    presets: voice.VOICE_PRESETS,
    diagnostics: voice.getVoiceDiagnosticsSnapshot(),
    build_version: getBuildVersionAndAssets().version,
  });
});

app.post("/api/voice/preview", requireAuth, requireOwner, aiRateLimiter, asyncHandler(async (req: Request, res: Response) => {
  const body = parseZodBody(
    z.object({
      voiceName: z.string().trim().min(1).max(60),
      language: z.string().trim().max(20).optional().default("en"),
    }),
    req.body
  );
  const vc = voice.getVoiceConfig();
  const lockedVoice = voice.normalizeVoiceName(body.voiceName);
  const langNorm = body.language.toLowerCase();
  const useUrdu = langNorm === "ur" || langNorm === "roman";
  const sampleText = useUrdu
    ? "Assalamualaikum, Sir. Main Jarvis hoon, aur yeh meri aawaz ka sample hai."
    : "Hello Sir. I am Jarvis, and this is a preview of my Gemini voice.";
  const tts = await voice.generateTtsAudio(sampleText, useUrdu ? "ur" : "en", { lockedVoiceName: lockedVoice });
  res.json({
    text: sampleText,
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
    voice_name: tts?.voiceName || lockedVoice,
    tts_model: tts?.model || vc.model,
    tts_source: tts ? "gemini-tts" : "none",
    active_key: tts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
    tts_latency_ms: tts?.latencyMs ?? 0,
    detected_language: tts?.detectedLanguage || (useUrdu ? "ur" : "en"),
    tts_failed: !tts,
  });
}));

app.get("/api/voice/greeting", requireAuth, asyncHandler(async (req: AuthedRequest, res: Response) => {
  const reqLang = req.query.language ? normalizeLanguagePreference(req.query.language) : jarvisAI.getPreferredLanguage();
  const skipTts = req.query.tts === "0" || req.query.tts === "false";
  const isOwner = req.auth?.trustLevel === "owner";
  const g = getTimeAwareGreeting(reqLang);
  const pendingCount = isOwner ? memory.getTodos("pending").length : 0;
  const greetingText =
    pendingCount > 0
      ? `${g.text} You have ${pendingCount} pending ${pendingCount === 1 ? "task" : "tasks"} today.`
      : g.text;
  const bucketKey = `${g.timeBucket}:${pendingCount}`;
  const vc = voice.getVoiceConfig();
  const resolvedVoice = vc.voiceName;
  if (skipTts) {
    res.json({
      text: greetingText,
      audio_base64: null,
      audio_mime: null,
      voice_name: resolvedVoice,
      tts_model: vc.model,
      detected_language: g.effectiveLang,
      tts_source: "none",
      active_key: keyManager.getPublicStatus().activeLabel || "auto",
      tts_latency_ms: 0,
      cached: false,
      tts_failed: false,
      build_version: getBuildVersionAndAssets().version,
    });
    return;
  }
  const pre = await voice.prewarmGreetingTts(greetingText, g.effectiveLang, bucketKey);
  res.json({
    text: greetingText,
    audio_base64: pre.audio ? pre.audio.toString("base64") : null,
    audio_mime: pre.mimeType,
    voice_name: pre.voiceName,
    tts_model: pre.model,
    detected_language: g.effectiveLang,
    tts_source: pre.source,
    active_key: pre.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
    tts_latency_ms: pre.latencyMs,
    cached: pre.cached,
    tts_fallback: false,
    tts_failed: !pre.audio,
    build_version: getBuildVersionAndAssets().version,
  });
}));

app.get("/api/life", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json(virtualLife.getSnapshot());
});

app.post("/api/life/action", requireAuth, requireOwner, async (req: Request, res: Response) => {
  const { action, topic } = parseZodBody(
    z.object({
      action: z.string().trim().max(40).default("refresh"),
      topic: z.string().trim().max(120).optional(),
    }),
    req.body
  );
  const result = await virtualLife.performAction(action, topic);
  res.json(result);
});

app.get("/api/skills", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ skills: memory.getSkills() });
});

app.post("/api/skills", requireAuth, requireOwner, (req: Request, res: Response) => {
  const body = parseZodBody(
    z.object({
      name: z.string().trim().min(1).max(120),
      trigger_phrase: z.string().trim().max(160).optional(),
      triggerPhrase: z.string().trim().max(160).optional(),
      instructions: z.string().trim().min(1).max(3000),
    }),
    req.body
  );
  const triggerPhrase = String(body.trigger_phrase || body.triggerPhrase || "").trim();
  if (!triggerPhrase) {
    throw new ValidationError("Skill trigger phrase is required.");
  }
  const skill = memory.learnSkill(body.name, triggerPhrase, body.instructions);
  memory.logEpisode(`Configured live skill '${skill.name}' (${skill.trigger_phrase}).`, 1);
  res.json({ status: "saved", skill, skills: memory.getSkills() });
});

app.delete("/api/skills/:name", requireAuth, requireOwner, (req: Request, res: Response) => {
  const deleted = memory.deleteSkill(String(req.params.name || ""));
  res.json({ deleted, skills: memory.getSkills() });
});

app.post("/api/skills/auto-learn", requireAuth, requireOwner, aiRateLimiter, asyncHandler(async (_req: Request, res: Response) => {
  const result = await virtualLife.autoLearnNewSkill();
  res.json({ ...result, skills: memory.getSkills() });
}));

// Enterprise Workspace Documents & Encrypted Vault
app.get("/api/files", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ files: memory.listWorkspaceFiles(), pc_env: getPcEnvironmentInfo() });
});

app.post("/api/files/excel", requireAuth, requireOwner, async (req: Request, res: Response) => {
  try {
    const body = parseZodBody(
      z.object({
        preset: z.string().trim().max(40).optional(),
        filename: z.string().trim().max(120).optional(),
        sheet_name: z.string().trim().max(60).optional(),
        title: z.string().trim().max(160).optional(),
        headers: z.array(z.string().max(120)).max(50).optional(),
        rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(50)).max(2000).optional(),
        folder: z.string().trim().max(80).optional(),
      }),
      req.body
    );
    const preset = String(body.preset || "").trim().toLowerCase();
    let filename = String(body.filename || "").trim();
    let sheet_name = body.sheet_name;
    let title = body.title;
    let headers: any = body.headers;
    let rows: any = body.rows;

    if (preset === "tasks") {
      const zNow = getZonedParts(getActiveTimezone());
      const loc = contextManager.getResolvedLocation();
      const cityLabel = isKnownLocationCity(loc.city) ? ` (${loc.city})` : "";
      filename = filename || "Jarvis_Schedule_Report";
      sheet_name = sheet_name || "Schedule";
      title = title || `J.A.R.V.I.S Schedule & Tasks Report${cityLabel}`;
      headers = ["Status", "Task", `Due / Completed (${zNow.tzAbbrev})`, "Recurrence"];
      const pend = memory.getTodos("pending").map((t) => [
        "Pending",
        t.task,
        tools.formatDueReadable(t.due_time),
        t.recurrence,
      ]);
      const done = memory.getCompletedHistory(20).map((c) => [
        "Completed",
        c.task,
        tools.formatDueReadable(c.completed_at),
        c.recurrence,
      ]);
      rows = [...pend, ...done];
      if (!rows.length) rows = [["Info", "No scheduled tasks logged yet", zNow.tzAbbrev, "once"]];
    } else if (preset === "contacts") {
      filename = filename || "Jarvis_Contacts_Directory";
      sheet_name = sheet_name || "Contacts";
      title = title || "J.A.R.V.I.S Contacts & Social Directory";
      headers = ["Name", "Phone", "Email", "Instagram", "LinkedIn"];
      rows = memory.listContacts().map((c) => [c.display_name, c.phone, c.email, c.instagram, c.linkedin]);
      if (!rows.length) rows = [["Example Contact", "+923001234567", "contact@example.com", "", ""]];
    }

    const result = await createExcelWorkbook({
      filename: filename || "Jarvis_Workbook",
      sheet_name,
      title,
      headers,
      rows,
      folder: body.folder || "documents",
    });
    res.json({ ...result, files: memory.listWorkspaceFiles() });
  } catch (err) {
    if (err instanceof ValidationError) {
      res.status(400).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: `Failed to create Excel file: ${String(err)}` });
  }
});

app.post("/api/files/:id/download-token", requireAuth, requireOwner, (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id || "").trim();
  const file = memory.getWorkspaceFile(id);
  if (!file) {
    res.status(404).json({ detail: "File not found" });
    return;
  }
  const dt = issueVaultDownloadToken(id, req.auth!.sessionId, 60);
  res.json({
    token: dt,
    expires_in: 60,
    url: `/api/files/${encodeURIComponent(id)}/download?dt=${encodeURIComponent(dt)}`,
  });
});

app.get("/api/files/:id/download", (req: AuthedRequest, res: Response) => {
  if (isOwnerSetupRequired()) {
    res.status(401).json({ detail: "Authentication required" });
    return;
  }
  if (isPanicLocked()) {
    res.status(423).json({ detail: "Panic lock active." });
    return;
  }
  const id = String(req.params.id || "").trim();
  const dt = String(req.query.dt || "").trim();
  const claims = verifyAccessToken(extractBearerToken(req));
  const allowedByBearer = Boolean(claims && claims.trustLevel === "owner");
  const allowedByToken = Boolean(dt && verifyVaultDownloadToken(dt, id));
  if (!allowedByBearer && !allowedByToken) {
    res.status(401).json({ detail: "Valid owner token or expiring download link required." });
    return;
  }

  const file = memory.getWorkspaceFile(id);
  if (!file) {
    res.status(404).json({ detail: "File not found" });
    return;
  }
  const safeName = file.filename.replace(/[^\w.\- ]+/g, "_");
  res.setHeader("Content-Type", file.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
  res.setHeader("Content-Length", String(file.buffer.length));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.send(file.buffer);
});

app.delete("/api/files/:id", requireAuth, requireOwner, (req: Request, res: Response) => {
  const deleted = memory.deleteWorkspaceFile(String(req.params.id || ""));
  res.json({ deleted, files: memory.listWorkspaceFiles() });
});

const visionAnalyzeSchema = z.object({
  image_base64: z.string().max(8_500_000).optional().default(""),
  source: z.enum(["browser", "pc_screenshot"]).optional().default("browser"),
  mode: z.string().max(40).optional().default("auto"),
  prompt: z.string().trim().max(2000).optional().default("What do you see in this image?"),
  language: z.string().max(20).optional(),
  tts: z.boolean().optional().default(true),
});

app.post("/api/vision/analyze", requireAuth, aiRateLimiter, asyncHandler(async (req: AuthedRequest, res: Response) => {
  const body = parseZodBody(visionAnalyzeSchema, req.body);
  const imageBase64 = body.image_base64;
  const source = body.source;
  const mode = body.mode.toLowerCase() as VisionMode;
  const prompt = body.prompt || "What do you see in this image?";
  const language = body.language ? normalizeLanguagePreference(body.language) : null;
  const effectiveLang = language === "auto" ? null : language;
  const wantTts = body.tts !== false;

  if (!imageBase64 && source === "pc_screenshot") {
    if (req.auth?.trustLevel !== "owner") {
      res.status(403).json({ detail: "Owner authorization required for PC screenshot capture." });
      return;
    }
    const pcRes = await visionEngine.captureAndAnalyzePcScreen(prompt, mode, effectiveLang);
    if (pcRes.status === "blocked" || pcRes.blocked_financial) {
      res.status(403).json({
        detail: pcRes.message,
        blocked_financial: true,
        detected_mode: pcRes.detected_mode,
      });
      return;
    }
    if (pcRes.status === "agent_offline") {
      throw new ValidationError(pcRes.message);
    }
    if (pcRes.status !== "success") {
      throw new ValidationError(pcRes.message);
    }
    if (!pcRes.blocked_financial) {
      memory.saveChatMessage("user", `[PC Screenshot] ${prompt}`);
      memory.saveChatMessage("assistant", pcRes.message);
    }
    const vc = voice.getVoiceConfig();
    const lockedVoice = vc.voiceName;
    const tts = wantTts ? await voice.generateTtsAudio(pcRes.message, effectiveLang, { lockedVoiceName: lockedVoice }) : null;
    res.json({
      reply: pcRes.message,
      extracted_text: pcRes.extracted_text || null,
      detected_mode: pcRes.detected_mode,
      blocked_financial: Boolean(pcRes.blocked_financial),
      sentiment: "neutral",
      screenshot_base64: pcRes.screenshot_base64 || null,
      mime_type: pcRes.mime_type || "image/png",
      audio_base64: tts ? tts.audio.toString("base64") : null,
      audio_mime: tts?.mimeType || null,
      voice_name: tts?.voiceName || lockedVoice,
      tts_model: tts?.model || vc.model,
      tts_source: wantTts ? (tts ? "gemini-tts" : "none") : "none",
      active_key: tts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
      tts_latency_ms: tts?.latencyMs ?? 0,
      detected_language: tts?.detectedLanguage || voice.detectLanguage(pcRes.message),
      tts_failed: wantTts && !tts,
    });
    return;
  }

  if (!imageBase64) {
    throw new ValidationError("Image data is required (or set source='pc_screenshot' when your PC Agent is online).");
  }

  let result;
  try {
    result = await visionEngine.analyzeImage({
      imageBase64,
      prompt,
      mode,
      language: effectiveLang,
    });
  } catch (err) {
    throw new ValidationError(err instanceof Error ? err.message : "Invalid image payload");
  }

  if (!result.ok) {
    res.status(result.blockedFinancial ? 403 : 502).json({
      detail: result.reply,
      blocked_financial: Boolean(result.blockedFinancial),
      detected_mode: result.detectedMode,
      active_key: result.activeKey,
    });
    return;
  }

  if (req.auth?.trustLevel === "owner" && !result.blockedFinancial) {
    memory.saveChatMessage("user", `[Vision:${result.detectedMode}] ${prompt}`);
    memory.saveChatMessage("assistant", result.reply);
    memory.logEpisode(`Vision (${result.detectedMode}): ${result.reply.slice(0, 120)}`, 1);
  }

  const vc = voice.getVoiceConfig();
  const lockedVoice = vc.voiceName;
  const tts = wantTts ? await voice.generateTtsAudio(result.reply, effectiveLang, { lockedVoiceName: lockedVoice }) : null;
  res.json({
    reply: result.reply,
    extracted_text: result.extractedText || null,
    detected_mode: result.detectedMode,
    blocked_financial: Boolean(result.blockedFinancial),
    sentiment: result.sentiment,
    active_key: tts?.activeKeyLabel || result.activeKey || keyManager.getPublicStatus().activeLabel || "auto",
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
    voice_name: tts?.voiceName || lockedVoice,
    tts_model: tts?.model || vc.model,
    tts_source: wantTts ? (tts ? "gemini-tts" : "none") : "none",
    tts_latency_ms: tts?.latencyMs ?? 0,
    detected_language: tts?.detectedLanguage || voice.detectLanguage(result.reply),
    tts_failed: wantTts && !tts,
  });
}));

app.post("/api/chat/clear", requireAuth, requireOwner, (_req: Request, res: Response) => {
  memory.clearChatMessages();
  jarvisAI.reset();
  res.json({ status: "cleared" });
});

app.post("/api/voice/note", requireAuth, aiRateLimiter, uploadAudio.single("file"), asyncHandler(async (req: Request, res: Response) => {
  if (!req.file || !req.file.buffer?.length) {
    throw new ValidationError("Empty voice note");
  }
  const sttStarted = performance.now();
  const langParam = String(req.query.language || "");
  const langHint = langParam === "en" || langParam === "ur" || langParam === "roman" ? (langParam === "roman" ? "ur" : langParam) : null;
  const text = await voice.transcribeAudio(req.file.buffer, req.file.mimetype || "audio/webm", langHint);
  const sttMs = Math.round((performance.now() - sttStarted) * 10) / 10;
  if (!text) {
    res.status(422).json({ detail: "Voice note could not be transcribed", stt_ms: sttMs });
    return;
  }
  res.json({ text, stt_ms: sttMs });
}));

const feedbackSchema = z.object({
  rating: z.enum(["up", "down"]),
  prompt: z.string().max(1200).optional().default(""),
  reply: z.string().max(1600).optional().default(""),
  note: z.string().max(500).optional().default(""),
});

app.post("/api/feedback", requireAuth, requireOwner, (req: Request, res: Response) => {
  const body = parseZodBody(feedbackSchema, req.body);
  const stamp = new Date().toISOString().slice(0, 19);
  const summaryPrompt = body.prompt.trim().slice(0, 180);
  const summaryReply = body.reply.trim().slice(0, 220);
  const noteTxt = body.note.trim().slice(0, 240);
  const key = `feedback_${body.rating}_${Date.now().toString(36)}`;
  const value =
    body.rating === "down"
      ? `User disliked/corrected reply${summaryPrompt ? ` to "${summaryPrompt}"` : ""}${summaryReply ? ` (replied: "${summaryReply}")` : ""}${noteTxt ? ` — Note: ${noteTxt}` : ""}`
      : `User liked reply style${summaryPrompt ? ` for "${summaryPrompt}"` : ""}${summaryReply ? ` ("${summaryReply}")` : ""}`;
  try {
    memory.remember(key, value, "preference");
    memory.logEpisode(
      `[Feedback ${body.rating.toUpperCase()} ${stamp}] ${value}`,
      body.rating === "down" ? 3 : 2
    );
  } catch {
    // Non-fatal if sensitive filter rejects content
  }
  res.json({ ok: true, rating: body.rating, importance: body.rating === "down" ? 3 : 2 });
});

const todoCreateSchema = z.object({
  task: z.string().trim().min(1, "Task cannot be empty").max(500),
  due_time: z.string().max(120).nullable().optional(),
  recurrence: z.enum(["once", "daily", "weekdays", "weekly", "monthly"]).optional().default("once"),
  remind_before_mins: z.coerce.number().int().min(0).max(1440).optional(),
  priority: z.enum(["normal", "high"]).optional().default("normal"),
});

const todoUpdateSchema = z.object({
  task: z.string().trim().min(1).max(500).optional(),
  due_time: z.string().max(120).nullable().optional(),
  recurrence: z.enum(["once", "daily", "weekdays", "weekly", "monthly"]).optional(),
  remind_before_mins: z.coerce.number().int().min(0).max(1440).optional(),
  priority: z.enum(["normal", "high"]).optional(),
});

const todoSnoozeSchema = z.object({
  minutes: z.coerce.number().int().min(1).max(1440).optional().default(15),
});

app.post("/api/todos", requireAuth, requireOwner, (req: Request, res: Response) => {
  const body = parseZodBody(todoCreateSchema, req.body);
  const result = tools.addTodo(
    body.task,
    body.due_time ?? null,
    body.recurrence,
    body.remind_before_mins,
    body.priority
  );
  res.json(result);
});

app.patch("/api/todos/:todo_id", requireAuth, requireOwner, (req: Request, res: Response) => {
  const todoId = Number(req.params.todo_id);
  const body = parseZodBody(todoUpdateSchema, req.body);
  const resUpdate = tools.updateTodoItem({
    todo_id: todoId,
    new_task: body.task,
    due_time: body.due_time,
    recurrence: body.recurrence,
    remind_before_mins: body.remind_before_mins,
    priority: body.priority,
  });
  if (resUpdate.status === "not_found") {
    res.status(404).json(resUpdate);
    return;
  }
  res.json(resUpdate);
});

app.post("/api/todos/:todo_id/snooze", requireAuth, requireOwner, (req: Request, res: Response) => {
  const todoId = Number(req.params.todo_id);
  const body = parseZodBody(todoSnoozeSchema, req.body || {});
  const result = tools.snoozeTodo({ todo_id: todoId, minutes: body.minutes });
  if (result.status === "not_found") {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});

app.post("/api/todos/:todo_id/complete", requireAuth, requireOwner, (req: Request, res: Response) => {
  const todoId = Number(req.params.todo_id);
  res.json(tools.completeTodo({ todo_id: todoId }));
});

app.delete("/api/todos/:todo_id", requireAuth, requireOwner, (req: Request, res: Response) => {
  const todoId = Number(req.params.todo_id);
  acknowledgeReminderFeed(undefined, todoId);
  res.json({ deleted: memory.deleteTodo(todoId) });
});

// ------------------ Reliable Reminders & Self-Hosted Web Push (VAPID) ------------------
const pushSubscribeSchema = z.object({
  subscription: z.object({
    endpoint: z.string().url().max(2048),
    keys: z.object({
      p256dh: z.string().min(10).max(512),
      auth: z.string().min(6).max(256),
    }),
  }),
  deviceLabel: z.string().max(80).optional(),
});

const pushUnsubscribeSchema = z.object({
  endpoint: z.string().min(4).max(2048),
});

const pushPrefsSchema = z.object({
  pushEnabled: z.boolean().optional(),
  voiceAlarmsEnabled: z.boolean().optional(),
  emailBackupEnabled: z.boolean().optional(),
  defaultRemindBeforeMins: z.coerce.number().int().min(0).max(1440).optional(),
  quietHoursEnabled: z.boolean().optional(),
  quietStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  quietEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
});

const reminderAckSchema = z.object({
  ids: z.array(z.coerce.number().int()).max(100).optional(),
  todoId: z.coerce.number().int().optional(),
});

const swNotifActionSchema = z.object({
  action: z.enum(["done", "snooze_10", "snooze_60"]),
  token: z.string().min(10).max(256),
});

app.get("/api/push/vapid-public-key", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ publicKey: getVapidPublicKey() });
});

app.get("/api/push/status", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({
    ...getPushPublicStatus(),
    feed: getReminderFeed(false),
  });
});

app.post(
  "/api/push/subscribe",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (req: Request, res: Response) => {
    const body = parseZodBody(pushSubscribeSchema, req.body);
    const saved = await savePushSubscription({
      endpoint: body.subscription.endpoint,
      keys: body.subscription.keys,
      deviceLabel: body.deviceLabel || "Browser HUD",
      userAgent: String(req.headers["user-agent"] || ""),
    });
    res.json({ status: "subscribed", ...saved, push_status: getPushPublicStatus() });
  })
);

app.post(
  "/api/push/unsubscribe",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  (req: Request, res: Response) => {
    const body = parseZodBody(pushUnsubscribeSchema, req.body);
    const removed = removePushSubscription(body.endpoint);
    res.json({ status: "unsubscribed", removed, push_status: getPushPublicStatus() });
  }
);

app.post(
  "/api/push/preferences",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  (req: Request, res: Response) => {
    const body = parseZodBody(pushPrefsSchema, req.body);
    const preferences = updateNotificationPreferences(body);
    res.json({ status: "updated", preferences, push_status: getPushPublicStatus() });
  }
);

app.post(
  "/api/push/test",
  requireAuth,
  requireOwner,
  requireCsrfHeaderOrSameOrigin,
  asyncHandler(async (_req: Request, res: Response) => {
    const pushRes = await sendWebPushToAll({
      title: "J.A.R.V.I.S Push Verified",
      body: "Reliable background reminders are active on this device, Sir.",
      bucket: "test",
      tag: `jarvis-test-${Date.now()}`,
      urgent: true,
    });
    manager.broadcast(
      {
        type: "reminder",
        todo_id: null,
        bucket: "test",
        title: "Test Reminder Alert",
        text: "Sir, push notification and reminder audio pipeline test succeeded.",
        sentiment: "joy",
        can_snooze: false,
      },
      true
    );
    res.json({ status: "sent", push: pushRes, push_status: getPushPublicStatus() });
  })
);

app.get("/api/reminders/feed", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ feed: getReminderFeed(false) });
});

app.post("/api/reminders/ack", requireAuth, requireOwner, (req: Request, res: Response) => {
  const body = parseZodBody(reminderAckSchema, req.body || {});
  const acknowledged = acknowledgeReminderFeed(body.ids, body.todoId);
  res.json({ acknowledged, feed: getReminderFeed(false) });
});

app.post("/api/reminders/:todo_id/notif-action", (req: Request, res: Response) => {
  if (isPanicLocked()) {
    res.status(423).json({ detail: "Panic lock active." });
    return;
  }
  const todoId = Number(req.params.todo_id);
  const body = parseZodBody(swNotifActionSchema, req.body);
  if (!Number.isFinite(todoId) || !verifyNotificationActionToken(body.token, todoId, body.action)) {
    res.status(401).json({ detail: "Invalid or expired notification action token." });
    return;
  }
  let result: Record<string, any>;
  if (body.action === "done") {
    result = tools.completeTodo({ todo_id: todoId });
  } else {
    const mins = body.action === "snooze_60" ? 60 : 10;
    result = tools.snoozeTodo({ todo_id: todoId, minutes: mins });
  }
  manager.broadcast({ type: "reminder_sync", todo_id: todoId, action: body.action }, true);
  res.json(result);
});

const contactSchema = z.object({
  name: z.string().trim().min(1, "Contact name required").max(120),
  phone: z.string().max(60).optional().default(""),
  email: z.string().max(160).optional().default(""),
  instagram: z.string().max(120).optional().default(""),
  facebook: z.string().max(120).optional().default(""),
  tiktok: z.string().max(120).optional().default(""),
  twitter: z.string().max(120).optional().default(""),
  linkedin: z.string().max(160).optional().default(""),
  notes: z.string().max(500).optional().default(""),
});

app.post("/api/contacts", requireAuth, requireOwner, (req: Request, res: Response) => {
  const body = parseZodBody(contactSchema, req.body);
  res.json(tools.saveContact(body));
});

app.put("/api/contacts/:contact_key", requireAuth, requireOwner, (req: Request, res: Response) => {
  const updated = memory.updateContactByKey(String(req.params.contact_key), req.body || {});
  if (!updated) {
    res.status(404).json({ detail: "Contact not found" });
    return;
  }
  res.json({ status: "updated", contact: updated });
});

app.delete("/api/contacts/:contact_key", requireAuth, requireOwner, (req: Request, res: Response) => {
  res.json({ deleted: memory.deleteContact(String(req.params.contact_key)) });
});

app.post("/api/contacts/import", requireAuth, requireOwner, uploadVcf.single("file"), (req: Request, res: Response) => {
  if (!req.file || !req.file.buffer?.length) {
    res.status(400).json({ detail: "Empty VCF file" });
    return;
  }
  const text = req.file.buffer.toString("utf-8");
  const count = tools.importVcfContacts(text);
  res.json({ imported: count, message: `Imported ${count} contacts successfully.` });
});

app.post("/api/issues/:issue_id/resolve", requireAuth, requireOwner, (req: Request, res: Response) => {
  res.json({ resolved: memory.resolveIssue(Number(req.params.issue_id)) });
});

app.post("/api/issues/clear", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ cleared: memory.clearIssues() });
});

app.get(["/favicon.ico", "/favicon.jpg"], (_req: Request, res: Response) => {
  const faviconPath = path.join(BASE_DIR, "favicon.jpg");
  if (fs.existsSync(faviconPath)) {
    res.type("image/jpeg").sendFile(faviconPath);
    return;
  }
  res.status(404).json({ detail: "Favicon not found" });
});

// Minimized unauthenticated health check (no internal hardware/agent/key/client disclosure)
app.get("/api/health", (_req: Request, res: Response) => {
  res.json({
    status: "healthy",
    build_version: getBuildVersionAndAssets().version,
    auth_required: true,
    setup_required: isOwnerSetupRequired(),
    panic_locked: isPanicLocked(),
  });
});

const ALLOWED_DESKTOP_ACTIONS = new Set<DesktopCommandType>([
  "get_system_info", "open_app", "close_app", "list_dir", "search_files",
  "create_file", "move_file", "write_documents", "run_shell",
  "set_volume", "set_brightness", "screenshot", "clipboard_get",
  "clipboard_set", "gui_automate",
]);

app.get("/api/desktop/status", requireAuth, requireOwner, (_req: Request, res: Response) => {
  const pending = memory.getLatestPendingAction();
  res.json({
    connected: desktopAgentHub.isConnected(),
    agent: desktopAgentHub.getAgentInfo(),
    audit: desktopAgentHub.getAuditLog(40),
    pending_desktop_action: pending?.action_type === "desktop_command" ? pending : null,
    using_env_token: desktopAgentHub.isUsingEnvToken(),
  });
});

app.post("/api/desktop/reveal-token", requireAuth, requireOwner, (req: Request, res: Response) => {
  recordSecurityAudit("agent_token_revealed", "warn", "owner", "owner", extractClientIp(req), "Owner revealed desktop agent pairing token");
  res.json({
    connect_token: desktopAgentHub.getExpectedAgentToken(),
    using_env_token: desktopAgentHub.isUsingEnvToken(),
  });
});

app.get("/api/desktop/audit", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ audit: desktopAgentHub.getAuditLog(60) });
});

app.post("/api/desktop/command", requireAuth, requireOwner, asyncHandler(async (req: Request, res: Response) => {
  const body = parseZodBody(
    z.object({
      action: z.string().trim().min(1).max(60),
      payload: z.record(z.string(), z.any()).optional().default({}),
      confirmed: z.boolean().optional().default(false),
    }),
    req.body
  );
  const action = body.action as DesktopCommandType;
  if (!ALLOWED_DESKTOP_ACTIONS.has(action)) {
    throw new ValidationError(`Unsupported desktop action: ${action}`);
  }
  const result = await desktopAgentHub.executeAction(action, body.payload, { confirmed: body.confirmed, source: "user" });
  res.json(result);
}));

app.post("/api/desktop/confirm", requireAuth, requireOwner, asyncHandler(async (req: Request, res: Response) => {
  const { action_id, confirm } = parseZodBody(
    z.object({
      action_id: z.coerce.number().int(),
      confirm: z.boolean().default(false),
    }),
    req.body
  );
  const wsTok = extractWorkspaceToken(req);
  const result = await tools.executePendingAction(action_id, confirm, false, wsTok);
  res.json(result);
}));

function extractWorkspaceToken(req: Request): string | null {
  const hdr = String(req.headers["x-workspace-token"] || "").trim();
  if (hdr) return hdr;
  return getActiveWorkspaceToken();
}

app.get("/api/workspace/config", requireAuth, (_req: Request, res: Response) => {
  const cfg = getPublicFirebaseWorkspaceConfig();
  if (!cfg) {
    res.status(404).json({ detail: "Workspace OAuth configuration not found." });
    return;
  }
  res.json(cfg);
});

app.get("/api/workspace/calendar", requireAuth, requireOwner, asyncHandler(async (req: Request, res: Response) => {
  const tok = extractWorkspaceToken(req);
  const days = Math.min(90, Math.max(1, Number(req.query.days || 7)));
  const q = req.query.q ? String(req.query.q).slice(0, 200) : undefined;
  const out = await workspaceService.listCalendarEvents(tok, { daysAhead: days, query: q, maxResults: 15 });
  res.json(out);
}));

app.post("/api/workspace/calendar", requireAuth, requireOwner, asyncHandler(async (req: Request, res: Response) => {
  const tok = extractWorkspaceToken(req);
  const body = parseZodBody(
    z.object({
      confirmed: z.boolean().optional().default(false),
      summary: z.string().trim().min(1).max(300),
      start_iso: z.string().trim().min(4).max(80),
      end_iso: z.string().trim().max(80).optional(),
      description: z.string().max(2000).optional(),
      location: z.string().max(300).optional(),
    }),
    req.body
  );
  if (!body.confirmed) {
    res.status(409).json({
      status: "confirmation_required",
      detail: `Confirm creation of '${body.summary}' before writing to Google Calendar.`,
    });
    return;
  }
  const endComputed = body.end_iso || new Date(new Date(body.start_iso).getTime() + 60 * 60_000).toISOString();
  const out = await workspaceService.executeCreateCalendarEvent(
    tok,
    {
      summary: body.summary,
      start_iso: body.start_iso,
      end_iso: endComputed,
      description: body.description,
      location: body.location,
    },
    true
  );
  res.json(out);
}));

app.delete("/api/workspace/calendar/:eventId", requireAuth, requireOwner, asyncHandler(async (req: Request, res: Response) => {
  const tok = extractWorkspaceToken(req);
  const confirmed = String(req.query.confirmed || req.body?.confirmed || "") === "true" || req.body?.confirmed === true;
  if (!confirmed) {
    res.status(409).json({
      status: "confirmation_required",
      detail: "Explicit confirmation is required before deleting a Google Calendar event.",
    });
    return;
  }
  const out = await workspaceService.executeDeleteCalendarEvent(tok, String(req.params.eventId || ""), true);
  res.json(out);
}));

app.get("/api/workspace/gmail", requireAuth, requireOwner, asyncHandler(async (req: Request, res: Response) => {
  const tok = extractWorkspaceToken(req);
  const q = req.query.q ? String(req.query.q).slice(0, 200) : undefined;
  const maxResults = Math.min(20, Math.max(1, Number(req.query.max || 6)));
  const out = await workspaceService.listAndSummarizeGmail(tok, { query: q, maxResults, summarize: true });
  res.json(out);
}));

app.get("/api/workspace/drive", requireAuth, requireOwner, asyncHandler(async (req: Request, res: Response) => {
  const tok = extractWorkspaceToken(req);
  const q = req.query.q ? String(req.query.q).slice(0, 200) : undefined;
  const fileId = req.query.fileId ? String(req.query.fileId).slice(0, 120) : undefined;
  const out = await workspaceService.searchDriveFiles(tok, { query: q, fileIdToRead: fileId, maxResults: 12 });
  res.json(out);
}));

app.get("/api/monitors", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ monitors: memory.listMonitors() });
});

app.post("/api/monitors", requireAuth, requireOwner, asyncHandler(async (req: Request, res: Response) => {
  const body = parseZodBody(
    z.object({
      target: z.string().trim().min(1, "Monitor target is required").max(500),
      label: z.string().trim().max(120).optional(),
      kind: z.enum(["url", "news", "weather", "schedule"]).optional().default("news"),
      condition: z.string().max(300).optional().default(""),
      interval_mins: z.coerce.number().int().min(5).max(1440).optional().default(30),
    }),
    req.body
  );
  if (body.kind === "url") {
    try {
      await assertSafeExternalUrlResolved(body.target);
    } catch (err) {
      throw new ValidationError(err instanceof Error ? err.message : "Disallowed monitor URL target.");
    }
  }
  const created = memory.addMonitor({
    label: body.label || body.target,
    kind: body.kind,
    target: body.target,
    condition: body.condition,
    interval_mins: body.interval_mins,
  });
  const checked = await proactiveEngine.checkMonitorRule(created.id);
  res.json({ ...checked, monitors: memory.listMonitors() });
}));

app.post("/api/monitors/:id/check", requireAuth, requireOwner, asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const result = await proactiveEngine.checkMonitorRule(id);
  res.json({ ...result, monitors: memory.listMonitors() });
}));

app.delete("/api/monitors/:id", requireAuth, requireOwner, (req: Request, res: Response) => {
  const deleted = memory.deleteMonitor(Number(req.params.id));
  res.json({ deleted, monitors: memory.listMonitors() });
});

app.get("/api/proactive/insights", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({
    patterns: memory.analyzeUserPatterns(),
    monitors: memory.listMonitors(),
    agent_plans: memory.listAgentPlanRuns(8),
  });
});

app.post("/api/proactive/briefing", requireAuth, requireOwner, aiRateLimiter, asyncHandler(async (req: Request, res: Response) => {
  const body = parseZodBody(
    z.object({
      city: z.string().max(120).optional(),
      news_topic: z.string().max(160).optional(),
      tts: z.boolean().optional().default(true),
      language: z.string().max(20).optional(),
    }),
    req.body
  );
  const wsTok = extractWorkspaceToken(req);
  const brief = await proactiveEngine.generateProactiveBriefing({
    city: body.city,
    newsTopic: body.news_topic,
    workspaceToken: wsTok,
  });
  const vc = voice.getVoiceConfig();
  const briefVoice = vc.voiceName;
  const tts =
    body.tts !== false
      ? await voice.generateTtsAudio(brief.message, body.language || "en", { lockedVoiceName: briefVoice })
      : null;
  res.json({
    ...brief,
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
    voice_name: tts?.voiceName || briefVoice,
    tts_model: tts?.model || vc.model,
    tts_source: body.tts !== false ? (tts ? "gemini-tts" : "none") : "none",
    active_key: tts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
    tts_latency_ms: tts?.latencyMs ?? 0,
    detected_language: tts?.detectedLanguage || voice.detectLanguage(brief.message),
    tts_failed: body.tts !== false && !tts,
  });
}));

app.get("/api/agent/plans", requireAuth, requireOwner, (_req: Request, res: Response) => {
  res.json({ plans: memory.listAgentPlanRuns(12) });
});

app.post("/api/agent/plan", requireAuth, requireOwner, aiRateLimiter, asyncHandler(async (req: Request, res: Response) => {
  const body = parseZodBody(
    z.object({
      goal: z.string().trim().min(1, "A goal description is required").max(1500),
      tts: z.boolean().optional().default(true),
    }),
    req.body
  );
  const ua = String(req.headers["user-agent"] || "");
  const isMobile = /android|iphone|ipad|ipod|mobile/i.test(ua);
  const wsTok = extractWorkspaceToken(req);
  const result = await runAgentPlan(body.goal, {
    isMobile,
    workspaceToken: wsTok,
    trustLevel: "owner",
    sessionId: (req as AuthedRequest).auth?.sessionId,
  });
  const vc = voice.getVoiceConfig();
  const planVoice = vc.voiceName;
  const tts =
    body.tts !== false && result.message
      ? await voice.generateTtsAudio(result.message, "en", { lockedVoiceName: planVoice })
      : null;
  res.json({
    ...result,
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
    voice_name: tts?.voiceName || planVoice,
    tts_model: tts?.model || vc.model,
    tts_source: body.tts !== false ? (tts ? "gemini-tts" : "none") : "none",
    active_key: tts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
    tts_latency_ms: tts?.latencyMs ?? 0,
    detected_language: tts?.detectedLanguage || voice.detectLanguage(result.message || ""),
    tts_failed: body.tts !== false && Boolean(result.message) && !tts,
  });
}));

const chatSchema = z.object({
  message: z.string().trim().min(1, "Empty message").max(6000),
  language: z.string().max(20).optional(),
  tts: z.boolean().optional(),
  output_mode: z.string().max(30).optional(),
});

app.post("/api/chat", requireAuth, aiRateLimiter, asyncHandler(async (req: AuthedRequest, res: Response) => {
  const body = parseZodBody(chatSchema, req.body);
  const ua = String(req.headers["user-agent"] || "");
  const isMobile = /android|iphone|ipad|ipod|mobile/i.test(ua);
  const trustLevel: TrustLevel = req.auth?.trustLevel || "guest";
  const wsTok = trustLevel === "owner" ? extractWorkspaceToken(req) : null;
  manager.setState("thinking");
  const reqLang = body.language ? normalizeLanguagePreference(body.language) : undefined;
  const reqOutputMode = body.tts === false ? "text" : normalizeOutputMode(body.output_mode);
  const { reply, sentiment, language: replyLang, system_notice } = await jarvisAI.process(
    body.message,
    { isMobile, workspaceToken: wsTok, trustLevel, sessionId: req.auth?.sessionId },
    reqLang
  );
  if (!reply && system_notice) {
    manager.setState("idle");
    const statusCode = system_notice.kind === "rate_limit" ? 429 : 503;
    res.status(statusCode).json({ reply: "", sentiment: "neutral", language: replyLang, system_notice, error: system_notice.text });
    return;
  }
  const safeReply = reply || "Done, Sir.";
  const vc = voice.getVoiceConfig();
  const lockedVoice = vc.voiceName;
  const tts =
    reqOutputMode !== "text"
      ? await voice.generateTtsAudio(safeReply, replyLang, { lockedVoiceName: lockedVoice })
      : null;
  if (tts) manager.setState("speaking", sentiment, safeReply);
  const audioBase64 = tts ? tts.audio.toString("base64") : null;
  manager.setState("idle");
  res.json({
    reply: safeReply,
    sentiment,
    language: replyLang,
    output_mode: reqOutputMode,
    system_notice: system_notice || null,
    audio_base64: audioBase64,
    audio_mime: tts?.mimeType || null,
    voice_name: tts?.voiceName || lockedVoice,
    tts_model: tts?.model || vc.model,
    tts_source: reqOutputMode === "text" ? "none" : tts ? "gemini-tts" : "none",
    active_key: tts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
    tts_latency_ms: tts?.latencyMs ?? 0,
    detected_language: tts?.detectedLanguage || voice.detectLanguage(safeReply),
    tts_fallback: false,
    tts_failed: reqOutputMode !== "text" && !tts,
  });
}));

app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof multer.MulterError) {
    next(new ValidationError(`Upload error: ${err.message}`));
    return;
  }
  next(err);
});

app.use("/api", globalErrorHandler);

// ------------------------------------------------------------------ WebSocket + Live Voice + Desktop Agent + Reminder Loop
const httpServer = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
const wssLive = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
const wssAgent = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

httpServer.on("upgrade", (req, socket, head) => {
  const pathname = new URL(req.url || "/", "http://localhost").pathname;
  const origin = req.headers.origin;

  if (pathname === "/ws" || pathname === "/ws/live") {
    if (origin && !isOriginAllowed(origin, req)) {
      recordSecurityAudit("ws_origin_rejected", "warn", "anonymous", "guest", extractClientIp(req), `Rejected WebSocket origin: ${origin}`);
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (pathname === "/ws") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    } else {
      wssLive.handleUpgrade(req, socket, head, (ws) => {
        wssLive.emit("connection", ws, req);
      });
    }
  } else if (pathname === "/ws/agent") {
    if (origin && !isOriginAllowed(origin, req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wssAgent.handleUpgrade(req, socket, head, (ws) => {
      wssAgent.emit("connection", ws, req);
    });
  } else {
    socket.destroy();
  }
});

const wsPayloadSchema = z
  .object({
    type: z.string().max(48).default("user_message"),
    token: z.string().max(4096).optional().nullable(),
    text: z.string().max(8000).optional(),
    request_id: z.string().max(80).optional(),
    language: z.string().max(20).optional().nullable(),
    image_base64: z.string().max(6_500_000).optional().nullable(),
    is_mobile: z.boolean().optional(),
    output_mode: z.string().max(30).optional(),
    enabled: z.boolean().optional(),
    mode: z.string().max(30).optional(),
    voiceName: z.string().max(60).optional(),
    voice: z.string().max(60).optional(),
    state: z.string().max(40).optional(),
    sentiment: z.string().max(40).optional(),
    call_type: z.string().max(20).optional(),
  })
  .passthrough();

async function processUserMessage(
  ws: WebSocket,
  userText: string,
  requestId: string,
  language: string | null,
  imageBase64: string | null,
  signal: AbortSignal,
  isMobile: boolean,
  workspaceToken?: string | null,
  announceKeySwitches: boolean = false,
  outputMode: OutputMode = "voice_text",
  trustLevel: TrustLevel = "owner",
  sessionId?: string
): Promise<void> {
  const turnStart = performance.now();
  const readFeatureCalls = (): Record<string, number> => {
    const out: Record<string, number> = { chat: 0, tts: 0, stt: 0, learn: 0 };
    try {
      const qt = keyManager.getQuotaTelemetry();
      for (const f of qt.featureTotals || []) {
        if (f.feature in out) out[f.feature] = f.apiCalls || 0;
      }
    } catch {}
    return out;
  };
  const callsBefore = readFeatureCalls();
  manager.setState("thinking", null, userText);
  if (trustLevel === "owner") {
    memory.saveChatMessage("user", userText || "[camera image]");
  }

  const collectedReply: string[] = [];
  let lastOpenUrl: string | null = null;
  let firstChunkSent = false;
  let firstAudioSent = false;
  let promptMs = 0;
  let llmTtftMs = 0;
  let llmEndMs = turnStart;
  let ttsFirstMs = 0;
  let ttsTotalMs = 0;
  let serverTtfaMs = 0;
  let cachedTtsUsed = false;
  let chunkCount = 0;
  let turnRoute = "chat";
  let turnModel = "unknown";
  let turnKeyLabel = keyManager.getPublicStatus().activeLabel || "None";

  let emitChain: Promise<void> = Promise.resolve();
  // Lock ONE Gemini voiceName at the start of the reply and reuse it across every sentence in this reply
  let lockedReplyVoice: string | null = null;
  let lastTurnTtsSource: "gemini-tts" | "none" = "none";

  try {
    const stream = jarvisAI.processStream(userText, language, imageBase64, signal, {
      isMobile,
      workspaceToken: trustLevel === "owner" ? workspaceToken : null,
      trustLevel,
      sessionId,
    });
    manager.sendJson(ws, { type: "mood_update", mood: jarvisAI.getLastUserMood() });
    for await (const chunk of stream) {
      if (signal.aborted) break;

      if (chunk.system_notice || chunk.action === "error") {
        const notice = chunk.system_notice || {
          kind: "error" as const,
          severity: "error" as const,
          text: (chunk.sentence || "Something went wrong while processing that request.").trim(),
          active_key: chunk.active_key || null,
        };
        const shouldSpeakSwitch =
          outputMode !== "text" &&
          notice.kind === "key_switch" &&
          announceKeySwitches &&
          Boolean(notice.announcement);
        const vc = voice.getVoiceConfig();
        const switchVoice = lockedReplyVoice || vc.voiceName;
        let switchTts: Awaited<ReturnType<typeof voice.generateTtsAudio>> = null;
        if (shouldSpeakSwitch && notice.announcement) {
          try {
            switchTts = await voice.generateTtsAudio(notice.announcement, chunk.language || language, {
              lockedVoiceName: switchVoice,
            });
          } catch {
            switchTts = null;
          }
        }
        if (signal.aborted) break;
        manager.sendJson(ws, {
          type: "system_notice",
          request_id: requestId,
          kind: notice.kind,
          severity: notice.severity,
          text: notice.text,
          announcement: shouldSpeakSwitch ? notice.announcement || null : null,
          from_key: notice.from_key || null,
          to_key: notice.to_key || null,
          active_key: switchTts?.activeKeyLabel || notice.active_key || chunk.active_key || null,
          audio_base64: switchTts ? switchTts.audio.toString("base64") : null,
          audio_mime: switchTts?.mimeType || null,
          tts_source: switchTts ? "gemini-tts" : "none",
          tts_model: switchTts?.model || vc.model,
          voice_name: switchTts?.voiceName || switchVoice,
          detected_language: switchTts?.detectedLanguage || voice.detectLanguage(notice.announcement || notice.text),
          tts_latency_ms: switchTts?.latencyMs ?? 0,
          tts_failed: Boolean(shouldSpeakSwitch && !switchTts),
          done: Boolean(chunk.done),
        });
        continue;
      }

      const sent = (chunk.sentence || "").trim();
      if (!sent && !chunk.open_url && !chunk.native_url && !chunk.file_created) continue;

      const isFirst = !firstChunkSent;
      firstChunkSent = true;
      chunkCount += 1;
      if (typeof chunk.prompt_ms === "number" && chunk.prompt_ms >= 0) promptMs = chunk.prompt_ms;
      if (chunk.model) turnModel = chunk.model;
      if (chunk.route) turnRoute = chunk.route;
      if (chunk.active_key) turnKeyLabel = chunk.active_key;
      if (isFirst) {
        llmTtftMs = Math.round((performance.now() - turnStart) * 10) / 10;
      }
      llmEndMs = performance.now();

      const vc = voice.getVoiceConfig();
      if (sent) {
        collectedReply.push(sent);
        if (!lockedReplyVoice) {
          lockedReplyVoice = vc.voiceName;
        }
      }
      if (chunk.open_url) lastOpenUrl = chunk.open_url;

      const sentiment = chunk.sentiment || "neutral";
      const action = chunk.action || "chat";
      const sentenceLockedVoice = lockedReplyVoice || vc.voiceName;
      const detectedSentLang = sent ? voice.detectLanguage(sent) : String(chunk.language || language || "en");

      if (sent) {
        manager.sendJson(ws, {
          type: "text_preview",
          request_id: requestId,
          text: sent,
          is_first_sentence: isFirst,
          sentiment,
          action,
          active_key: chunk.active_key || null,
          language: chunk.language || null,
          detected_language: detectedSentLang,
          voice_name: sentenceLockedVoice,
          tts_model: vc.model,
          extracted_text: chunk.extracted_text || null,
          vision_mode: chunk.vision_mode || null,
          open_url: chunk.open_url || null,
          native_url: chunk.native_url || null,
          file_created: chunk.file_created || null,
          latency: isFirst ? { prompt_ms: promptMs, llm_ttft_ms: llmTtftMs, route: turnRoute, model: turnModel } : undefined,
        });
      }

      const wantAudio = outputMode !== "text";
      const ttsStarted = performance.now();
      const ttsPromise =
        sent && wantAudio
          ? voice.generateTtsSegments(sent, chunk.language || language, sentenceLockedVoice)
          : Promise.resolve([]);

      emitChain = emitChain.then(async () => {
        const audioSegments = wantAudio ? await ttsPromise : [];
        if (signal.aborted) return;

        const ttsElapsed = wantAudio ? Math.round((performance.now() - ttsStarted) * 10) / 10 : 0;
        if (sent && wantAudio) {
          ttsTotalMs += ttsElapsed;
          if (isFirst) {
            ttsFirstMs = ttsElapsed;
            if ((ttsElapsed < 25 || audioSegments[0]?.cached) && audioSegments.length > 0) cachedTtsUsed = true;
          }
        }

        if (!firstAudioSent) {
          firstAudioSent = true;
          serverTtfaMs = wantAudio
            ? Math.round((performance.now() - turnStart) * 10) / 10
            : llmTtftMs || Math.round((performance.now() - turnStart) * 10) / 10;
        }

        const firstLat = isFirst
          ? {
              prompt_ms: promptMs,
              llm_ttft_ms: llmTtftMs,
              tts_first_ms: ttsFirstMs,
              server_ttfa_ms: serverTtfaMs,
              route: turnRoute,
              model: turnModel,
            }
          : undefined;

        if (audioSegments.length) {
          lastTurnTtsSource = "gemini-tts";
          audioSegments.forEach((seg, idx) => {
            manager.sendJson(ws, {
              type: "audio_sentence",
              request_id: requestId,
              text: idx === 0 ? sent : "",
              text_already_shown: idx === 0,
              is_first_sentence: isFirst && idx === 0,
              spoken_segment: seg.text,
              audio_base64: seg.audio.toString("base64"),
              audio_mime: seg.mimeType,
              voice_name: seg.voiceName || sentenceLockedVoice,
              locked_voice: sentenceLockedVoice,
              tts_model: seg.model || vc.model,
              detected_language: seg.detectedLanguage || detectedSentLang,
              tts_source: "gemini-tts",
              tts_latency_ms: seg.latencyMs ?? ttsElapsed,
              tts_cached: Boolean(seg.cached),
              tts_fallback: false,
              tts_failed: false,
              sentiment,
              action,
              output_mode: outputMode,
              language: chunk.language || null,
              active_key: seg.activeKeyLabel || chunk.active_key || keyManager.getPublicStatus().activeLabel || "auto",
              extracted_text: idx === 0 ? chunk.extracted_text || null : null,
              vision_mode: idx === 0 ? chunk.vision_mode || null : null,
              open_url: idx === 0 ? chunk.open_url || null : null,
              native_url: idx === 0 ? chunk.native_url || null : null,
              file_created: idx === 0 ? chunk.file_created || null : null,
              latency: idx === 0 ? firstLat : undefined,
            });
          });
        } else {
          // Never silently switch to browser fallback — skip speech and keep text visible
          manager.sendJson(ws, {
            type: "response",
            request_id: requestId,
            text: sent,
            text_already_shown: Boolean(sent),
            is_first_sentence: isFirst,
            suppress_audio: true,
            tts_mid_failure: wantAudio && !isFirst,
            tts_fallback: false,
            tts_failed: Boolean(wantAudio && sent),
            tts_source: "none",
            tts_model: vc.model,
            tts_latency_ms: ttsElapsed,
            voice_name: sentenceLockedVoice,
            locked_voice: sentenceLockedVoice,
            detected_language: detectedSentLang,
            output_mode: outputMode,
            sentiment,
            action,
            language: chunk.language || null,
            active_key: chunk.active_key || keyManager.getPublicStatus().activeLabel || "auto",
            extracted_text: chunk.extracted_text || null,
            vision_mode: chunk.vision_mode || null,
            open_url: chunk.open_url || null,
            native_url: chunk.native_url || null,
            file_created: chunk.file_created || null,
            latency: firstLat,
          });
        }
      });
    }

    await emitChain;

    if (!signal.aborted) {
      const serverTotalMs = Math.round((performance.now() - turnStart) * 10) / 10;
      const llmTotalMs = Math.round(Math.max(llmTtftMs, llmEndMs - turnStart) * 10) / 10;
      const callsAfter = readFeatureCalls();
      const apiCalls = {
        chat: Math.max(0, callsAfter.chat - callsBefore.chat),
        tts: Math.max(0, callsAfter.tts - callsBefore.tts),
        stt: Math.max(0, callsAfter.stt - callsBefore.stt),
        learn: Math.max(0, callsAfter.learn - callsBefore.learn),
        total: 0,
      };
      apiCalls.total = apiCalls.chat + apiCalls.tts + apiCalls.stt + apiCalls.learn;
      const turnLatency = collectedReply.length
        ? latencyTracker.recordTurn({
            requestId,
            route: turnRoute,
            model: turnModel,
            keyLabel: turnKeyLabel,
            promptMs,
            llmTtftMs,
            llmTotalMs,
            ttsFirstMs,
            ttsTotalMs,
            serverTtfaMs: serverTtfaMs || serverTotalMs,
            serverTotalMs,
            cachedTts: cachedTtsUsed,
            chunkCount,
            apiCalls,
          })
        : null;

      manager.currentState = "idle";
      const vcEnd = voice.getVoiceConfig();
      manager.sendJson(ws, {
        type: "stream_done",
        request_id: requestId,
        done: true,
        has_reply: collectedReply.length > 0,
        active_key: keyManager.getPublicStatus().activeLabel,
        latency: turnLatency,
        voice_name: lockedReplyVoice || vcEnd.voiceName,
        tts_model: vcEnd.model,
        tts_source: lastTurnTtsSource,
        tts_first_ms: ttsFirstMs,
        tts_fallback: false,
      });
      if (collectedReply.length && trustLevel === "owner") {
        memory.saveChatMessage("assistant", collectedReply.join(" "), lastOpenUrl);
        if (userText && !imageBase64) {
          void jarvisAI.autoLearnFromTurn(userText, trustLevel);
        }
      }
    }
  } catch (err) {
    await emitChain.catch(() => {});
    manager.currentState = "idle";
    if (!signal.aborted) {
      memory.logIssue("llm_stream_error", "server", String(err));
      manager.sendJson(ws, {
        type: "system_notice",
        request_id: requestId,
        kind: "error",
        severity: "error",
        text: "Something went wrong while processing that request.",
        done: true,
      });
    }
  }
}

wss.on("connection", (ws: WebSocket, req: http.IncomingMessage) => {
  const ua = String(req.headers["user-agent"] || "");
  const uaMobile = /android|iphone|ipad|ipod|mobile/i.test(ua);
  const clientIp = extractClientIp(req);

  let authClaims: AccessTokenClaims | null = null;
  let wsWorkspaceToken: string | null = null;
  let activeAbort: AbortController | null = null;
  let announceKeySwitches = false;
  let wsOutputMode: OutputMode = "voice_text";

  const authTimeout = setTimeout(() => {
    if (!authClaims && ws.readyState <= WebSocket.OPEN) {
      ws.close(4401, "Authentication timeout");
    }
  }, 5000);

  const expiryInterval = setInterval(() => {
    if (isPanicLocked()) {
      ws.close(4401, "Panic Lock active");
      return;
    }
    if (authClaims?.deviceId && isCompanionDeviceRevoked(authClaims.deviceId)) {
      ws.close(4401, "Companion device revoked");
      return;
    }
    if (authClaims?.exp && Date.now() > authClaims.exp * 1000) {
      ws.close(4401, "Access token expired");
    }
  }, 30_000);

  const cleanup = () => {
    clearTimeout(authTimeout);
    clearInterval(expiryInterval);
    if (activeAbort) activeAbort.abort();
    if (authClaims?.sessionId) clearSessionWorkspaceToken(authClaims.sessionId);
    manager.disconnect(ws);
  };

  ws.on("message", async (rawData, isBinary) => {
    if (isBinary) {
      ws.close(1003, "Binary frames not accepted on /ws");
      return;
    }
    const raw = rawData.toString("utf-8");
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(raw);
    } catch {
      ws.send(JSON.stringify({ type: "system_notice", kind: "error", severity: "warn", text: "Invalid JSON WebSocket frame." }));
      return;
    }

    const parsed = wsPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      ws.send(JSON.stringify({ type: "system_notice", kind: "error", severity: "warn", text: "Malformed message schema." }));
      return;
    }
    const payload = parsed.data;
    const msgType = payload.type || "user_message";

    // Strict first-message authentication
    if (!authClaims) {
      if (msgType !== "auth" || !payload.token || isPanicLocked() || isOwnerSetupRequired()) {
        ws.close(4401, "Unauthorized");
        return;
      }
      const claims = verifyAccessToken(payload.token);
      if (!claims) {
        recordSecurityAudit("ws_auth_failed", "warn", "anonymous", "guest", clientIp, "Invalid WebSocket auth token");
        ws.close(4401, "Invalid token");
        return;
      }
      authClaims = claims;
      clearTimeout(authTimeout);
      if (authClaims.deviceId) touchCompanionDevice(authClaims.deviceId, clientIp);
      manager.connect(ws, authClaims.trustLevel, authClaims.sessionId, authClaims.deviceId);
      manager.sendJson(ws, {
        type: "auth_ok",
        role: authClaims.role,
        trust_level: authClaims.trustLevel,
        session_id: authClaims.sessionId,
        device_id: authClaims.deviceId || null,
        voice_config: voice.getVoiceConfig(),
        build_version: getBuildVersionAndAssets().version,
      });
      manager.sendJson(ws, {
        type: "context_update",
        location: contextManager.getResolvedLocation(),
        debug: contextManager.getDebugInfo(),
      });
      return;
    }

    if (
      isPanicLocked() ||
      (authClaims.deviceId && isCompanionDeviceRevoked(authClaims.deviceId)) ||
      (authClaims.exp && Date.now() > authClaims.exp * 1000)
    ) {
      if (msgType === "auth_refresh" && payload.token && !isPanicLocked()) {
        const refreshed = verifyAccessToken(payload.token);
        if (refreshed) {
          authClaims = refreshed;
          return;
        }
      }
      ws.close(4401, "Session expired or locked");
      return;
    }

    if (msgType === "auth_refresh") {
      if (payload.token) {
        const refreshed = verifyAccessToken(payload.token);
        if (refreshed) authClaims = refreshed;
      }
      return;
    }

    if (!payload.image_base64 && Buffer.byteLength(raw, "utf8") > 64 * 1024) {
      ws.send(JSON.stringify({ type: "system_notice", kind: "error", severity: "warn", text: "Message exceeds 64KB text limit." }));
      return;
    }

    const isOwner = authClaims.trustLevel === "owner";

    if (msgType === "set_announce_key_switches") {
      announceKeySwitches = Boolean(payload.enabled);
      return;
    }

    if (msgType === "set_output_mode") {
      wsOutputMode = normalizeOutputMode(payload.mode);
      return;
    }

    if (msgType === "set_workspace_token") {
      if (!isOwner) return;
      wsWorkspaceToken = typeof payload.token === "string" && payload.token.trim() ? payload.token.trim() : null;
      setSessionWorkspaceToken(authClaims.sessionId, wsWorkspaceToken);
      return;
    }

    if (msgType === "client_context") {
      if (!isOwner) return;
      const location = await contextManager.updateClientContext({
        timezone: typeof payload.timezone === "string" ? payload.timezone : null,
        lat: typeof payload.lat === "number" ? payload.lat : null,
        lon: typeof payload.lon === "number" ? payload.lon : null,
        accuracy: typeof payload.accuracy === "number" ? payload.accuracy : null,
        city: typeof payload.city === "string" ? payload.city : null,
        country: typeof payload.country === "string" ? payload.country : null,
        utcOffsetMinutes: typeof payload.utcOffsetMinutes === "number" ? payload.utcOffsetMinutes : null,
        locale: typeof payload.locale === "string" ? payload.locale : null,
        permissionDenied: typeof payload.permissionDenied === "boolean" ? payload.permissionDenied : undefined,
        permissionState:
          payload.permissionState === "granted" || payload.permissionState === "denied" || payload.permissionState === "prompt"
            ? payload.permissionState
            : undefined,
        geoError: typeof payload.geoError === "string" ? payload.geoError : null,
        clientIp,
      });
      manager.sendJson(ws, {
        type: "context_update",
        location,
        debug: contextManager.getDebugInfo(),
      });
      return;
    }

    if (msgType === "prefetch_context") {
      // Speculation without waste: warm cheap context & memory recall cache only — never LLM or TTS
      if (!isOwner) return;
      const q = String(payload.text || "").trim().slice(0, 240);
      if (q) {
        void contextManager.getPromptContextSummary().catch(() => {});
        void memory.searchSemanticMemory(q, 3).catch(() => {});
      }
      return;
    }

    if (msgType === "correct_last_turn") {
      const correctedText = String(payload.text || "").trim();
      if (!correctedText) return;
      if (activeAbort) activeAbort.abort();
      const prev = jarvisAI.popLastExchange();
      if (isOwner && prev.user) {
        try {
          memory.logEpisode(
            `User corrected "${prev.user.slice(0, 120)}" -> "${correctedText.slice(0, 160)}"`,
            3
          );
        } catch {}
      }
      activeAbort = new AbortController();
      const requestId = String(payload.request_id || "");
      const langVal = payload.language;
      const language = langVal ? normalizeLanguagePreference(langVal) : null;
      const isMobile = typeof payload.is_mobile === "boolean" ? payload.is_mobile : uaMobile;
      const turnOutputMode = payload.output_mode !== undefined ? normalizeOutputMode(payload.output_mode) : wsOutputMode;
      void processUserMessage(
        ws,
        correctedText,
        requestId,
        language,
        null,
        activeAbort.signal,
        isMobile,
        isOwner ? wsWorkspaceToken : null,
        announceKeySwitches,
        turnOutputMode,
        authClaims.trustLevel,
        authClaims.sessionId
      );
      return;
    }

    if (msgType === "user_message") {
      const wsKey = `${clientIp}:${authClaims.sessionId}`;
      const rl = wsMessageLimiter.consume(wsKey);
      if (!rl.allowed) {
        manager.sendJson(ws, {
          type: "system_notice",
          kind: "rate_limit",
          severity: "warn",
          text: `Rate limit reached briefly. Please wait ${rl.retryAfterSec} seconds.`,
        });
        return;
      }
      const userText = String(payload.text || "").trim();
      const imageBase64 = payload.image_base64 || null;
      if (!userText && !imageBase64) return;
      if (activeAbort) activeAbort.abort();
      activeAbort = new AbortController();
      const requestId = String(payload.request_id || "");
      const langVal = payload.language;
      const language = langVal ? normalizeLanguagePreference(langVal) : null;
      const isMobile = typeof payload.is_mobile === "boolean" ? payload.is_mobile : uaMobile;
      const turnOutputMode = payload.output_mode !== undefined ? normalizeOutputMode(payload.output_mode) : wsOutputMode;
      void processUserMessage(
        ws,
        userText,
        requestId,
        language,
        imageBase64,
        activeAbort.signal,
        isMobile,
        isOwner ? wsWorkspaceToken : null,
        announceKeySwitches,
        turnOutputMode,
        authClaims.trustLevel,
        authClaims.sessionId
      );
    } else if (msgType === "start_call") {
      const callType = payload.call_type === "audio" ? "audio" : "video";
      const announcement =
        callType === "video"
          ? "Video call connected, Sir. I am listening."
          : "Audio call connected, Sir. I am listening.";
      manager.currentState = "idle";
      const vc = voice.getVoiceConfig();
      const callVoice = vc.voiceName;
      const tts =
        wsOutputMode !== "text"
          ? await voice.generateTtsAudio(announcement, "en", { lockedVoiceName: callVoice })
          : null;
      manager.sendJson(ws, {
        type: "call_status",
        status: "connected",
        call_type: callType,
        text: announcement,
        audio_base64: tts ? tts.audio.toString("base64") : null,
        audio_mime: tts?.mimeType || null,
        voice_name: tts?.voiceName || callVoice,
        tts_model: tts?.model || vc.model,
        tts_source: wsOutputMode !== "text" ? (tts ? "gemini-tts" : "none") : "none",
        active_key: tts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
        tts_latency_ms: tts?.latencyMs ?? 0,
        detected_language: tts?.detectedLanguage || "en",
        tts_failed: wsOutputMode !== "text" && !tts,
        suppress_audio: wsOutputMode === "text" || !tts,
        sentiment: "joy",
      });
    } else if (msgType === "end_call") {
      const farewell = "Goodbye Sir. Call ended.";
      manager.currentState = "idle";
      const vc = voice.getVoiceConfig();
      const callVoice = vc.voiceName;
      const tts =
        wsOutputMode !== "text"
          ? await voice.generateTtsAudio(farewell, "en", { lockedVoiceName: callVoice })
          : null;
      manager.sendJson(ws, {
        type: "call_status",
        status: "ended",
        text: farewell,
        audio_base64: tts ? tts.audio.toString("base64") : null,
        audio_mime: tts?.mimeType || null,
        voice_name: tts?.voiceName || callVoice,
        tts_model: tts?.model || vc.model,
        tts_source: wsOutputMode !== "text" ? (tts ? "gemini-tts" : "none") : "none",
        active_key: tts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
        tts_latency_ms: tts?.latencyMs ?? 0,
        detected_language: tts?.detectedLanguage || "en",
        tts_failed: wsOutputMode !== "text" && !tts,
        suppress_audio: wsOutputMode === "text" || !tts,
        sentiment: "neutral",
      });
    } else if (msgType === "interrupt") {
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      manager.currentState = "idle";
      manager.sendJson(ws, { type: "state", state: "idle", sentiment: manager.currentSentiment, text: "" });
    } else if (msgType === "test_audio") {
      const testPhrase = "Audio system online, Sir. Single voice telemetry is optimal.";
      const vc = voice.getVoiceConfig();
      const testVoice = vc.voiceName;
      const tts = await voice.generateTtsAudio(testPhrase, "en", { lockedVoiceName: testVoice });
      manager.sendJson(ws, {
        type: tts ? "audio_sentence" : "response",
        is_test_audio: true,
        text: testPhrase,
        audio_base64: tts ? tts.audio.toString("base64") : null,
        audio_mime: tts?.mimeType || null,
        voice_name: tts?.voiceName || testVoice,
        tts_model: tts?.model || vc.model,
        tts_source: tts ? "gemini-tts" : "none",
        active_key: tts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
        tts_latency_ms: tts?.latencyMs ?? 0,
        detected_language: tts?.detectedLanguage || "en",
        tts_fallback: false,
        tts_failed: !tts,
        suppress_audio: !tts,
        sentiment: "joy",
      });
    } else if (msgType === "intro_greeting") {
      const reqLang = payload.language ? normalizeLanguagePreference(payload.language) : jarvisAI.getPreferredLanguage();
      const g = getTimeAwareGreeting(reqLang);
      let greeting = g.text;
      const pendingCount = isOwner ? memory.getTodos("pending").length : 0;
      if (pendingCount > 0) {
        greeting += ` You have ${pendingCount} pending ${pendingCount === 1 ? "task" : "tasks"} today.`;
      }
      const turnMode = payload.output_mode !== undefined ? normalizeOutputMode(payload.output_mode) : wsOutputMode;
      const bucketKey = `${g.timeBucket}:${pendingCount}`;
      const pre = turnMode !== "text" ? await voice.prewarmGreetingTts(greeting, g.effectiveLang, bucketKey) : null;
      const vc = voice.getVoiceConfig();
      const introVoice = pre?.voiceName || vc.voiceName;
      manager.currentState = "idle";
      manager.sendJson(ws, {
        type: pre?.audio ? "audio_sentence" : "response",
        text: greeting,
        audio_base64: pre?.audio ? pre.audio.toString("base64") : null,
        audio_mime: pre?.mimeType || null,
        voice_name: introVoice,
        tts_model: pre?.model || vc.model,
        tts_source: turnMode === "text" ? "none" : pre?.source || "none",
        active_key: pre?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
        tts_latency_ms: pre?.latencyMs ?? 0,
        detected_language: g.effectiveLang,
        tts_cached: Boolean(pre?.cached),
        tts_fallback: false,
        tts_failed: turnMode !== "text" && !pre?.audio,
        suppress_audio: turnMode === "text" || !pre?.audio,
        output_mode: turnMode,
        sentiment: "neutral",
        action: "intro",
      });
    } else if (msgType === "set_voice_name" || msgType === "set_voice_config") {
      if (!isOwner) return;
      const nextCfg = voice.setVoiceConfig({
        voiceName: typeof payload.voiceName === "string" ? payload.voiceName : typeof payload.voice === "string" ? payload.voice : undefined,
      });
      memory.remember("__jarvis_voice_name", nextCfg.voiceName, "system");
      memory.remember("__jarvis_voice_config", JSON.stringify(nextCfg), "system");
      manager.broadcast({ type: "voice_config", voiceName: nextCfg.voiceName, config: nextCfg }, false);
    } else if (msgType === "set_language") {
      if (!isOwner) return;
      jarvisAI.setPreferredLanguage(payload.language ?? "auto");
    } else if (msgType === "set_state") {
      manager.setState(payload.state || "idle", payload.sentiment);
    }
  });

  ws.on("close", cleanup);
  ws.on("error", cleanup);
});

wssLive.on("connection", (ws: WebSocket, req: http.IncomingMessage) => {
  const urlObj = new URL(req.url || "/ws/live", "http://localhost");
  const ua = String(req.headers["user-agent"] || "");
  const uaMobile = /android|iphone|ipad|ipod|mobile/i.test(ua);
  const langParam = urlObj.searchParams.get("language");
  const language = langParam ? normalizeLanguagePreference(langParam) : "auto";
  const isMobile = urlObj.searchParams.get("mobile") === "1" || uaMobile;
  const liveClientIp = extractClientIp(req);

  let authClaims: AccessTokenClaims | null = null;
  let liveSession: LiveVoiceSessionManager | null = null;

  const authTimeout = setTimeout(() => {
    if (!authClaims && ws.readyState <= WebSocket.OPEN) {
      ws.close(4401, "Authentication timeout");
    }
  }, 5000);

  const expiryInterval = setInterval(() => {
    if (
      isPanicLocked() ||
      (authClaims?.deviceId && isCompanionDeviceRevoked(authClaims.deviceId)) ||
      (authClaims?.exp && Date.now() > authClaims.exp * 1000)
    ) {
      ws.close(4401, "Live session expired or locked");
    }
  }, 30_000);

  const cleanup = () => {
    clearTimeout(authTimeout);
    clearInterval(expiryInterval);
    liveSession?.close();
  };

  ws.on("message", (rawData, isBinary) => {
    if (isBinary) {
      ws.close(1003, "Binary frames not supported");
      return;
    }
    const raw = rawData.toString("utf-8");
    if (!authClaims) {
      let msg: Record<string, any> | null = null;
      try {
        msg = JSON.parse(raw);
      } catch {
        msg = null;
      }
      if (!msg || msg.type !== "auth" || typeof msg.token !== "string" || isPanicLocked()) {
        ws.close(4401, "Unauthorized");
        return;
      }
      const claims = verifyAccessToken(msg.token);
      if (!claims) {
        recordSecurityAudit("ws_live_auth_failed", "warn", "anonymous", "guest", liveClientIp, "Invalid Live WS auth token");
        ws.close(4401, "Invalid token");
        return;
      }
      authClaims = claims;
      clearTimeout(authTimeout);
      if (liveClientIp && authClaims.trustLevel === "owner") {
        void contextManager.updateClientContext({ clientIp: liveClientIp });
      }
      liveSession = new LiveVoiceSessionManager(ws, {
        language,
        isMobile,
        trustLevel: authClaims.trustLevel,
        sessionId: authClaims.sessionId,
      });
      void liveSession.connect();
      return;
    }

    if (isPanicLocked() || (authClaims.deviceId && isCompanionDeviceRevoked(authClaims.deviceId))) {
      ws.close(4401, "Panic Lock or device revocation active");
      return;
    }

    try {
      const check = JSON.parse(raw);
      if (check?.type === "auth_refresh" && typeof check.token === "string") {
        const refreshed = verifyAccessToken(check.token);
        if (refreshed) authClaims = refreshed;
        return;
      }
    } catch {
      return;
    }

    liveSession?.handleBrowserMessage(raw);
  });

  ws.on("close", cleanup);
  ws.on("error", cleanup);
});

wssAgent.on("connection", (ws: WebSocket, req: http.IncomingMessage) => {
  const urlObj = new URL(req.url || "/ws/agent", "http://localhost");
  const authHdr = String(req.headers.authorization || "");
  const headerTok = authHdr.startsWith("Bearer ") ? authHdr.slice(7).trim() : "";
  const queryTok = urlObj.searchParams.get("token") || "";
  const token = headerTok || queryTok;

  if (!desktopAgentHub.verifyAgentToken(token)) {
    recordSecurityAudit("agent_auth_failed", "warn", "agent", "guest", extractClientIp(req), "Invalid Desktop Agent token");
    ws.close(4401, "Unauthorized Desktop Agent token");
    return;
  }

  desktopAgentHub.attachAgent(ws);

  ws.on("message", (rawData) => {
    desktopAgentHub.handleAgentMessage(ws, rawData.toString("utf-8"));
  });

  ws.on("close", () => {
    desktopAgentHub.detachAgent(ws);
  });

  ws.on("error", () => {
    desktopAgentHub.detachAgent(ws);
  });
});

async function announceReminder(params: {
  todoId: number;
  task: string;
  bucket: ReminderBucket;
  title: string;
  text: string;
  dueTime: string | null;
  dueReadable: string;
  priority?: "normal" | "high";
  sentiment: string;
}): Promise<void> {
  if (isPanicLocked()) return;

  const feedEvt = recordReminderFeedEvent({
    todoId: params.todoId,
    task: params.task,
    bucket: params.bucket,
    title: params.title,
    body: params.text,
    dueTime: params.dueTime,
    dueReadable: params.dueReadable,
  });

  // 1. Always dispatch background Web Push (delivered even if browser tab/app is closed)
  void sendWebPushToAll({
    title: params.title,
    body: params.text,
    todoId: params.todoId,
    bucket: params.bucket,
    dueTime: params.dueTime,
    urgent: params.bucket === "due" || params.bucket === "missed" || params.priority === "high",
  });

  // 2. Optional free Gmail SMTP backup for due / missed / snoozed alerts
  if (params.bucket === "due" || params.bucket === "missed" || params.bucket === "snoozed") {
    void sendBackupEmailReminder(params.title, `${params.text}\nDue: ${params.dueReadable}`);
  }

  // 3. Respect Quiet Hours & voice alarm preference for live HUD spoken audio
  const prefs = getPushPublicStatus().preferences;
  const quietNow = isWithinQuietHours();
  const allowVoice = prefs.voiceAlarmsEnabled && (!quietNow || params.priority === "high");

  let b64: string | null = null;
  let audioMime: string | null = null;
  const pref = jarvisAI.getPreferredLanguage();
  const remLang = pref || "en";
  const vc = voice.getVoiceConfig();
  const remVoice = vc.voiceName;
  let remTts: Awaited<ReturnType<typeof voice.generateTtsAudio>> = null;
  if (allowVoice && manager.activeConnections.size > 0) {
    remTts = await voice.generateTtsAudio(params.text, remLang, { lockedVoiceName: remVoice });
    b64 = remTts ? remTts.audio.toString("base64") : null;
    audioMime = remTts?.mimeType || null;
  }

  if (allowVoice && b64) {
    manager.setState("speaking", params.sentiment, params.text);
  }

  manager.broadcast(
    {
      type: "reminder",
      todo_id: params.todoId,
      feed_id: feedEvt.id,
      bucket: params.bucket,
      title: params.title,
      text: params.text,
      due_readable: params.dueReadable,
      silent_quiet_hours: !allowVoice,
      can_snooze: true,
      audio_base64: b64,
      audio_mime: audioMime,
      voice_name: remTts?.voiceName || remVoice,
      tts_model: remTts?.model || vc.model,
      tts_source: allowVoice ? (remTts ? "gemini-tts" : "none") : "none",
      active_key: remTts?.activeKeyLabel || keyManager.getPublicStatus().activeLabel || "auto",
      tts_latency_ms: remTts?.latencyMs ?? 0,
      detected_language: remTts?.detectedLanguage || voice.detectLanguage(params.text),
      tts_failed: allowVoice && manager.activeConnections.size > 0 && !remTts,
      sentiment: params.sentiment,
    },
    true
  );
}

setInterval(async () => {
  try {
    if (isPanicLocked()) return;
    const buckets = memory.getUpcomingAndDueReminders();
    for (const item of buckets.pre_custom) {
      memory.markTodoPreReminded30(item.id);
      const mins = Math.round(item.mins_left || item.remind_before_mins || 30);
      const readable = tools.formatDueReadable(item.due_time);
      await announceReminder({
        todoId: item.id,
        task: item.task,
        bucket: "pre",
        title: `Upcoming in ${mins}m: ${item.task}`,
        text: `Sir, reminder: in ${mins} minutes you have ${item.task} (${readable}).`,
        dueTime: item.due_time,
        dueReadable: readable,
        priority: item.priority,
        sentiment: "neutral",
      });
    }
    for (const item of buckets.pre_5) {
      memory.markTodoPreReminded5(item.id);
      const mins = Math.round(item.mins_left || 5);
      const readable = tools.formatDueReadable(item.due_time);
      await announceReminder({
        todoId: item.id,
        task: item.task,
        bucket: "pre_5",
        title: `In ${mins}m: ${item.task}`,
        text: `Sir, 5 minute alert: ${item.task} starts in ${mins} minutes (${readable}).`,
        dueTime: item.due_time,
        dueReadable: readable,
        priority: item.priority,
        sentiment: "neutral",
      });
    }
    for (const item of buckets.snoozed_due) {
      memory.markTodoSnoozedFired(item.id);
      const readable = tools.formatDueReadable(item.due_time);
      await announceReminder({
        todoId: item.id,
        task: item.task,
        bucket: "snoozed",
        title: `Snoozed Reminder: ${item.task}`,
        text: `Sir, snooze ended for: ${item.task}${item.due_time ? ` (${readable})` : ""}.`,
        dueTime: item.due_time,
        dueReadable: readable,
        priority: item.priority,
        sentiment: "neutral",
      });
    }
    for (const item of buckets.due_now) {
      memory.markTodoReminded(item.id, item.recurrence || "once", item.due_time);
      const readable = tools.formatDueReadable(item.due_time);
      await announceReminder({
        todoId: item.id,
        task: item.task,
        bucket: "due",
        title: `Reminder Due: ${item.task}`,
        text: `Sir, it is time for your scheduled task: ${item.task}.`,
        dueTime: item.due_time,
        dueReadable: readable,
        priority: item.priority,
        sentiment: "joy",
      });
    }
    for (const item of buckets.missed) {
      memory.markTodoReminded(item.id, item.recurrence || "once", item.due_time);
      const readable = tools.formatDueReadable(item.due_time);
      await announceReminder({
        todoId: item.id,
        task: item.task,
        bucket: "missed",
        title: `Missed Reminder: ${item.task}`,
        text: `Sir, missed reminder from ${readable}: ${item.task}.`,
        dueTime: item.due_time,
        dueReadable: readable,
        priority: item.priority,
        sentiment: "neutral",
      });
    }
    void virtualLife.maybeAutonomousTick();
    void proactiveEngine.tick(manager.activeConnections.size);
  } catch (err) {
    memory.logIssue("scheduler_error", "reminders", String(err));
  }
}, 15_000);

// Periodic data retention enforcement (runs hourly)
setInterval(() => {
  try {
    const days = getSecurityStateSnapshot().retentionDays || 90;
    memory.pruneByRetentionDays(days);
  } catch {}
}, 60 * 60_000);

async function startServer(): Promise<void> {
  await db.init();
  memory.hydrateFromDatabase();
  ensureVapidKeys();
  const secStartup = verifyStartupSecrets();
  const recalledCfg = memory.recall("__jarvis_voice_config");
  const savedCfgRaw = Array.isArray(recalledCfg)
    ? recalledCfg.find((m) => m.key === "__jarvis_voice_config")?.value
    : recalledCfg?.value;
  const recalledVoice = memory.recall("__jarvis_voice_name");
  const savedVoice = Array.isArray(recalledVoice)
    ? recalledVoice.find((m) => m.key === "__jarvis_voice_name")?.value
    : recalledVoice?.value;
  if (savedCfgRaw) {
    try {
      const parsedCfg = JSON.parse(savedCfgRaw);
      if (typeof parsedCfg?.voiceName === "string") {
        voice.setVoiceConfig({ voiceName: parsedCfg.voiceName });
      }
    } catch {
      if (savedVoice) voice.setConfiguredVoiceName(savedVoice);
    }
  } else if (savedVoice) {
    voice.setConfiguredVoiceName(savedVoice);
  }
  contextManager.hydrateFromMemory();
  virtualLife.hydrateFromDatabase();

  httpServer.listen(PORT, HOST, () => {
    logger.info("server", `JARVIS Node.js server listening on http://${HOST}:${PORT}`, {
      buildVersion: getBuildVersionAndAssets().version,
      voiceName: voice.getConfiguredVoiceName(),
      dbMode: db.getMode(),
      pgvector: db.hasPgVector(),
      toolsRegistered: tools.toolRegistry.getAll().length,
      pinSource: secStartup.pinSource,
      securityWarnings: secStartup.warnings.length,
    });
  });
}

process.on("unhandledRejection", (reason) => {
  logger.error("process", "Unhandled promise rejection", {
    error: reason instanceof Error ? reason.message : String(reason),
  });
});

process.on("uncaughtException", (err) => {
  logger.error("process", "Uncaught exception", { error: err.message });
});

const shutdown = async () => {
  logger.info("server", "Shutting down gracefully...");
  await jarvisAI.flushLearnBatch().catch(() => 0);
  await db.close();
  httpServer.close(() => process.exit(0));
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

void startServer().catch((err) => {
  logger.error("server", "Fatal startup failure", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
