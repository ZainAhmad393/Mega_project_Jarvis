import crypto from "node:crypto";
import { ThinkingLevel } from "@google/genai";
import { memory, MonitorRuleRecord, parseStoredTimestamp } from "./memory.js";
import { getActiveTimezone, getGreetingByHour, getZonedParts, toUtcIsoSeconds } from "./core/time.js";
import { contextManager, isKnownLocationCity } from "./core/contextManager.js";
import { getWeather, formatDueReadable } from "./tools/helpers.js";
import { workspaceService, getActiveWorkspaceToken } from "./workspaceService.js";
import { getGeminiClientForKey, GEMINI_LITE_MODEL } from "./geminiClient.js";
import { keyManager } from "./keyManager.js";
import { logger } from "./core/logger.js";
import { assertSafeExternalUrlResolved, wrapUntrustedData } from "./core/security.js";

export interface ProactiveAlertEvent {
  category: "briefing" | "monitor" | "pattern_nudge" | "smart_reminder";
  title: string;
  message: string;
  sentiment: "neutral" | "joy" | "sorrow";
  suggested_prompt?: string;
  action_url?: string | null;
  speak: boolean;
}

type AlertListener = (alert: ProactiveAlertEvent) => void | Promise<void>;

export interface GroundedHeadline {
  title: string;
  source: string;
  link: string;
  publishedAt?: string;
}

