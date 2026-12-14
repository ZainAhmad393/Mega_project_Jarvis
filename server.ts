import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express, { Request, Response, NextFunction } from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import { WebSocketServer, WebSocket } from "ws";
import dotenv from "dotenv";

import { db } from "./src/db/database.js";
import { logger } from "./src/core/logger.js";
import { asyncHandler, globalErrorHandler, ValidationError } from "./src/core/errors.js";
import { rateLimitMiddleware, SlidingWindowLimiter } from "./src/core/rateLimiter.js";
import { contextManager, isKnownLocationCity } from "./src/core/contextManager.js";
import { latencyTracker } from "./src/core/latencyTracker.js";
import { getActiveTimezone, getGreetingByHour, getZonedParts } from "./src/core/time.js";
import { normalizeLanguagePreference } from "./src/core/language.js";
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

const JARVIS_PIN = (process.env.JARVIS_PIN || "").trim();
const AUTH_KEY = crypto
  .createHash("sha256")
  .update(process.env.AUTH_SECRET || crypto.randomBytes(32).toString("hex"))
  .digest();
const loginLimiter = new SlidingWindowLimiter({ windowMs: 60_000, max: 5, keyPrefix: "login" });

function getTimeAwareGreeting(): string {
  const loc = contextManager.getResolvedLocation();
  const z = getZonedParts(loc.timezone);
  const g = getGreetingByHour(z.hour);
  const placeClause = isKnownLocationCity(loc.city) ? ` in ${loc.city}` : "";
  const variants = [
    `${g}, Sir. Jarvis is online and ready${placeClause}. How may I assist you?`,
    `${g}, Sir. It is ${z.localTime} ${z.tzAbbrev}${placeClause} — all systems are operational.`,
    `${g}, Sir. Jarvis at your service. What can I handle for you?`,
  ];
  return variants[Math.floor(Math.random() * variants.length)];
}

function extractClientIp(req: http.IncomingMessage | Request): string | null {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim();
  }
  const xri = req.headers["x-real-ip"];
  if (typeof xri === "string" && xri.trim()) {
    return xri.trim();
  }
  return req.socket?.remoteAddress || null;
}

function makeAuthToken(): string {
  const exp = String(Math.floor(Date.now() / 1000) + 30 * 24 * 3600);
  const sig = crypto.createHmac("sha256", AUTH_KEY).update(exp).digest("hex");
  return `${exp}.${sig}`;
}

