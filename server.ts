import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express, { Request, Response, NextFunction } from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import { WebSocketServer, WebSocket } from "ws";
import dotenv from "dotenv";

import { memory } from "./src/memory.js";
import * as tools from "./src/tools.js";
import * as voice from "./src/voiceService.js";
import { jarvisAI } from "./src/aiClient.js";
import { virtualLife } from "./src/virtualLife.js";
import { keyManager } from "./src/keyManager.js";
import { createExcelWorkbook, getPcEnvironmentInfo } from "./src/pcAutomation.js";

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
  .update(process.env.AUTH_SECRET || `jarvis-pin-secret-${JARVIS_PIN}`)
  .digest();
const LOGIN_ATTEMPTS = new Map<string, number[]>();
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 60_000;

const INTRO_GREETINGS = [
  "Good day, Sir. Jarvis is online and ready. How may I assist you?",
  "Hello, Sir. Jarvis at your service. What can I handle for you?",
  "Jarvis online, Sir. All systems are operational.",
  "Standing by for your command, Sir.",
];

function getRandomGreeting(): string {
  return INTRO_GREETINGS[Math.floor(Math.random() * INTRO_GREETINGS.length)];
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

function checkLoginRateLimit(ip: string): boolean {
  const now = Date.now();
  const recent = (LOGIN_ATTEMPTS.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  LOGIN_ATTEMPTS.set(ip, recent);
  return recent.length < LOGIN_MAX_ATTEMPTS;
}

function recordLoginFailure(ip: string): void {
  const list = LOGIN_ATTEMPTS.get(ip) || [];
  list.push(Date.now());
  LOGIN_ATTEMPTS.set(ip, list);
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

app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

app.use(express.json({ limit: "15mb" }));
app.use(cookieParser());
app.use("/face", express.static(FACE_DIR));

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
  if (!checkLoginRateLimit(ip)) {
    res.status(429).json({ detail: "Too many wrong attempts. Please wait a minute." });
    return;
  }
  const pin = String(req.body?.pin || "").trim();
  const a = Buffer.from(pin);
  const b = Buffer.from(JARVIS_PIN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    recordLoginFailure(ip);
    memory.logIssue("login_failed", "auth", "Wrong PIN attempt");
    res.status(401).json({ detail: "Invalid PIN" });
    return;
  }
  LOGIN_ATTEMPTS.delete(ip);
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
    system_report_weekly: memory.getSystemReport("weekly"),
    system_report_monthly: memory.getSystemReport("monthly"),
    chat_history: memory.getRecentChatMessages(30),
  };
}

app.get("/api/dashboard", requireAuth, (_req: Request, res: Response) => {
  res.json(buildDashboardPayload());
});

// Multi-Key Selector & Auto-Discovery API (never exposes raw secrets)
app.get("/api/keys", requireAuth, (_req: Request, res: Response) => {
  res.json(keyManager.getPublicStatus());
});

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

app.post("/api/skills/auto-learn", requireAuth, async (_req: Request, res: Response) => {
  const result = await virtualLife.autoLearnNewSkill();
  res.json({ ...result, skills: memory.getSkills() });
});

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
      filename = filename || "Jarvis_Schedule_Report";
      sheet_name = sheet_name || "Schedule";
      title = title || "J.A.R.V.I.S Islamabad Schedule & Tasks Report";
      headers = ["Status", "Task", "Due / Completed (PKT)", "Recurrence"];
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
      if (!rows.length) rows = [["Info", "No scheduled tasks logged yet", "PKT", "once"]];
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

// Vision HTTP fallback endpoint
app.post("/api/vision/analyze", requireAuth, async (req: Request, res: Response) => {
  const imageBase64 = String(req.body?.image_base64 || "");
  const prompt = String(req.body?.prompt || "What do you see in this image?").trim();
  const language = req.body?.language || null;
  if (!imageBase64) {
    res.status(400).json({ detail: "Image data is required" });
    return;
  }
  const parts: string[] = [];
  let sentiment = "neutral";
  for await (const chunk of jarvisAI.processStream(prompt, language, imageBase64)) {
    if (chunk.sentence) parts.push(chunk.sentence);
    if (chunk.sentiment) sentiment = chunk.sentiment;
  }
  const reply = parts.join(" ") || "I could not analyze that image, Sir.";
  const tts = await voice.generateTtsAudio(reply, language || "en");
  res.json({
    reply,
    sentiment,
    audio_base64: tts ? tts.audio.toString("base64") : null,
    audio_mime: tts?.mimeType || null,
  });
});

app.post("/api/chat/clear", requireAuth, (_req: Request, res: Response) => {
  memory.clearChatMessages();
  jarvisAI.reset();
  res.json({ status: "cleared" });
});

app.post("/api/voice/note", requireAuth, upload.single("file"), async (req: Request, res: Response) => {
  if (!req.file || !req.file.buffer?.length) {
    res.status(400).json({ detail: "Empty voice note" });
    return;
  }
  const langParam = String(req.query.language || "");
  const langHint = langParam === "en" || langParam === "ur" ? langParam : null;
  const text = await voice.transcribeAudio(req.file.buffer, req.file.mimetype || "audio/webm", langHint);
  if (!text) {
    res.status(422).json({ detail: "Voice note could not be transcribed" });
    return;
  }
  res.json({ text });
});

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
    db: "memory",
  });
});

