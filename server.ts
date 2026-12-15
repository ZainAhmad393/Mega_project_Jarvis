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
  assertSafeExternalUrlResolved,
} from "./src/core/security.js";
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
  const swPath = path.join(FACE_DIR, "sw.js");
  const manPath = path.join(FACE_DIR, "manifest.json");
  let pkgVer = "2.5.2";
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (pkg?.version) pkgVer = String(pkg.version);
  } catch {}
  const hash = crypto.createHash("sha256").update(pkgVer);
  for (const p of [idxPath, appJsPath, swPath, manPath]) {
    try {
      hash.update(fs.readFileSync(p));
    } catch {}
  }
  return `${pkgVer}-${hash.digest("hex").slice(0, 10)}`;
}

function getBuildVersionAndAssets(): { version: string; indexHtml: string; swJs: string; importMapSha256: string } {
  const idxPath = path.join(FACE_DIR, "index.html");
  const appJsPath = path.join(FACE_DIR, "app.js");
  const swPath = path.join(FACE_DIR, "sw.js");
  let maxMtime = 0;
  for (const p of [idxPath, appJsPath, swPath]) {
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
      .replaceAll('/favicon.jpg"', `/favicon.jpg${vTag}"`)
      .replaceAll("'/face/model.vrm'", `'/face/model.vrm${vTag}'`)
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
  const raw = (process.env.ALLOWED_ORIGINS || "").trim();
  const set = new Set<string>();
  if (raw) {
    for (const part of raw.split(",")) {
      const clean = part.trim().replace(/\/+$/, "");
      if (clean) set.add(clean);
    }
  }
  return set;
}

function isOriginAllowed(origin: string | undefined, reqHostHeader?: string | string[]): boolean {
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

  const hostVal = Array.isArray(reqHostHeader) ? reqHostHeader[0] : reqHostHeader;
  if (hostVal && parsed.host.toLowerCase() === String(hostVal).trim().toLowerCase()) {
    return true;
  }

  if (process.env.NODE_ENV !== "production") {
    const h = parsed.hostname.toLowerCase();
    const p = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    if ((h === "localhost" || h === "127.0.0.1") && p === String(PORT)) {
      return true;
    }
  }
  return false;
}

function setRefreshCookie(req: Request, res: Response, rawRefreshToken: string, maxAgeMs: number): void {
  res.cookie(REFRESH_COOKIE_NAME, rawRefreshToken, {
    httpOnly: true,
    sameSite: "strict",
    secure: isHttpsRequest(req),
    path: "/api/auth",
    maxAge: maxAgeMs,
  });
}

function clearRefreshCookie(req: Request, res: Response): void {
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: "strict",
    secure: isHttpsRequest(req),
    path: "/api/auth",
  });
}