function verifyAuthToken(token?: string | null): boolean {
  if (!JARVIS_PIN) return true;
  if (!token || !token.includes(".")) return false;
  try {
    const [expStr, sig] = token.split(".", 2);
    if (Number(expStr) < Math.floor(Date.now() / 1000)) return false;
    const expected = crypto.createHmac("sha256", AUTH_KEY).update(expStr).digest("hex");
    if (sig.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

function extractTokenFromRequest(req: Request): string | null {
  const cookieTok = req.cookies?.jarvis_auth;
  if (cookieTok) return String(cookieTok);
  const authHdr = String(req.headers.authorization || "");
  if (authHdr.startsWith("Bearer ")) return authHdr.slice(7).trim();
  return null;
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!verifyAuthToken(extractTokenFromRequest(req))) {
    res.status(401).json({ detail: "Authentication required" });
    return;
  }
  next();
}

class ConnectionManager {
  public activeConnections = new Set<WebSocket>();
  public currentState = "idle";
  public currentSentiment = "neutral";

  connect(ws: WebSocket): void {
    this.activeConnections.add(ws);
    this.sendJson(ws, {
      type: "state",
      state: this.currentState,
      sentiment: this.currentSentiment,
    });
  }

  disconnect(ws: WebSocket): void {
    this.activeConnections.delete(ws);
  }

  sendJson(ws: WebSocket, data: Record<string, any>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  broadcast(data: Record<string, any>): void {
    const payload = JSON.stringify(data);
    for (const conn of Array.from(this.activeConnections)) {
      if (conn.readyState === WebSocket.OPEN) {
        try {
          conn.send(payload);
        } catch {
          this.activeConnections.delete(conn);
        }
      } else {
        this.activeConnections.delete(conn);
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
    this.broadcast(payload);
  }
}

const manager = new ConnectionManager();
virtualLife.onChange((snapshot) => {
  manager.broadcast({ type: "life_update", snapshot });
});
contextManager.onChange((location, debug) => {
  manager.broadcast({
    type: "context_update",
    location,
    debug,
    virtual_life: virtualLife.getSnapshot(),
  });
});
desktopAgentHub.onStatusChange(() => {
  manager.broadcast({
    type: "desktop_status",
    connected: desktopAgentHub.isConnected(),
    agent: desktopAgentHub.getAgentInfo(),
  });
});
proactiveEngine.onAlert(async (alert) => {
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
  manager.broadcast({
    type: "proactive_alert",
    alert,
    title: alert.title,
    text: alert.message,
    audio_base64: audioB64,
    audio_mime: audioMime,
  });
  manager.broadcast({
    type: "alert_state",
    active: true,
    reason: alert.title || "Proactive Monitor Alert",
  });
});
onAgentPlanUpdate((plan) => {
  manager.broadcast({ type: "agent_plan_update", plan });
});
const app = express();
app.set("trust proxy", 1);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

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
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Workspace-Token");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

app.use(express.json({ limit: "15mb" }));
app.use(cookieParser());
app.use("/face", express.static(FACE_DIR));
app.use("/api", apiRateLimiter);

// Auth endpoints
app.get("/api/auth/status", (req: Request, res: Response) => {
  const tok = extractTokenFromRequest(req);
  res.json({ auth_required: Boolean(JARVIS_PIN), authenticated: verifyAuthToken(tok) });
});

app.post("/api/auth/login", (req: Request, res: Response) => {
  if (!JARVIS_PIN) {
    res.json({ authenticated: true, token: "" });
    return;
  }
  const ip = req.ip || "unknown";
  const pin = String(req.body?.pin || "").trim();
  const a = Buffer.from(pin);
  const b = Buffer.from(JARVIS_PIN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const rl = loginLimiter.consume(ip);
    memory.logIssue("login_failed", "auth", "Wrong PIN attempt");
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      res.status(429).json({ detail: "Too many wrong attempts. Please wait a minute." });
      return;
    }
    res.status(401).json({ detail: "Invalid PIN" });
    return;
  }
  loginLimiter.reset(ip);
  const token = makeAuthToken();
  res.cookie("jarvis_auth", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: req.protocol === "https",
    maxAge: 30 * 24 * 3600 * 1000,
  });
  res.json({ authenticated: true, token });
});

app.post("/api/auth/logout", (_req: Request, res: Response) => {
  res.clearCookie("jarvis_auth");
  res.json({ authenticated: false });
});

function buildDashboardPayload(): Record<string, any> {
  const pending = memory.getTodos("pending");
  pending.forEach((t, idx) => {
    t.number = idx + 1;
    t.due_readable = tools.formatDueReadable(t.due_time);
  });
  const completed = memory.getCompletedHistory(30);
  completed.forEach((c) => {
    c.completed_readable = tools.formatDueReadable(c.completed_at);
  });

  return {
    todos: pending,
    completed_tasks: completed,
    task_report_daily: memory.getTaskReport("daily"),
    task_report_weekly: memory.getTaskReport("weekly"),
    contacts: memory.listContacts(),
    memories: memory.recall(),
    skills: memory.getSkills(),
    episodes: memory.getRecentEpisodes(12),
    virtual_life: virtualLife.getSnapshot(),
    key_status: keyManager.getPublicStatus(),
    files: memory.listWorkspaceFiles(),
    pc_env: getPcEnvironmentInfo(),
    desktop_agent: {
      connected: desktopAgentHub.isConnected(),
      agent: desktopAgentHub.getAgentInfo(),
    },
    monitors: memory.listMonitors(),
    patterns: memory.analyzeUserPatterns(),
    agent_plans: memory.listAgentPlanRuns(8),
    whatsapp_cloud_configured: Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID),
    system_report_weekly: memory.getSystemReport("weekly"),
    system_report_monthly: memory.getSystemReport("monthly"),
    user_mood: jarvisAI.getLastUserMood(),
    chat_history: memory.getRecentChatMessages(30),
    location_context: contextManager.getResolvedLocation(),
    time_debug: contextManager.getDebugInfo(),
    quota_telemetry: keyManager.getQuotaTelemetry(),
    latency_telemetry: latencyTracker.getTelemetry(),
  };
}

app.get("/api/dashboard", requireAuth, (_req: Request, res: Response) => {
  res.json(buildDashboardPayload());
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
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const clientIp = extractClientIp(req);
    const location = await contextManager.updateClientContext({
      timezone: typeof body.timezone === "string" ? body.timezone : null,
      lat: body.lat ?? null,
      lon: body.lon ?? null,
      accuracy: body.accuracy ?? null,
      city: typeof body.city === "string" ? body.city : null,
      country: typeof body.country === "string" ? body.country : null,
      utcOffsetMinutes: typeof body.utcOffsetMinutes === "number" ? body.utcOffsetMinutes : null,
      locale: typeof body.locale === "string" ? body.locale : null,
      permissionDenied: typeof body.permissionDenied === "boolean" ? body.permissionDenied : undefined,
      permissionState:
        body.permissionState === "granted" || body.permissionState === "denied" || body.permissionState === "prompt"
          ? body.permissionState
          : undefined,
      geoError: typeof body.geoError === "string" ? body.geoError : null,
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
  asyncHandler(async (req: Request, res: Response) => {
    const city = String(req.body?.city || "").trim();
    if (!city) {
      throw new ValidationError("City name is required.");
    }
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

// Phase 6: Real-Time HUD Telemetry, 10-min Cached Geo/Weather & Memory Vault CRUD
app.get("/api/hud/telemetry", requireAuth, (_req: Request, res: Response) => {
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
  });
});

app.get(
  "/api/hud/weather",
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const rawCity = String(req.query.city || "").trim();
    const wx = await tools.getWeather(rawCity);
    res.json({
      ...wx,
      location_context: contextManager.getResolvedLocation(),
    });
  })
);

app.get("/api/memories", requireAuth, (_req: Request, res: Response) => {
  res.json({ memories: memory.recall() });
});

app.post("/api/memories", requireAuth, (req: Request, res: Response) => {
  const key = String(req.body?.key || "").trim();
  const value = String(req.body?.value || "").trim();
  const category = String(req.body?.category || "personal").trim() || "personal";
  if (!key || !value) {
    res.status(400).json({ detail: "Both memory key and value are required." });
    return;
  }
  const fact = memory.remember(key, value, category);
  res.json({ status: "saved", fact, memories: memory.recall() });
});

app.delete("/api/memories/:key", requireAuth, (req: Request, res: Response) => {
  const deleted = memory.forgetMemory(String(req.params.key || ""));
  res.json({ deleted, memories: memory.recall() });
});

app.post("/api/memories/clear", requireAuth, (_req: Request, res: Response) => {
  const cleared = memory.clearMemories();
  res.json({ cleared, memories: [] });
});

app.get("/api/tools", requireAuth, (_req: Request, res: Response) => {
  res.json({ tools: tools.toolRegistry.listManifest() });
});

app.get(
  "/api/memory/search",
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const q = String(req.query.q || "").trim();
    const limit = Math.min(20, Math.max(1, Number(req.query.limit || 5)));
    if (!q) {
      throw new ValidationError("Query parameter 'q' is required.");
    }
    const matches = await memory.searchSemanticMemory(q, limit);
    res.json({ query: q, count: matches.length, matches });
  })
);

// Multi-Key Selector, Auto-Discovery & Quota Telemetry API (never exposes raw secrets)
app.get("/api/keys", requireAuth, (_req: Request, res: Response) => {
  res.json({
    ...keyManager.getPublicStatus(),
    quota_telemetry: keyManager.getQuotaTelemetry(),
  });
});

app.get("/api/quota", requireAuth, (_req: Request, res: Response) => {
  res.json(keyManager.getQuotaTelemetry());
});

app.get("/api/latency", requireAuth, (_req: Request, res: Response) => {
  res.json(latencyTracker.getTelemetry());
});

app.post("/api/quota/flush-learn", requireAuth, asyncHandler(async (_req: Request, res: Response) => {
  const savedCount = await jarvisAI.flushLearnBatch();
  res.json({
    status: "ok",
    saved_facts: savedCount,
    quota_telemetry: keyManager.getQuotaTelemetry(),
  });
}));

app.post("/api/keys/select", requireAuth, (req: Request, res: Response) => {
  const id = String(req.body?.id || "auto").trim();
  const result = keyManager.setSelectedKey(id);
  res.json(result);
});

app.post("/api/keys/probe", requireAuth, async (_req: Request, res: Response) => {
  const result = await keyManager.probeAndSelectBestFreeKey();
  res.json(result);
});

// Virtual Life API
app.get("/api/life", requireAuth, (_req: Request, res: Response) => {
  res.json(virtualLife.getSnapshot());
});

app.post("/api/life/action", requireAuth, async (req: Request, res: Response) => {
  const action = String(req.body?.action || "refresh");
  const topic = req.body?.topic ? String(req.body.topic) : undefined;
  const result = await virtualLife.performAction(action, topic);
  res.json(result);
});

// Live Skill Management API
app.get("/api/skills", requireAuth, (_req: Request, res: Response) => {
  res.json({ skills: memory.getSkills() });
});

app.post("/api/skills", requireAuth, (req: Request, res: Response) => {
  const name = String(req.body?.name || "").trim();
  const triggerPhrase = String(req.body?.trigger_phrase || req.body?.triggerPhrase || "").trim();
  const instructions = String(req.body?.instructions || "").trim();
  if (!name || !triggerPhrase || !instructions) {
    res.status(400).json({ detail: "Skill name, trigger phrase, and instructions are required." });
    return;
  }
  const skill = memory.learnSkill(name, triggerPhrase, instructions);
  memory.logEpisode(`Configured live skill '${skill.name}' (${skill.trigger_phrase}).`, 1);
  res.json({ status: "saved", skill, skills: memory.getSkills() });
});

app.delete("/api/skills/:name", requireAuth, (req: Request, res: Response) => {
  const deleted = memory.deleteSkill(String(req.params.name || ""));
  res.json({ deleted, skills: memory.getSkills() });
});

app.post("/api/skills/auto-learn", requireAuth, aiRateLimiter, asyncHandler(async (_req: Request, res: Response) => {
  const result = await virtualLife.autoLearnNewSkill();
  res.json({ ...result, skills: memory.getSkills() });
}));

// Enterprise Workspace Documents & Excel Automation Vault
app.get("/api/files", requireAuth, (_req: Request, res: Response) => {
  res.json({ files: memory.listWorkspaceFiles(), pc_env: getPcEnvironmentInfo() });
});

app.post("/api/files/excel", requireAuth, async (req: Request, res: Response) => {
  try {
    const preset = String(req.body?.preset || "").trim().toLowerCase();
    let filename = String(req.body?.filename || "").trim();
    let sheet_name = req.body?.sheet_name ? String(req.body.sheet_name) : undefined;
    let title = req.body?.title ? String(req.body.title) : undefined;
    let headers: any = req.body?.headers;
    let rows: any = req.body?.rows;

    if (preset === "tasks") {
      const z = getZonedParts(getActiveTimezone());
      const loc = contextManager.getResolvedLocation();
      const cityLabel = isKnownLocationCity(loc.city) ? ` (${loc.city})` : "";
      filename = filename || "Jarvis_Schedule_Report";
      sheet_name = sheet_name || "Schedule";
      title = title || `J.A.R.V.I.S Schedule & Tasks Report${cityLabel}`;
      headers = ["Status", "Task", `Due / Completed (${z.tzAbbrev})`, "Recurrence"];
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
      if (!rows.length) rows = [["Info", "No scheduled tasks logged yet", z.tzAbbrev, "once"]];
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
      folder: req.body?.folder || "documents",
    });
    res.json({ ...result, files: memory.listWorkspaceFiles() });
  } catch (err) {
    res.status(500).json({ detail: `Failed to create Excel file: ${String(err)}` });
  }
});

app.get("/api/files/:id/download", requireAuth, (req: Request, res: Response) => {
  const file = memory.getWorkspaceFile(String(req.params.id || ""));
  if (!file) {
    res.status(404).json({ detail: "File not found" });
    return;
  }
  const safeName = file.filename.replace(/[^\w.\- ]+/g, "_");
  res.setHeader("Content-Type", file.mime_type);
  res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
  res.setHeader("Content-Length", String(file.buffer.length));
  res.send(file.buffer);
});

app.delete("/api/files/:id", requireAuth, (req: Request, res: Response) => {
  const deleted = memory.deleteWorkspaceFile(String(req.params.id || ""));
  res.json({ deleted, files: memory.listWorkspaceFiles() });
});

// Multimodal Vision & Screen Awareness endpoint (camera, screen share, pasted/uploaded image, or live PC screenshot)
app.post("/api/vision/analyze", requireAuth, aiRateLimiter, asyncHandler(async (req: Request, res: Response) => {
  const imageBase64 = String(req.body?.image_base64 || "");
  const source = String(req.body?.source || "browser").toLowerCase();
  const mode = String(req.body?.mode || "auto").toLowerCase() as VisionMode;
  const prompt = String(req.body?.prompt || "What do you see in this image?").trim();
  const rawLang = req.body?.language;
  const language = rawLang ? normalizeLanguagePreference(rawLang) : null;
  const effectiveLang = language === "auto" ? null : language;
  const wantTts = req.body?.tts !== false;

  if (!imageBase64 && source === "pc_screenshot") {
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

  memory.saveChatMessage("user", `[Vision:${result.detectedMode}] ${prompt}`);
  memory.saveChatMessage("assistant", result.reply);
  memory.logEpisode(`Vision (${result.detectedMode}): ${result.reply.slice(0, 120)}`, 1);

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

app.post("/api/chat/clear", requireAuth, (_req: Request, res: Response) => {
  memory.clearChatMessages();
  jarvisAI.reset();
  res.json({ status: "cleared" });
});

app.post("/api/voice/note", requireAuth, aiRateLimiter, upload.single("file"), asyncHandler(async (req: Request, res: Response) => {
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

app.post("/api/todos", requireAuth, (req: Request, res: Response) => {
  const task = String(req.body?.task || "").trim();
  if (!task) {
    res.status(400).json({ detail: "Task cannot be empty" });
    return;
  }
  const result = tools.addTodo(
    task,
    req.body?.due_time ?? null,
    req.body?.recurrence || "once",
    req.body?.remind_before_mins ?? 30
  );
  res.json(result);
});

app.post("/api/todos/:todo_id/complete", requireAuth, (req: Request, res: Response) => {
  const todoId = Number(req.params.todo_id);
  res.json(tools.completeTodo({ todo_id: todoId }));
});

app.delete("/api/todos/:todo_id", requireAuth, (req: Request, res: Response) => {
  const todoId = Number(req.params.todo_id);
  res.json({ deleted: memory.deleteTodo(todoId) });
});

app.post("/api/contacts", requireAuth, (req: Request, res: Response) => {
  const name = String(req.body?.name || "").trim();
  if (!name) {
    res.status(400).json({ detail: "Contact name required" });
    return;
  }
  res.json(
    tools.saveContact({
      name,
      phone: req.body?.phone || "",
      email: req.body?.email || "",
      instagram: req.body?.instagram || "",
      facebook: req.body?.facebook || "",
      tiktok: req.body?.tiktok || "",
      twitter: req.body?.twitter || "",
      linkedin: req.body?.linkedin || "",
      notes: req.body?.notes || "",
    })
  );
});

app.put("/api/contacts/:contact_key", requireAuth, (req: Request, res: Response) => {
  const updated = memory.updateContactByKey(String(req.params.contact_key), req.body || {});
  if (!updated) {
    res.status(404).json({ detail: "Contact not found" });
    return;
  }
  res.json({ status: "updated", contact: updated });
});

app.delete("/api/contacts/:contact_key", requireAuth, (req: Request, res: Response) => {
  res.json({ deleted: memory.deleteContact(String(req.params.contact_key)) });
});

app.post("/api/contacts/import", requireAuth, upload.single("file"), (req: Request, res: Response) => {
  if (!req.file || !req.file.buffer?.length) {
    res.status(400).json({ detail: "Empty VCF file" });
    return;
  }
  const text = req.file.buffer.toString("utf-8");
  const count = tools.importVcfContacts(text);
  res.json({ imported: count, message: `Imported ${count} contacts successfully.` });
});

app.post("/api/issues/:issue_id/resolve", requireAuth, (req: Request, res: Response) => {
  res.json({ resolved: memory.resolveIssue(Number(req.params.issue_id)) });
});

app.post("/api/issues/clear", requireAuth, (_req: Request, res: Response) => {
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

app.get("/", (_req: Request, res: Response) => {
  const indexFile = path.join(FACE_DIR, "index.html");
  if (fs.existsSync(indexFile)) {
    res.sendFile(indexFile);
    return;
  }
  res.json({ message: "Jarvis Backend running. Access /face/index.html" });
});

app.get("/api/health", (_req: Request, res: Response) => {
  res.json({
    status: "healthy",
    state: manager.currentState,
    sentiment: manager.currentSentiment,
    clients: manager.activeConnections.size,
    db: db.getMode(),
    pgvector: db.hasPgVector(),
    tools_count: tools.toolRegistry.getAll().length,
    live_voice_available: Boolean(keyManager.getActiveGeminiKey()),
    live_model: "gemini-4-live",
    desktop_agent_connected: desktopAgentHub.isConnected(),
    desktop_agent_device: desktopAgentHub.getAgentInfo()?.deviceName || null,
  });
});

const ALLOWED_DESKTOP_ACTIONS = new Set<DesktopCommandType>([
  "get_system_info", "open_app", "close_app", "list_dir", "search_files",
  "create_file", "move_file", "write_documents", "run_shell",
  "set_volume", "set_brightness", "screenshot", "clipboard_get",
  "clipboard_set", "gui_automate",
]);

app.get("/api/desktop/status", requireAuth, (_req: Request, res: Response) => {
  const pending = memory.getLatestPendingAction();
  res.json({
    connected: desktopAgentHub.isConnected(),
    agent: desktopAgentHub.getAgentInfo(),
    audit: desktopAgentHub.getAuditLog(40),
    pending_desktop_action: pending?.action_type === "desktop_command" ? pending : null,
    connect_token: desktopAgentHub.getExpectedAgentToken(),
    using_env_token: desktopAgentHub.isUsingEnvToken(),
  });
});

app.get("/api/desktop/audit", requireAuth, (_req: Request, res: Response) => {
  res.json({ audit: desktopAgentHub.getAuditLog(60) });
});

app.post("/api/desktop/command", requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const action = String(req.body?.action || "").trim() as DesktopCommandType;
  if (!ALLOWED_DESKTOP_ACTIONS.has(action)) {
    throw new ValidationError(`Unsupported desktop action: ${action}`);
  }
  const payload = req.body?.payload && typeof req.body.payload === "object" ? req.body.payload : {};
  const confirmed = Boolean(req.body?.confirmed);
  const result = await desktopAgentHub.executeAction(action, payload, { confirmed, source: "user" });
  res.json(result);
}));

app.post("/api/desktop/confirm", requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const actionId = Number(req.body?.action_id);
  const confirm = Boolean(req.body?.confirm);
  if (!Number.isFinite(actionId)) {
    throw new ValidationError("Valid action_id is required");
  }
  const wsTok = extractWorkspaceToken(req);
  const result = await tools.executePendingAction(actionId, confirm, false, wsTok);
  res.json(result);
}));

function extractWorkspaceToken(req: Request): string | null {
  const hdr = String(req.headers["x-workspace-token"] || "").trim();
  if (hdr) return hdr;
  return getActiveWorkspaceToken();
}

// Phase 5: Google Workspace Config & Client-Side OAuth Token Proxy Endpoints
app.get("/api/workspace/config", (_req: Request, res: Response) => {
  const cfg = getPublicFirebaseWorkspaceConfig();
  if (!cfg) {
    res.status(404).json({ detail: "Workspace OAuth configuration not found." });
    return;
  }
  res.json(cfg);
});

app.get("/api/workspace/calendar", requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const tok = extractWorkspaceToken(req);
  const days = Number(req.query.days || 7);
  const q = req.query.q ? String(req.query.q) : undefined;
  const out = await workspaceService.listCalendarEvents(tok, { daysAhead: days, query: q, maxResults: 15 });
  res.json(out);
}));

app.post("/api/workspace/calendar", requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const tok = extractWorkspaceToken(req);
  const confirmed = Boolean(req.body?.confirmed);
  const summary = String(req.body?.summary || "").trim();
  const startIso = String(req.body?.start_iso || "").trim();
  const endIso = String(req.body?.end_iso || "").trim();
  if (!summary || !startIso) {
    throw new ValidationError("Event summary and start_iso are required.");
  }
  if (!confirmed) {
    res.status(409).json({
      status: "confirmation_required",
      detail: `Confirm creation of '${summary}' before writing to Google Calendar.`,
    });
    return;
  }
  const endComputed = endIso || new Date(new Date(startIso).getTime() + 60 * 60_000).toISOString();
  const out = await workspaceService.executeCreateCalendarEvent(
    tok,
    {
      summary,
      start_iso: startIso,
      end_iso: endComputed,
      description: req.body?.description ? String(req.body.description) : undefined,
      location: req.body?.location ? String(req.body.location) : undefined,
    },
    true
  );
  res.json(out);
}));

app.delete("/api/workspace/calendar/:eventId", requireAuth, asyncHandler(async (req: Request, res: Response) => {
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

app.get("/api/workspace/gmail", requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const tok = extractWorkspaceToken(req);
  const q = req.query.q ? String(req.query.q) : undefined;
  const maxResults = Number(req.query.max || 6);
  const out = await workspaceService.listAndSummarizeGmail(tok, { query: q, maxResults, summarize: true });
  res.json(out);
}));

app.get("/api/workspace/drive", requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const tok = extractWorkspaceToken(req);
  const q = req.query.q ? String(req.query.q) : undefined;
  const fileId = req.query.fileId ? String(req.query.fileId) : undefined;
  const out = await workspaceService.searchDriveFiles(tok, { query: q, fileIdToRead: fileId, maxResults: 12 });
  res.json(out);
}));

// Phase 5: Proactive Watchers / Monitors, Insights, Briefing & Multi-Step Agent Planner
app.get("/api/monitors", requireAuth, (_req: Request, res: Response) => {
  res.json({ monitors: memory.listMonitors() });
});

app.post("/api/monitors", requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const target = String(req.body?.target || "").trim();
  const label = String(req.body?.label || target).trim();
  const kindRaw = String(req.body?.kind || "news").toLowerCase();
  const kind: "url" | "news" | "weather" | "schedule" =
    kindRaw === "url" || kindRaw === "weather" || kindRaw === "schedule" ? kindRaw : "news";
  if (!target) {
    throw new ValidationError("Monitor target is required.");
  }
  const created = memory.addMonitor({
    label,
    kind,
    target,
    condition: req.body?.condition ? String(req.body.condition) : "",
    interval_mins: req.body?.interval_mins ? Number(req.body.interval_mins) : 30,
  });
  const checked = await proactiveEngine.checkMonitorRule(created.id);
  res.json({ ...checked, monitors: memory.listMonitors() });
}));

