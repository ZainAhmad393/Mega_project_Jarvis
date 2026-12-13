import crypto from "node:crypto";
import { ThinkingLevel } from "@google/genai";
import { memory, MonitorRuleRecord, parseStoredTimestamp } from "./memory.js";
import { getActiveTimezone, getGreetingByHour, getZonedParts, toUtcIsoSeconds } from "./core/time.js";
import { contextManager } from "./core/contextManager.js";
import { getWeather, formatDueReadable } from "./tools/helpers.js";
import { workspaceService, getActiveWorkspaceToken } from "./workspaceService.js";
import { getGeminiClient, GEMINI_LITE_MODEL } from "./geminiClient.js";
import { logger } from "./core/logger.js";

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

export async function fetchNewsHeadlines(topic: string = "world technology business", limit: number = 4): Promise<Array<{ title: string; link: string }>> {
  try {
    const q = encodeURIComponent(topic.trim() || "technology world");
    const rssUrl = `https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetch(rssUrl, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return [];
    const xml = await res.text();
    const items: Array<{ title: string; link: string }> = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    let match: RegExpExecArray | null;
    while ((match = itemRegex.exec(xml)) !== null && items.length < limit) {
      const block = match[1];
      const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
      const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/);
      const title = (titleMatch?.[1] || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
      const link = (linkMatch?.[1] || "").trim();
      if (title) items.push({ title, link });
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
    const loc = contextManager.getResolvedLocation();
    const z = getZonedParts(loc.timezone);
    const greeting = getGreetingByHour(z.hour);
    const cityText = (opts.city || "").trim() || (loc.city !== "Unknown" ? loc.city : "");
    const nowStr = cityText
      ? `${z.weekday}, ${z.localTime} ${z.tzAbbrev} in ${cityText}`
      : `${z.weekday}, ${z.localTime} ${z.tzAbbrev}`;
    const newsTopic =
      opts.newsTopic ||
      (loc.country ? `${loc.country} technology global markets` : "world technology business");

    const [wx, headlines] = await Promise.all([
      getWeather(opts.city || ""),
      fetchNewsHeadlines(newsTopic, 3),
    ]);

    const token = getActiveWorkspaceToken(opts.workspaceToken);
    const calRes = token ? await workspaceService.listCalendarEvents(token, { daysAhead: 2, maxResults: 5 }) : null;
    const patterns = memory.analyzeUserPatterns();
    const todos = memory.getTodos("pending");

    const tasksText = todos.length
      ? `You have ${todos.length} pending task${todos.length > 1 ? "s" : ""}: ${todos
          .slice(0, 4)
          .map((t, i) => `${i + 1}. ${t.task}${t.due_time ? ` (${formatDueReadable(t.due_time)})` : ""}`)
          .join(", ")}.`
      : "Your local task list is clear.";

    const calText =
      calRes?.status === "success"
        ? calRes.count > 0
          ? `On Google Calendar: ${calRes.events
              .slice(0, 3)
              .map((e: any) => e.summary)
              .join(", ")}.`
          : "Your Google Calendar has no upcoming events."
        : "";

    const newsText = headlines.length
      ? `Top headlines: ${headlines.map((h) => h.title.split(" - ")[0]).join("; ")}.`
      : "";

    const insightText = patterns.suggestions.length
      ? `Insight: ${patterns.suggestions[0].title}.`
      : "";

    const fullMsg = [`${greeting}, Sir. It is ${nowStr}.`, wx.message || "", tasksText, calText, newsText, insightText]
      .filter(Boolean)
      .join(" ")
      .replace(/\s{2,}/g, " ")
      .trim();

    return {
      status: "success",
      weather: wx,
      todos_count: todos.length,
      calendar: calRes,
      headlines,
      patterns,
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
        const url = mon.target.startsWith("http") ? mon.target : `https://${mon.target}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(7500) });
        const raw = await res.text();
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
        const topTitle = items[0]?.title || "";
        currentValue = topTitle.slice(0, 120);
        changed = Boolean(topTitle && mon.last_value && mon.last_value !== currentValue);
        triggeredAlert = changed || Boolean(topTitle && !mon.last_value);
        digest = topTitle ? `Latest on ${mon.label}: ${topTitle}` : `No headlines found for ${mon.label}`;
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
    const ai = getGeminiClient();
    if (!ai) return null;
    try {
      const resp = await ai.models.generateContent({
        model: GEMINI_LITE_MODEL,
        contents: `In 1 brief sentence, suggest one useful next action for: ${text}`,
        config: { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } },
      });
      return (resp.text || "").trim() || null;
    } catch {
      return null;
    }
  }
}

export const proactiveEngine = new ProactiveEngine();