function requireCsrfHeaderOrSameOrigin(req: Request, res: Response, next: NextFunction): void {
  const xrw = String(req.headers["x-requested-with"] || "").trim();
  const origin = req.headers.origin;
  const referer = req.headers.referer;

  if (origin && !isOriginAllowed(origin, req.headers.host)) {
    res.status(403).json({ detail: "Cross-origin request rejected." });
    return;
  }
  if (!origin && referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!isOriginAllowed(refOrigin, req.headers.host)) {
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
  next();
}

function requireOwner(req: AuthedRequest, res: Response, next: NextFunction): void {
  if (!req.auth || req.auth.trustLevel !== "owner") {
    res.status(403).json({ detail: "Owner authorization required. Guest sessions have restricted access." });
    return;
  }
  next();
}

class ConnectionManager {
  public activeConnections = new Set<WebSocket>();
  private connectionTrust = new Map<WebSocket, TrustLevel>();
  public currentState = "idle";
  public currentSentiment = "neutral";

  connect(ws: WebSocket, trustLevel: TrustLevel = "guest"): void {
    this.activeConnections.add(ws);
    this.connectionTrust.set(ws, trustLevel);
    this.sendJson(ws, {
      type: "state",
      state: this.currentState,
      sentiment: this.currentSentiment,
    });
  }

  disconnect(ws: WebSocket): void {
    this.activeConnections.delete(ws);
    this.connectionTrust.delete(ws);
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
  if (alert.speak && manager.activeConnections.size > 0) {
    const pref = jarvisAI.getPreferredLanguage();
    const tts = await voice.generateTtsAudio(alert.message, pref === "auto" ? null : pref);
    if (tts) {
      audioB64 = tts.audio.toString("base64");
      audioMime = tts.mimeType;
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
    if (!isOriginAllowed(origin, req.headers.host)) {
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
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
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
app.use(
  "/face",
  express.static(FACE_DIR, {
    setHeaders: (res, filePath) => {
      if (/\.(html|js|css|json)$/i.test(filePath)) {
        res.setHeader("Cache-Control", "no-cache, must-revalidate");
      } else {
        res.setHeader("Cache-Control", "public, max-age=86400");
      }
    },
  })
);
app.use("/api", apiRateLimiter);

// ---------------- Mandatory Auth, Setup, TOTP 2FA, Rotating Refresh & Security Endpoints ----------------
const setupPinSchema = z.object({
  pin: z.string().min(6, "Passphrase must be at least 6 characters").max(128),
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
  res.json({
    auth_required: true,
    setup_required: isOwnerSetupRequired(),
    totp_enabled: Boolean(sec.totpEnabled),
    panic_locked: isPanicLocked(),
    authenticated: Boolean(claims),
    role: claims?.role || "guest",
    trust_level: claims?.trustLevel || "guest",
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
  });
});

app.post("/api/auth/logout", requireCsrfHeaderOrSameOrigin, (req: Request, res: Response) => {
  const rawRefresh = req.cookies?.[REFRESH_COOKIE_NAME] ? String(req.cookies[REFRESH_COOKIE_NAME]) : null;
  const claims = verifyAccessToken(extractBearerToken(req));
  revokeRefreshToken(rawRefresh, claims?.sessionId || null);
  clearRefreshCookie(req, res);
  res.json({ authenticated: false });
});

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
  });
  const completed = isOwner ? memory.getCompletedHistory(30) : [];
  completed.forEach((c) => {
    c.completed_readable = tools.formatDueReadable(c.completed_at);
  });

  return {
    trust_level: trustLevel,
    todos: pending,
    completed_tasks: completed,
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
  res.json({
    voiceName: voice.getConfiguredVoiceName(),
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
  const requested = String(body.voiceName || body.voice || "").trim();
  const nextVoice = voice.setConfiguredVoiceName(requested);
  memory.remember("__jarvis_voice_name", nextVoice, "system");
  manager.broadcast({ type: "voice_config", voiceName: nextVoice }, false);
  res.json({
    voiceName: nextVoice,
    presets: voice.VOICE_PRESETS,
    diagnostics: voice.getVoiceDiagnosticsSnapshot(),
  });
});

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
  if (skipTts) {
    res.json({
      text: greetingText,
      audio_base64: null,
      audio_mime: null,
      voice_name: voice.getConfiguredVoiceName(),
      tts_source: "none",
      tts_latency_ms: 0,
      cached: false,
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
    tts_source: pre.source,
    tts_latency_ms: pre.latencyMs,
    cached: pre.cached,
    tts_fallback: !pre.audio,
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
    if (pcRes.status === "agent_offline") {
      throw new ValidationError(pcRes.message);
    }
    if (pcRes.status !== "success") {
      throw new ValidationError(pcRes.message);
    }
    memory.saveChatMessage("user", `[PC Screenshot] ${prompt}`);
    memory.saveChatMessage("assistant", pcRes.message);
    const tts = wantTts ? await voice.generateTtsAudio(pcRes.message, effectiveLang) : null;
    res.json({
      reply: pcRes.message,
      extracted_text: pcRes.extracted_text || null,
      detected_mode: pcRes.detected_mode,
      sentiment: "neutral",
      screenshot_base64: pcRes.screenshot_base64 || null,
      mime_type: pcRes.mime_type || "image/png",
      audio_base64: tts ? tts.audio.toString("base64") : null,
      audio_mime: tts?.mimeType || null,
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
    res.status(502).json({
      detail: result.reply,
      detected_mode: result.detectedMode,
      active_key: result.activeKey,
    });
    return;
  }

  if (req.auth?.trustLevel === "owner") {
    memory.saveChatMessage("user", `[Vision:${result.detectedMode}] ${prompt}`);
    memory.saveChatMessage("assistant", result.reply);
    memory.logEpisode(`Vision (${result.detectedMode}): ${result.reply.slice(0, 120)}`, 1);
  }

  const tts = wantTts ? await voice.generateTtsAudio(result.reply, effectiveLang) : null;
  res.json({
    reply: result.reply,
    extracted_text: result.extractedText || null,
    detected_mode: result.detectedMode,
    sentiment: result.sentiment,
    active_key: result.activeKey,
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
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
  const langParam = String(req.query.language || "");
  const langHint = langParam === "en" || langParam === "ur" || langParam === "roman" ? (langParam === "roman" ? "ur" : langParam) : null;
  const text = await voice.transcribeAudio(req.file.buffer, req.file.mimetype || "audio/webm", langHint);
  if (!text) {
    res.status(422).json({ detail: "Voice note could not be transcribed" });
    return;
  }
  res.json({ text });
}));

const todoCreateSchema = z.object({
  task: z.string().trim().min(1, "Task cannot be empty").max(500),
  due_time: z.string().max(120).nullable().optional(),
  recurrence: z.string().max(40).optional().default("once"),
  remind_before_mins: z.coerce.number().int().min(0).max(1440).optional().default(30),
});

app.post("/api/todos", requireAuth, requireOwner, (req: Request, res: Response) => {
  const body = parseZodBody(todoCreateSchema, req.body);
  const result = tools.addTodo(body.task, body.due_time ?? null, body.recurrence, body.remind_before_mins);
  res.json(result);
});

app.post("/api/todos/:todo_id/complete", requireAuth, requireOwner, (req: Request, res: Response) => {
  const todoId = Number(req.params.todo_id);
  res.json(tools.completeTodo({ todo_id: todoId }));
});

app.delete("/api/todos/:todo_id", requireAuth, requireOwner, (req: Request, res: Response) => {
  const todoId = Number(req.params.todo_id);
  res.json({ deleted: memory.deleteTodo(todoId) });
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
  const tts = body.tts !== false ? await voice.generateTtsAudio(brief.message, body.language || "en") : null;
  res.json({
    ...brief,
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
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
  const tts = body.tts !== false && result.message ? await voice.generateTtsAudio(result.message, "en") : null;
  res.json({
    ...result,
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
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
  const tts = reqOutputMode !== "text" ? await voice.generateTtsAudio(safeReply, replyLang) : null;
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
    voice_name: tts?.voiceName || voice.getConfiguredVoiceName(),
    tts_source: reqOutputMode === "text" ? "none" : tts?.source || "browser",
    tts_latency_ms: tts?.latencyMs ?? 0,
    tts_fallback: reqOutputMode !== "text" && !tts,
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
    if (origin && !isOriginAllowed(origin, req.headers.host)) {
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
    if (origin && !isOriginAllowed(origin, req.headers.host)) {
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
  let turnTtsDecision: "undecided" | "gemini" | "browser_fallback" =
    outputMode === "text" ? "browser_fallback" : "undecided";
  let lastTurnTtsSource: "gemini" | "elevenlabs" | "browser" | "none" =
    outputMode === "text" ? "none" : "gemini";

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
        let switchTts: Awaited<ReturnType<typeof voice.generateTtsAudio>> = null;
        if (shouldSpeakSwitch && notice.announcement) {
          try {
            switchTts = await voice.generateTtsAudio(notice.announcement, chunk.language || language);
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
          active_key: notice.active_key || chunk.active_key || null,
          audio_base64: switchTts ? switchTts.audio.toString("base64") : null,
          audio_mime: switchTts?.mimeType || null,
          tts_source: switchTts?.source || (shouldSpeakSwitch ? "browser" : "none"),
          voice_name: switchTts?.voiceName || voice.getConfiguredVoiceName(),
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

      if (sent) collectedReply.push(sent);
      if (chunk.open_url) lastOpenUrl = chunk.open_url;

      const sentiment = chunk.sentiment || "neutral";
      const action = chunk.action || "chat";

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
      const ttsPromise = sent && wantAudio ? voice.generateTtsSegments(sent, chunk.language) : Promise.resolve([]);

      emitChain = emitChain.then(async () => {
        let audioSegments = wantAudio && turnTtsDecision !== "browser_fallback" ? await ttsPromise : [];
        if (signal.aborted) return;

        if (wantAudio && turnTtsDecision === "gemini" && audioSegments.length === 0 && sent) {
          audioSegments = await voice.generateTtsSegments(sent, chunk.language);
          if (signal.aborted) return;
        }

        if (wantAudio && turnTtsDecision === "undecided" && sent) {
          turnTtsDecision = audioSegments.length > 0 ? "gemini" : "browser_fallback";
        }
        if (turnTtsDecision === "browser_fallback") {
          audioSegments = [];
        }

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

        const activeVoiceName = audioSegments[0]?.voiceName || voice.getConfiguredVoiceName();
        if (audioSegments.length) {
          lastTurnTtsSource = audioSegments[0]?.source || "gemini";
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
              voice_name: seg.voiceName || activeVoiceName,
              tts_source: seg.source || "gemini",
              tts_latency_ms: seg.latencyMs ?? ttsElapsed,
              tts_cached: Boolean(seg.cached),
              tts_fallback: false,
              sentiment,
              action,
              output_mode: outputMode,
              language: chunk.language || null,
              active_key: chunk.active_key || null,
              extracted_text: idx === 0 ? chunk.extracted_text || null : null,
              vision_mode: idx === 0 ? chunk.vision_mode || null : null,
              open_url: idx === 0 ? chunk.open_url || null : null,
              native_url: idx === 0 ? chunk.native_url || null : null,
              file_created: idx === 0 ? chunk.file_created || null : null,
              latency: idx === 0 ? firstLat : undefined,
            });
          });
        } else {
          const midReplyBlocked = wantAudio && turnTtsDecision === "gemini";
          if (wantAudio && turnTtsDecision === "browser_fallback") {
            lastTurnTtsSource = "browser";
          }
          manager.sendJson(ws, {
            type: "response",
            request_id: requestId,
            text: sent,
            text_already_shown: Boolean(sent),
            is_first_sentence: isFirst,
            suppress_audio: !wantAudio || midReplyBlocked,
            tts_mid_failure: midReplyBlocked,
            tts_fallback: wantAudio && turnTtsDecision === "browser_fallback",
            tts_source: !wantAudio ? "none" : midReplyBlocked ? "gemini" : "browser",
            tts_latency_ms: ttsElapsed,
            voice_name: activeVoiceName,
            output_mode: outputMode,
            sentiment,
            action,
            language: chunk.language || null,
            active_key: chunk.active_key || null,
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
          })
        : null;

      manager.currentState = "idle";
      manager.sendJson(ws, {
        type: "stream_done",
        request_id: requestId,
        done: true,
        has_reply: collectedReply.length > 0,
        active_key: keyManager.getPublicStatus().activeLabel,
        latency: turnLatency,
        voice_name: voice.getConfiguredVoiceName(),
        tts_source: lastTurnTtsSource,
        tts_first_ms: ttsFirstMs,
        tts_fallback: turnTtsDecision === "browser_fallback" && outputMode !== "text",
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
      manager.connect(ws, authClaims.trustLevel);
      manager.sendJson(ws, {
        type: "auth_ok",
        role: authClaims.role,
        trust_level: authClaims.trustLevel,
        session_id: authClaims.sessionId,
      });
      manager.sendJson(ws, {
        type: "context_update",
        location: contextManager.getResolvedLocation(),
        debug: contextManager.getDebugInfo(),
      });
      return;
    }

    if (isPanicLocked() || (authClaims.exp && Date.now() > authClaims.exp * 1000)) {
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
      const tts = wsOutputMode !== "text" ? await voice.generateTtsAudio(announcement, "en") : null;
      manager.sendJson(ws, {
        type: "call_status",
        status: "connected",
        call_type: callType,
        text: announcement,
        audio_base64: tts ? tts.audio.toString("base64") : null,
        audio_mime: tts?.mimeType || null,
        sentiment: "joy",
      });
    } else if (msgType === "end_call") {
      const farewell = "Goodbye Sir. Call ended.";
      manager.currentState = "idle";
      const tts = wsOutputMode !== "text" ? await voice.generateTtsAudio(farewell, "en") : null;
      manager.sendJson(ws, {
        type: "call_status",
        status: "ended",
        text: farewell,
        audio_base64: tts ? tts.audio.toString("base64") : null,
        audio_mime: tts?.mimeType || null,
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
      const tts = await voice.generateTtsAudio(testPhrase, "en");
      manager.sendJson(ws, {
        type: tts ? "audio_sentence" : "response",
        is_test_audio: true,
        text: testPhrase,
        audio_base64: tts ? tts.audio.toString("base64") : null,
        audio_mime: tts?.mimeType || null,
        voice_name: tts?.voiceName || voice.getConfiguredVoiceName(),
        tts_source: tts?.source || "browser",
        tts_latency_ms: tts?.latencyMs ?? 0,
        tts_fallback: !tts,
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
      manager.currentState = "idle";
      manager.sendJson(ws, {
        type: pre?.audio ? "audio_sentence" : "response",
        text: greeting,
        audio_base64: pre?.audio ? pre.audio.toString("base64") : null,
        audio_mime: pre?.mimeType || null,
        voice_name: pre?.voiceName || voice.getConfiguredVoiceName(),
        tts_source: turnMode === "text" ? "none" : pre?.source || "browser",
        tts_latency_ms: pre?.latencyMs ?? 0,
        tts_cached: Boolean(pre?.cached),
        tts_fallback: turnMode !== "text" && !pre?.audio,
        suppress_audio: turnMode === "text",
        output_mode: turnMode,
        sentiment: "neutral",
        action: "intro",
      });
    } else if (msgType === "set_voice_name") {
      if (!isOwner) return;
      const nextVoice = voice.setConfiguredVoiceName(String(payload.voiceName || payload.voice || ""));
      memory.remember("__jarvis_voice_name", nextVoice, "system");
      manager.broadcast({ type: "voice_config", voiceName: nextVoice }, false);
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
    if (isPanicLocked() || (authClaims?.exp && Date.now() > authClaims.exp * 1000)) {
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

    if (isPanicLocked()) {
      ws.close(4401, "Panic Lock active");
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

async function announceReminder(text: string, sentiment: string): Promise<void> {
  if (isPanicLocked()) return;
  const pref = jarvisAI.getPreferredLanguage();
  const tts = await voice.generateTtsAudio(text, pref || "en");
  const b64 = tts ? tts.audio.toString("base64") : null;
  manager.setState("speaking", sentiment, text);
  manager.broadcast({ type: "reminder", text, audio_base64: b64, audio_mime: tts?.mimeType || null, sentiment }, true);
}

setInterval(async () => {
  try {
    if (isPanicLocked()) return;
    const buckets = memory.getUpcomingAndDueReminders();
    for (const item of buckets.pre_30) {
      memory.markTodoPreReminded30(item.id);
      const mins = Math.round(item.mins_left || 30);
      const readable = tools.formatDueReadable(item.due_time);
      await announceReminder(`Sir, reminder: in ${mins} minutes you have ${item.task} (${readable}).`, "neutral");
    }
    for (const item of buckets.pre_5) {
      memory.markTodoPreReminded5(item.id);
      const mins = Math.round(item.mins_left || 5);
      const readable = tools.formatDueReadable(item.due_time);
      await announceReminder(`Sir, 5 minute alert: ${item.task} starts in ${mins} minutes (${readable}).`, "neutral");
    }
    for (const item of buckets.due_now) {
      memory.markTodoReminded(item.id, item.recurrence || "once", item.due_time);
      await announceReminder(`Sir, it is time for your scheduled task: ${item.task}.`, "joy");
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
  const secStartup = verifyStartupSecrets();
  const recalledVoice = memory.recall("__jarvis_voice_name");
  const savedVoice = Array.isArray(recalledVoice)
    ? recalledVoice.find((m) => m.key === "__jarvis_voice_name")?.value
    : recalledVoice?.value;
  if (savedVoice) {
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

void startServer();