app.post("/api/monitors/:id/check", requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const result = await proactiveEngine.checkMonitorRule(id);
  res.json({ ...result, monitors: memory.listMonitors() });
}));

app.delete("/api/monitors/:id", requireAuth, (req: Request, res: Response) => {
  const deleted = memory.deleteMonitor(Number(req.params.id));
  res.json({ deleted, monitors: memory.listMonitors() });
});

app.get("/api/proactive/insights", requireAuth, (_req: Request, res: Response) => {
  res.json({
    patterns: memory.analyzeUserPatterns(),
    monitors: memory.listMonitors(),
    agent_plans: memory.listAgentPlanRuns(8),
  });
});

app.post("/api/proactive/briefing", requireAuth, aiRateLimiter, asyncHandler(async (req: Request, res: Response) => {
  const wsTok = extractWorkspaceToken(req);
  const brief = await proactiveEngine.generateProactiveBriefing({
    city: req.body?.city ? String(req.body.city) : undefined,
    newsTopic: req.body?.news_topic ? String(req.body.news_topic) : undefined,
    workspaceToken: wsTok,
  });
  const tts = req.body?.tts !== false ? await voice.generateTtsAudio(brief.message, req.body?.language || "en") : null;
  res.json({
    ...brief,
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
  });
}));