app.post("/api/chat", requireAuth, async (req: Request, res: Response) => {
  const userMsg = String(req.body?.message || "").trim();
  if (!userMsg) {
    res.status(400).json({ detail: "Empty message" });
    return;
  }
  const ua = String(req.headers["user-agent"] || "");
  const isMobile = /android|iphone|ipad|ipod|mobile/i.test(ua);
  manager.setState("thinking");
  const { reply, sentiment } = await jarvisAI.process(userMsg, { isMobile });
  manager.setState("speaking", sentiment, reply);
  const tts = await voice.generateTtsAudio(reply, req.body?.language || "en");
  const audioBase64 = tts ? tts.audio.toString("base64") : null;
  manager.setState("idle");
  res.json({ reply, sentiment, audio_base64: audioBase64, audio_mime: tts?.mimeType || null });
});

// ------------------------------------------------------------------ WebSocket + Reminder Loop
const httpServer = http.createServer(app);
const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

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
  isMobile: boolean
): Promise<void> {
  manager.setState("thinking", null, userText);
  memory.saveChatMessage("user", userText || "[camera image]");

  const collectedReply: string[] = [];
  let lastOpenUrl: string | null = null;
  let firstChunkSent = false;

  try {
    for await (const chunk of jarvisAI.processStream(userText, language, imageBase64, signal, { isMobile })) {
      if (signal.aborted) break;
      const sent = (chunk.sentence || "").trim();
      if (!sent && !chunk.open_url && !chunk.native_url && !chunk.file_created) continue;

      const isFirst = !firstChunkSent;
      firstChunkSent = true;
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
          open_url: chunk.open_url || null,
          native_url: chunk.native_url || null,
          file_created: chunk.file_created || null,
        });
      }

      const audioSegments = sent ? await voice.generateTtsSegments(sent, chunk.language) : [];
      if (signal.aborted) break;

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
            active_key: chunk.active_key || null,
            open_url: idx === 0 ? chunk.open_url || null : null,
            native_url: idx === 0 ? chunk.native_url || null : null,
            file_created: idx === 0 ? chunk.file_created || null : null,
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
          active_key: chunk.active_key || null,
          open_url: chunk.open_url || null,
          native_url: chunk.native_url || null,
          file_created: chunk.file_created || null,
        });
      }
    }

    if (!signal.aborted) {
      manager.currentState = "idle";
      manager.sendJson(ws, {
        type: "stream_done",
        request_id: requestId,
        done: true,
        active_key: keyManager.getPublicStatus().activeLabel,
      });
      if (collectedReply.length) {
        memory.saveChatMessage("assistant", collectedReply.join(" "), lastOpenUrl);
        if (userText && !imageBase64) {
          void jarvisAI.autoLearnFromTurn(userText);
        }
      }
    }
  } catch (err) {
    manager.currentState = "idle";
    if (!signal.aborted) {
      memory.logIssue("llm_stream_error", "server", String(err));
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
  let activeAbort: AbortController | null = null;

  ws.on("message", async (rawData) => {
    const raw = rawData.toString("utf-8");
    let payload: Record<string, any>;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = { type: "user_message", text: raw };
    }

    const msgType = payload.type || "user_message";

    if (msgType === "user_message") {
      const userText = String(payload.text || "").trim();
      const imageBase64 = payload.image_base64 || null;
      if (!userText && !imageBase64) return;
      if (activeAbort) activeAbort.abort();
      activeAbort = new AbortController();
      const requestId = String(payload.request_id || "");
      const langVal = payload.language;
      const language = langVal === "en" || langVal === "ur" || langVal === "mix" ? langVal : null;
      const isMobile = typeof payload.is_mobile === "boolean" ? payload.is_mobile : uaMobile;
      void processUserMessage(ws, userText, requestId, language, imageBase64, activeAbort.signal, isMobile);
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
      manager.sendJson(ws, { type: "state", state: "listening", sentiment: manager.currentSentiment, text: "Interrupted. Listening, Sir..." });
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
      let greeting = getRandomGreeting();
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
      const langVal = payload.language;
      jarvisAI.setPreferredLanguage(langVal === "en" || langVal === "ur" || langVal === "mix" ? langVal : null);
    } else if (msgType === "set_state") {
      manager.setState(payload.state || "idle", payload.sentiment);
    }
  });

  ws.on("close", () => {
    if (activeAbort) activeAbort.abort();
    manager.disconnect(ws);
  });

  ws.on("error", () => {
    if (activeAbort) activeAbort.abort();
    manager.disconnect(ws);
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
    // Gentle autonomous world discovery tick
    void virtualLife.maybeAutonomousTick();
  } catch (err) {
    memory.logIssue("scheduler_error", "reminders", String(err));
  }
}, 15_000);

httpServer.listen(PORT, HOST, () => {
  console.log(`JARVIS Node.js server listening on http://${HOST}:${PORT}`);
});