function decodeXmlEntities(input: string): string {
  return String(input || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function withBriefingTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<{ value: T; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const res = await Promise.race([
      promise.then((value) => ({ value, timedOut: false })).catch(() => ({ value: fallback, timedOut: false })),
      new Promise<{ value: T; timedOut: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ value: fallback, timedOut: true }), timeoutMs);
      }),
    ]);
    return res;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchNewsHeadlines(topic: string = "world technology business", limit: number = 4): Promise<GroundedHeadline[]> {
  try {
    const q = encodeURIComponent(topic.trim() || "world technology business");
    const rssUrl = `https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetch(rssUrl, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const xml = await res.text();
    const items: GroundedHeadline[] = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    const maxAgeMs = 72 * 3600_000;
    const nowMs = Date.now();
    let match: RegExpExecArray | null;

    while ((match = itemRegex.exec(xml)) !== null && items.length < limit) {
      const block = match[1];
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
      const sourceMatch = block.match(/<source(?:\s+[^>]*)?>([\s\S]*?)<\/source>/i);
      const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/);
      const pubDateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);

      const rawTitle = decodeXmlEntities(titleMatch?.[1] || "");
      let source = decodeXmlEntities(sourceMatch?.[1] || "");
      const link = decodeXmlEntities(linkMatch?.[1] || "");
      const pubDateStr = decodeXmlEntities(pubDateMatch?.[1] || "");

      if (pubDateStr) {
        const pubMs = Date.parse(pubDateStr);
        if (Number.isFinite(pubMs) && nowMs - pubMs > maxAgeMs) {
          continue;
        }
      }

      let title = rawTitle;
      const dashIdx = rawTitle.lastIndexOf(" - ");
      if (dashIdx > 8) {
        const candidateTitle = rawTitle.slice(0, dashIdx).trim();
        const candidateSource = rawTitle.slice(dashIdx + 3).trim();
        if (!source && candidateSource) source = candidateSource;
        if (source && candidateSource.toLowerCase() === source.toLowerCase()) {
          title = candidateTitle;
        }
      }

      if (title && source) {
        items.push({
          title,
          source,
          link,
          ...(pubDateStr ? { publishedAt: pubDateStr } : {}),
        });
      }
    }
    return items;
  } catch {
    return [];
  }
}

export class ProactiveEngine {
  private listeners = new Set<AlertListener>();
  private tickBusy = false;
  private lastTickAt = 0;
  private lastBriefingDate = "";
  private lastPatternNudgeTs = 0;

  onAlert(listener: AlertListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async emitAlert(alert: ProactiveAlertEvent): Promise<void> {
    for (const fn of this.listeners) {
      try {
        await fn(alert);
      } catch (err) {
        logger.warn("proactive", "Alert listener error", { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  async generateProactiveBriefing(opts: {
    city?: string;
    newsTopic?: string;
    workspaceToken?: string | null;
  } = {}): Promise<Record<string, any>> {
    const SECTION_TIMEOUT_MS = 3000;
    const loc = contextManager.getResolvedLocation();
    const z = getZonedParts(loc.timezone);
    const greeting = getGreetingByHour(z.hour);
    const cityText = (opts.city || "").trim() || (isKnownLocationCity(loc.city) ? loc.city : "");
    const nowStr = cityText
      ? `${z.weekday}, ${z.localTime} ${z.tzAbbrev} in ${cityText}`
      : `${z.weekday}, ${z.localTime} ${z.tzAbbrev}`;
    const newsTopic = (opts.newsTopic || "").trim() || "world technology business";
    const token = getActiveWorkspaceToken(opts.workspaceToken);

    const [wxRes, todosRes, newsRes, calWrapped] = await Promise.all([
      withBriefingTimeout(getWeather(opts.city || ""), SECTION_TIMEOUT_MS, { status: "timeout", message: "" }),
      withBriefingTimeout(Promise.resolve().then(() => memory.getTodos("pending")), SECTION_TIMEOUT_MS, []),
      withBriefingTimeout(fetchNewsHeadlines(newsTopic, 3), SECTION_TIMEOUT_MS, []),
      token
        ? withBriefingTimeout(
            workspaceService.listCalendarEvents(token, { daysAhead: 2, maxResults: 5 }),
            SECTION_TIMEOUT_MS,
            { status: "timeout", count: 0, events: [] }
          )
        : Promise.resolve({ value: null as any, timedOut: false }),
    ]);

    const wx = wxRes.value;
    const todos = Array.isArray(todosRes.value) ? todosRes.value : [];
    const headlines = Array.isArray(newsRes.value) ? newsRes.value : [];
    const calRes = calWrapped.value;

    const weatherText =
      wx?.status === "success" && wx.message
        ? wx.message
        : "";

    const tasksText = todos.length
      ? `You have ${todos.length} pending task${todos.length > 1 ? "s" : ""}: ${todos
          .slice(0, 4)
          .map((t, i) => `${i + 1}. ${t.task}${t.due_time ? ` (${formatDueReadable(t.due_time)})` : ""}`)
          .join(", ")}.`
      : "No pending tasks on your list.";

    const calText =
      calRes?.status === "success"
        ? calRes.count > 0 && Array.isArray(calRes.events) && calRes.events.length > 0
          ? `On Google Calendar: ${calRes.events
              .slice(0, 3)
              .map((e: any) => (e.start ? `${e.summary} (${e.start})` : e.summary))
              .join(", ")}.`
          : "Nothing scheduled on your Google Calendar for the next two days."
        : "";

    const newsText = headlines.length
      ? `News updates: ${headlines.map((h) => `${h.title} (via ${h.source})`).join("; ")}.`
      : "Nothing new in the fetched news feed right now.";

    const fullMsg = [`${greeting}, Sir. It is ${nowStr}.`, weatherText, tasksText, calText, newsText]
      .filter(Boolean)
      .join(" ")
      .replace(/\s{2,}/g, " ")
      .trim();

    const partial = wxRes.timedOut || todosRes.timedOut || newsRes.timedOut || calWrapped.timedOut;
    keyManager.recordSkippedFeature(
      "briefing",
      "local",
      `Compiled grounded briefing (${headlines.length} RSS news, ${todos.length} tasks${partial ? ", partial" : ""})`,
      "rss+openmeteo"
    );

    return {
      status: "success",
      partial,
      greeting,
      local_time: nowStr,
      timezone: loc.timezone,
      weather: wx,
      todos_count: todos.length,
      tasks: todos.slice(0, 6).map((t) => ({ task: t.task, due_time: t.due_time || null })),
      calendar: calRes,
      headlines,
      news_sources: headlines.map((h) => h.source),
      sections_fetched: {
        weather: wx?.status === "success",
        tasks: true,
        calendar: calRes?.status === "success",
        news: headlines.length > 0,
      },
      instruction:
        "STRICT GROUNDING: Report ONLY the fetched weather, tasks, calendar events, and news headlines with their named sources returned here. NEVER invent facts, events, numbers, or additional news.",
      message: fullMsg,
    };
  }

  async checkMonitorRule(id: number): Promise<Record<string, any>> {
    const mon = memory.getMonitor(id);
    if (!mon) {
      return { status: "not_found", message: `Monitor #${id} not found.` };
    }

    const nowIso = toUtcIsoSeconds();
    const tz = getActiveTimezone();
    let changed = false;
    let triggeredAlert = false;
    let currentValue = "";
    let digest = "";

    try {
      if (mon.kind === "url") {
        const rawUrl = mon.target.startsWith("http") ? mon.target : `https://${mon.target}`;
        const validatedUrl = await assertSafeExternalUrlResolved(rawUrl);
        const res = await fetch(validatedUrl.toString(), { signal: AbortSignal.timeout(7500), redirect: "manual" });
        const raw = (await res.text()).slice(0, 262_144);
        const plain = raw.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        const hash = crypto.createHash("sha256").update(`${res.status}:${plain.slice(0, 4000)}`).digest("hex").slice(0, 16);
        currentValue = `${res.status}:${hash}`;
        const condMatch = mon.condition && plain.toLowerCase().includes(mon.condition.toLowerCase());
        changed = Boolean(mon.last_value && mon.last_value !== currentValue);
        triggeredAlert = res.status >= 400 || changed || Boolean(condMatch && !mon.last_value);
        digest = res.status >= 400
          ? `HTTP ${res.status} error detected on ${mon.label}`
          : condMatch
            ? `Matched keyword '${mon.condition}' on ${mon.label}`
            : changed
              ? `Content updated on ${mon.label} (HTTP ${res.status})`
              : `Checked ${mon.label}: HTTP ${res.status}, stable`;
      } else if (mon.kind === "news") {
        const items = await fetchNewsHeadlines(mon.target, 3);
        const topItem = items[0];
        const topTitle = topItem ? `${topItem.title} (via ${topItem.source})` : "";
        currentValue = topTitle.slice(0, 120);
        changed = Boolean(topTitle && mon.last_value && mon.last_value !== currentValue);
        triggeredAlert = changed || Boolean(topTitle && !mon.last_value);
        digest = topTitle ? `Latest on ${mon.label}: ${wrapUntrustedData("news_feed", topTitle)}` : `Nothing new for ${mon.label}`;
      } else if (mon.kind === "weather") {
        const wx = await getWeather(mon.target);
        currentValue = `${wx.temperature_c ?? "?"}C:${wx.condition || ""}`;
        const condLower = (mon.condition || "rain storm snow heat").toLowerCase();
        const curCondLower = String(wx.condition || "").toLowerCase();
        const condHit = condLower.split(/\s+/).some((w) => w && curCondLower.includes(w));
        changed = Boolean(mon.last_value && mon.last_value !== currentValue);
        triggeredAlert = condHit || (changed && !mon.last_value);
        digest = wx.message || `Weather check for ${mon.target}: ${currentValue}`;
      } else {
        const pending = memory.getTodos("pending");
        const needle = mon.target.toLowerCase();
        const matching = pending.filter((t) => !needle || t.task.toLowerCase().includes(needle));
        const nowMs = Date.now();
        const overdue = matching.filter((t) => {
          if (!t.due_time) return false;
          const dt = parseStoredTimestamp(t.due_time, tz);
          return Boolean(dt && dt.getTime() < nowMs);
        });
        currentValue = `pending=${matching.length},overdue=${overdue.length}`;
        changed = Boolean(mon.last_value && mon.last_value !== currentValue);
        triggeredAlert = overdue.length > 0;
        digest = `${mon.label}: ${matching.length} matching tasks (${overdue.length} overdue)`;
      }
    } catch (err) {
      currentValue = "fetch_error";
      triggeredAlert = mon.last_value !== "fetch_error";
      digest = `Monitor '${mon.label}' check failed: ${err instanceof Error ? err.message : String(err)}`;
    }

    const updated = memory.updateMonitor(mon.id, {
      last_checked_at: nowIso,
      last_value: currentValue,
      last_digest: digest,
    });

    if (triggeredAlert) {
      await this.emitAlert({
        category: "monitor",
        title: `Watcher: ${mon.label}`,
        message: digest,
        sentiment: digest.toLowerCase().includes("error") || digest.toLowerCase().includes("overdue") ? "sorrow" : "neutral",
        suggested_prompt: `Analyze monitor update: ${digest}`,
        speak: true,
      });
    }

    return {
      status: "success",
      changed,
      alerted: triggeredAlert,
      monitor: updated,
      message: digest,
    };
  }

  async tick(connectedClientsCount: number): Promise<void> {
    const nowMs = Date.now();
    if (this.tickBusy || nowMs - this.lastTickAt < 45_000) return;
    this.tickBusy = true;
    this.lastTickAt = nowMs;

    try {
      // 1. Evaluate due monitors
      const monitors = memory.listMonitors().filter((m) => m.enabled);
      const activeTz = getActiveTimezone();
      for (const mon of monitors) {
        const lastDt = mon.last_checked_at ? parseStoredTimestamp(mon.last_checked_at, activeTz) : null;
        const lastMs = lastDt ? lastDt.getTime() : 0;
        if (!lastMs || nowMs - lastMs >= mon.interval_mins * 60_000) {
          await this.checkMonitorRule(mon.id);
        }
      }

      if (connectedClientsCount > 0) {
        // 2. Daily automatic proactive briefing (8:00-8:30 AM local time once per day)
        const z = getZonedParts(activeTz);
        const todayKey = z.shortDate;
        if (z.hour === 8 && z.minute <= 30 && this.lastBriefingDate !== todayKey) {
          this.lastBriefingDate = todayKey;
          const brief = await this.generateProactiveBriefing();
          await this.emitAlert({
            category: "briefing",
            title: "Morning Intelligence Briefing",
            message: brief.message,
            sentiment: "joy",
            speak: true,
          });
        }

        // 3. Periodic pattern/habit nudge (at most once per 4 hours)
        if (nowMs - this.lastPatternNudgeTs > 4 * 3600_000) {
          const analysis = memory.analyzeUserPatterns();
          if (analysis.overdue_count >= 2 && analysis.suggestions[0]) {
            this.lastPatternNudgeTs = nowMs;
            const s = analysis.suggestions[0];
            await this.emitAlert({
              category: "pattern_nudge",
              title: s.title,
              message: `Sir, ${s.title}. ${s.detail}`,
              sentiment: "neutral",
              suggested_prompt: s.suggested_prompt,
              speak: false,
            });
          }
        }
      }
    } catch (err) {
      logger.warn("proactive", "Scheduler tick error", { error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.tickBusy = false;
    }
  }

  async draftProactiveSuggestionForMessage(text: string): Promise<string | null> {
    const candidates = keyManager.getBackgroundCandidates({ preferGroq: true, allowPrimaryFallback: false });
    const slot = candidates[0];
    if (!slot) return null;
    const started = performance.now();
    try {
      if (slot.provider === "groq") {
        const fastModel = (process.env.GROQ_FAST_MODEL || "llama-3.1-8b-instant").trim();
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${slot.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: fastModel,
            messages: [{ role: "user", content: `In 1 brief sentence, suggest one useful next action for: ${text}` }],
            temperature: 0.3,
            max_tokens: 60,
          }),
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) throw new Error(`Groq ${res.status}`);
        const data = (await res.json()) as any;
        keyManager.recordApiCall({
          feature: "briefing",
          slot,
          model: fastModel,
          outcome: "ok",
          durationMs: performance.now() - started,
          detail: "Proactive suggestion",
        });
        return String(data?.choices?.[0]?.message?.content || "").trim() || null;
      }

      const ai = getGeminiClientForKey(slot.apiKey);
      if (!ai) return null;
      const resp = await ai.models.generateContent({
        model: GEMINI_LITE_MODEL,
        contents: `In 1 brief sentence, suggest one useful next action for: ${text}`,
        config: { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } },
      });
      keyManager.recordApiCall({
        feature: "briefing",
        slot,
        model: GEMINI_LITE_MODEL,
        outcome: "ok",
        durationMs: performance.now() - started,
        detail: "Proactive suggestion",
      });
      return (resp.text || "").trim() || null;
    } catch (err) {
      const es = String(err);
      keyManager.recordApiCall({
        feature: "briefing",
        slot,
        model: slot.provider === "groq" ? (process.env.GROQ_FAST_MODEL || "llama-3.1-8b-instant") : GEMINI_LITE_MODEL,
        outcome: es.includes("RESOURCE_EXHAUSTED") || es.includes("429") ? "rate_limit" : "error",
        durationMs: performance.now() - started,
        detail: es,
      });
      return null;
    }
  }
}

export const proactiveEngine = new ProactiveEngine();