app.get("/api/agent/plans", requireAuth, (_req: Request, res: Response) => {
  res.json({ plans: memory.listAgentPlanRuns(12) });
});

app.post("/api/agent/plan", requireAuth, aiRateLimiter, asyncHandler(async (req: Request, res: Response) => {
  const goal = String(req.body?.goal || "").trim();
  if (!goal) {
    throw new ValidationError("A goal description is required for multi-step planning.");
  }
  const ua = String(req.headers["user-agent"] || "");
  const isMobile = /android|iphone|ipad|ipod|mobile/i.test(ua);
  const wsTok = extractWorkspaceToken(req);
  const result = await runAgentPlan(goal, { isMobile, workspaceToken: wsTok });
  const tts = req.body?.tts !== false && result.message ? await voice.generateTtsAudio(result.message, "en") : null;
  res.json({
    ...result,
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
  });
}));

app.post("/api/chat", requireAuth, aiRateLimiter, asyncHandler(async (req: Request, res: Response) => {
  const userMsg = String(req.body?.message || "").trim();
  if (!userMsg) {
    throw new ValidationError("Empty message");
  }
  const ua = String(req.headers["user-agent"] || "");
  const isMobile = /android|iphone|ipad|ipod|mobile/i.test(ua);
  const wsTok = extractWorkspaceToken(req);
  manager.setState("thinking");
  const reqLang = req.body?.language ? normalizeLanguagePreference(req.body.language) : undefined;
  const { reply, sentiment, language: replyLang, system_notice } = await jarvisAI.process(userMsg, { isMobile, workspaceToken: wsTok }, reqLang);
  if (!reply && system_notice) {
    manager.setState("idle");
    const statusCode = system_notice.kind === "rate_limit" ? 429 : 503;
    res.status(statusCode).json({ reply: "", sentiment: "neutral", language: replyLang, system_notice, error: system_notice.text });
    return;
  }
  const safeReply = reply || "Done, Sir.";
  manager.setState("speaking", sentiment, safeReply);
  const tts = await voice.generateTtsAudio(safeReply, replyLang);
  const audioBase64 = tts ? tts.audio.toString("base64") : null;
  manager.setState("idle");
  res.json({ reply: safeReply, sentiment, language: replyLang, system_notice: system_notice || null, audio_base64: audioBase64, audio_mime: tts?.mimeType || null });
}));

app.use("/api", globalErrorHandler);

// ------------------------------------------------------------------ WebSocket + Live Voice + Desktop Agent + Reminder Loop
const httpServer = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const wssLive = new WebSocketServer({ noServer: true });
const wssAgent = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", (req, socket, head) => {
  const pathname = new URL(req.url || "/", "http://localhost").pathname;
  if (pathname === "/ws") {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  } else if (pathname === "/ws/live") {
    wssLive.handleUpgrade(req, socket, head, (ws) => {
      wssLive.emit("connection", ws, req);
    });
  } else if (pathname === "/ws/agent") {
    wssAgent.handleUpgrade(req, socket, head, (ws) => {
      wssAgent.emit("connection", ws, req);
    });
  } else {
    socket.destroy();
  }
});

function parseCookiesHeader(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = decodeURIComponent(part.slice(idx + 1).trim());
    out[k] = v;
  }
  return out;
}

async function processUserMessage(
  ws: WebSocket,
  userText: string,
  requestId: string,
  language: string | null,
  imageBase64: string | null,
  signal: AbortSignal,
  isMobile: boolean,
  workspaceToken?: string | null,
  announceKeySwitches: boolean = false
): Promise<void> {
  const turnStart = performance.now();
  manager.setState("thinking", null, userText);
  memory.saveChatMessage("user", userText || "[camera image]");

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

  // Ordered TTS pipeline: start TTS synthesis immediately per streamed sentence while
  // continuing to read subsequent sentences from the LLM, emitting audio strictly in order.
  let emitChain: Promise<void> = Promise.resolve();

  try {
    const stream = jarvisAI.processStream(userText, language, imageBase64, signal, { isMobile, workspaceToken });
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
          notice.kind === "key_switch" && announceKeySwitches && Boolean(notice.announcement);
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

      // Send response text immediately so chat & subtitles display without waiting for TTS synthesis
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

      const ttsStarted = performance.now();
      const ttsPromise = sent ? voice.generateTtsSegments(sent, chunk.language) : Promise.resolve([]);

      emitChain = emitChain.then(async () => {
        const audioSegments = await ttsPromise;
        const ttsElapsed = Math.round((performance.now() - ttsStarted) * 10) / 10;
        if (sent) {
          ttsTotalMs += ttsElapsed;
          if (isFirst) {
            ttsFirstMs = ttsElapsed;
            if (ttsElapsed < 25 && audioSegments.length > 0) cachedTtsUsed = true;
          }
        }
        if (signal.aborted) return;

        if (!firstAudioSent) {
          firstAudioSent = true;
          serverTtfaMs = Math.round((performance.now() - turnStart) * 10) / 10;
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
              sentiment,
              action,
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
          manager.sendJson(ws, {
            type: "response",
            request_id: requestId,
            text: sent,
            text_already_shown: Boolean(sent),
            is_first_sentence: isFirst,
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
      });
      if (collectedReply.length) {
        memory.saveChatMessage("assistant", collectedReply.join(" "), lastOpenUrl);
        if (userText && !imageBase64) {
          void jarvisAI.autoLearnFromTurn(userText);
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
  const urlObj = new URL(req.url || "/ws", "http://localhost");
  const cookies = parseCookiesHeader(req.headers.cookie);
  const tok = cookies.jarvis_auth || urlObj.searchParams.get("token");
  const ua = String(req.headers["user-agent"] || "");
  const uaMobile = /android|iphone|ipad|ipod|mobile/i.test(ua);

  if (!verifyAuthToken(tok)) {
    ws.close(4401, "Unauthorized");
    return;
  }

  manager.connect(ws);
  const sessionId = crypto.randomUUID();
  const clientIp = extractClientIp(req);
  let wsWorkspaceToken: string | null = null;
  let activeAbort: AbortController | null = null;
  let announceKeySwitches = false;

  manager.sendJson(ws, {
    type: "context_update",
    location: contextManager.getResolvedLocation(),
    debug: contextManager.getDebugInfo(),
  });

  ws.on("message", async (rawData) => {
    const raw = rawData.toString("utf-8");
    let payload: Record<string, any>;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = { type: "user_message", text: raw };
    }

    const msgType = payload.type || "user_message";

    if (msgType === "set_announce_key_switches") {
      announceKeySwitches = Boolean(payload.enabled);
      return;
    }

    if (msgType === "set_workspace_token") {
      wsWorkspaceToken = typeof payload.token === "string" && payload.token.trim() ? payload.token.trim() : null;
      setSessionWorkspaceToken(sessionId, wsWorkspaceToken);
      return;
    }

    if (msgType === "client_context") {
      const location = await contextManager.updateClientContext({
        timezone: typeof payload.timezone === "string" ? payload.timezone : null,
        lat: payload.lat ?? null,
        lon: payload.lon ?? null,
        accuracy: payload.accuracy ?? null,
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
      const wsKey = String(req.socket.remoteAddress || "ws-client");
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
      const language = langVal !== undefined ? normalizeLanguagePreference(langVal) : null;
      const isMobile = typeof payload.is_mobile === "boolean" ? payload.is_mobile : uaMobile;
      void processUserMessage(ws, userText, requestId, language, imageBase64, activeAbort.signal, isMobile, wsWorkspaceToken, announceKeySwitches);
    } else if (msgType === "start_call") {
      const callType = payload.call_type || "video";
      const announcement =
        callType === "video"
          ? "Video call connected, Sir. I am listening."
          : "Audio call connected, Sir. I am listening.";
      manager.currentState = "idle";
      const tts = await voice.generateTtsAudio(announcement, "en");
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
      const tts = await voice.generateTtsAudio(farewell, "en");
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
      const testPhrase = "Audio system online, Sir. Male voice telemetry is optimal.";
      const tts = await voice.generateTtsAudio(testPhrase, "en");
      manager.sendJson(ws, {
        type: tts ? "audio_sentence" : "response",
        text: testPhrase,
        audio_base64: tts ? tts.audio.toString("base64") : null,
        audio_mime: tts?.mimeType || null,
        sentiment: "joy",
      });
    } else if (msgType === "intro_greeting") {
      let greeting = getTimeAwareGreeting();
      const pendingCount = memory.getTodos("pending").length;
      if (pendingCount > 0) {
        greeting += ` You have ${pendingCount} pending ${pendingCount === 1 ? "task" : "tasks"} today.`;
      }
      manager.currentState = "idle";
      manager.sendJson(ws, {
        type: "response",
        text: greeting,
        sentiment: "neutral",
        action: "intro",
      });
    } else if (msgType === "set_language") {
      jarvisAI.setPreferredLanguage(payload.language ?? "auto");
    } else if (msgType === "set_state") {
      manager.setState(payload.state || "idle", payload.sentiment);
    }
  });

  ws.on("close", () => {
    if (activeAbort) activeAbort.abort();
    clearSessionWorkspaceToken(sessionId);
    manager.disconnect(ws);
  });

  ws.on("error", () => {
    if (activeAbort) activeAbort.abort();
    clearSessionWorkspaceToken(sessionId);
    manager.disconnect(ws);
  });
});

wssLive.on("connection", (ws: WebSocket, req: http.IncomingMessage) => {
  const urlObj = new URL(req.url || "/ws/live", "http://localhost");
  const cookies = parseCookiesHeader(req.headers.cookie);
  const tok = cookies.jarvis_auth || urlObj.searchParams.get("token");
  const ua = String(req.headers["user-agent"] || "");
  const uaMobile = /android|iphone|ipad|ipod|mobile/i.test(ua);

  if (!verifyAuthToken(tok)) {
    ws.close(4401, "Unauthorized");
    return;
  }

  const langParam = urlObj.searchParams.get("language");
  const language = langParam ? normalizeLanguagePreference(langParam) : "auto";
  const isMobile = urlObj.searchParams.get("mobile") === "1" || uaMobile;

  const liveClientIp = extractClientIp(req);
  if (liveClientIp) {
    void contextManager.updateClientContext({ clientIp: liveClientIp });
  }

  const liveSession = new LiveVoiceSessionManager(ws, {
    language,
    isMobile,
  });

  void liveSession.connect();

  ws.on("message", (rawData) => {
    liveSession.handleBrowserMessage(rawData.toString("utf-8"));
  });

  ws.on("close", () => {
    liveSession.close();
  });

  ws.on("error", () => {
    liveSession.close();
  });
});

wssAgent.on("connection", (ws: WebSocket, req: http.IncomingMessage) => {
  const urlObj = new URL(req.url || "/ws/agent", "http://localhost");
  const authHdr = String(req.headers.authorization || "");
  const headerTok = authHdr.startsWith("Bearer ") ? authHdr.slice(7).trim() : "";
  const queryTok = urlObj.searchParams.get("token") || "";
  const token = headerTok || queryTok;

  if (!desktopAgentHub.verifyAgentToken(token)) {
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
  const pref = jarvisAI.getPreferredLanguage();
  const tts = await voice.generateTtsAudio(text, pref || "en");
  const b64 = tts ? tts.audio.toString("base64") : null;
  manager.setState("speaking", sentiment, text);
  manager.broadcast({ type: "reminder", text, audio_base64: b64, audio_mime: tts?.mimeType || null, sentiment });
}

setInterval(async () => {
  try {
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
    // Gentle autonomous world discovery tick + Phase 5 proactive monitors/briefing/nudges
    void virtualLife.maybeAutonomousTick();
    void proactiveEngine.tick(manager.activeConnections.size);
  } catch (err) {
    memory.logIssue("scheduler_error", "reminders", String(err));
  }
}, 15_000);

async function startServer(): Promise<void> {
  await db.init();
  memory.hydrateFromDatabase();
  contextManager.hydrateFromMemory();
  virtualLife.hydrateFromDatabase();

  httpServer.listen(PORT, HOST, () => {
    logger.info("server", `JARVIS Node.js server listening on http://${HOST}:${PORT}`, {
      dbMode: db.getMode(),
      pgvector: db.hasPgVector(),
      toolsRegistered: tools.toolRegistry.getAll().length,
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
