import nodemailer from "nodemailer";
import { memory, parseStoredTimestamp } from "../memory.js";
import {
  formatIsoWithOffset,
  getActiveTimezone,
  getZonedParts,
  parseWallTimeInZone,
} from "../core/time.js";
import { contextManager } from "../core/contextManager.js";
import { musicLibrary } from "../musicLibrary.js";
import { logger } from "../core/logger.js";
import { desktopAgentHub } from "../desktopAgentHub.js";
import { workspaceService } from "../workspaceService.js";
import {
  assertSafeAppOrTarget,
  assertSafeMobileDeepLink,
  isPanicLocked,
  wrapUntrustedData,
} from "../core/security.js";
import { getNotificationPreferences, getReminderFeed, acknowledgeReminderFeed } from "../core/pushService.js";

// ------------------------------------------------------------------ helpers
export function formatDueReadable(isoStr?: string | null, timeZone: string = getActiveTimezone()): string {
  if (!isoStr) return "No deadline";
  const dt = parseStoredTimestamp(String(isoStr), timeZone);
  if (!dt) return String(isoStr);

  const now = new Date();
  const zNow = getZonedParts(timeZone, now);
  const zDue = getZonedParts(timeZone, dt);
  const zTom = getZonedParts(timeZone, new Date(now.getTime() + 24 * 3600_000));
  const zYest = getZonedParts(timeZone, new Date(now.getTime() - 24 * 3600_000));

  const keyOf = (z: { year: number; month: number; day: number }) => `${z.year}-${z.month}-${z.day}`;
  const dtKey = keyOf(zDue);

  if (dtKey === keyOf(zNow)) return `Today at ${zDue.localTime}`;
  if (dtKey === keyOf(zTom)) return `Tomorrow at ${zDue.localTime}`;
  if (dtKey === keyOf(zYest)) return `Yesterday at ${zDue.localTime}`;

  const month = new Intl.DateTimeFormat("en-US", { timeZone, month: "short" }).format(dt);
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(dt);
  const day = String(zDue.day).padStart(2, "0");
  return `${weekday}, ${month} ${day} at ${zDue.localTime}`;
}

export function parseDueTime(dueTime?: string | null, timeZone: string = getActiveTimezone()): string | null {
  if (!dueTime || !String(dueTime).trim()) return null;
  let raw = String(dueTime).trim();

  if (/^\d{4}-\d{2}-\d{2}(T|\s)\d{2}:\d{2}/.test(raw)) {
    const dt = parseWallTimeInZone(raw.replace(" ", "T"), timeZone);
    if (dt) {
      return formatIsoWithOffset(dt, timeZone);
    }
  }

  const now = new Date();
  const lower = raw.toLowerCase().replace(/\s+/g, " ").trim();

  // Relative durations: "in 15 minutes", "in 2 hours", "after 30 mins", "15 min baad", "2 ghante baad"
  if (/\badh(?:ay|e)\s+ghant(?:e|a)\b/i.test(lower)) {
    return formatIsoWithOffset(new Date(now.getTime() + 30 * 60_000), timeZone);
  }
  const relEn = lower.match(
    /^(?:in|after)\s+(\d+(?:\.\d+)?)\s*(sec(?:ond)?s?|min(?:ute)?s?|hrs?|hours?|days?)(?:\s+from\s+now)?$/i
  );
  const relUr = lower.match(
    /^(\d+(?:\.\d+)?)\s*(min(?:ute)?s?|mint|hrs?|hours?|ghant(?:e|a|on)|din)\s*(?:baad|bad|mein|me)$/i
  );
  const relMatch = relEn || relUr;
  if (relMatch) {
    const qty = parseFloat(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    if (Number.isFinite(qty) && qty > 0) {
      let ms = qty * 60_000;
      if (unit.startsWith("sec")) ms = qty * 1000;
      else if (unit.startsWith("hr") || unit.startsWith("hour") || unit.startsWith("ghant")) ms = qty * 3600_000;
      else if (unit.startsWith("day") || unit === "din") ms = qty * 24 * 3600_000;
      return formatIsoWithOffset(new Date(now.getTime() + ms), timeZone);
    }
  }

  let dayOffset: number | null = null;
  let rest = lower;

  if (/^(?:day after tomorrow|parso|parson)\b/.test(rest)) {
    dayOffset = 2;
    rest = rest.replace(/^(?:day after tomorrow|parso|parson)\s*(?:at|ko)?\s*/i, "").trim();
  } else if (/^(?:tomorrow|kal)\b/.test(rest)) {
    dayOffset = 1;
    rest = rest.replace(/^(?:tomorrow|kal)\s*(?:at|ko)?\s*/i, "").trim();
  } else if (/^(?:today|aaj|aj)\b/.test(rest)) {
    dayOffset = 0;
    rest = rest.replace(/^(?:today|aaj|aj)\s*(?:at|ko)?\s*/i, "").trim();
  } else {
    const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const wdMatch = rest.match(/^(?:(next|this)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b(?:\s*(?:at|ko)?\s*(.*))?$/i);
    if (wdMatch) {
      const qual = (wdMatch[1] || "").toLowerCase();
      const targetIdx = weekdays.indexOf(wdMatch[2].toLowerCase());
      const curName = getZonedParts(timeZone, now).weekday.toLowerCase();
      const curIdx = weekdays.indexOf(curName);
      if (targetIdx >= 0 && curIdx >= 0) {
        let diff = (targetIdx - curIdx + 7) % 7;
        if (qual === "next" && diff === 0) diff = 7;
        dayOffset = diff;
        rest = (wdMatch[3] || "").trim();
      }
    }
  }

  // Extract Urdu/Roman-Urdu time-of-day hints before cleaning
  let todHint: "am" | "pm" | null = null;
  if (/\b(subah|morning|fajr)\b/i.test(rest)) {
    todHint = "am";
    rest = rest.replace(/\b(subah|morning|fajr)\b/gi, "").trim();
  } else if (/\b(shaam|sham|evening|raat|night|dopahar|afternoon|zuhr|asr|maghrib|isha)\b/i.test(rest)) {
    todHint = "pm";
    rest = rest.replace(/\b(shaam|sham|evening|raat|night|dopahar|afternoon|zuhr|asr|maghrib|isha)\b/gi, "").trim();
  }

  rest = rest.replace(/\b(baje|bajay|o'?clock|at)\b/gi, "").replace(/\s+/g, " ").trim();
  if (!rest && dayOffset !== null) {
    rest = "9:00";
  }

  const match = rest.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (match) {
    let h = parseInt(match[1], 10);
    const m = match[2] ? parseInt(match[2], 10) : 0;
    const mer = (match[3]?.toLowerCase() as "am" | "pm" | undefined) || todHint || undefined;
    if (mer === "pm" && h < 12) h += 12;
    if (mer === "am" && h === 12) h = 0;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      const pad = (n: number) => String(n).padStart(2, "0");
      const effOffset = dayOffset ?? 0;
      const baseDate = new Date(now.getTime() + effOffset * 24 * 3600_000);
      const zTarget = getZonedParts(timeZone, baseDate);
      const wallStr = `${zTarget.year}-${pad(zTarget.month)}-${pad(zTarget.day)}T${pad(h)}:${pad(m)}:00`;
      let candidate = parseWallTimeInZone(wallStr, timeZone);
      if (candidate && dayOffset === null && candidate <= now) {
        const nextDay = new Date(baseDate.getTime() + 24 * 3600_000);
        const zNext = getZonedParts(timeZone, nextDay);
        candidate = parseWallTimeInZone(
          `${zNext.year}-${pad(zNext.month)}-${pad(zNext.day)}T${pad(h)}:${pad(m)}:00`,
          timeZone
        );
      }
      if (candidate) {
        return formatIsoWithOffset(candidate, timeZone);
      }
    }
  }
  return null;
}

function decodeQuotedPrintable(input: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(input.slice(i + 1, i + 3))) {
      bytes.push(parseInt(input.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(input.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString("utf-8");
}

function vcfField(block: string, field: string): string {
  const re = new RegExp(`^${field}((?:;[^:\\r\\n]*)?):(.+)$`, "mi");
  const m = block.match(re);
  if (!m) return "";
  const params = m[1] || "";
  let value = (m[2] || "").trim();
  if (params.toUpperCase().includes("QUOTED-PRINTABLE")) {
    try {
      value = decodeQuotedPrintable(value);
    } catch {
      // ignore
    }
  }
  return value;
}

export function importVcfContacts(vcfText: string): number {
  const unfolded = vcfText.replace(/=\r?\n/g, "").replace(/\r?\n[ \t]/g, "");
  let imported = 0;
  for (const block of unfolded.split(/END:VCARD/i)) {
    if (!block.toUpperCase().includes("BEGIN:VCARD")) continue;
    let name = vcfField(block, "FN");
    if (!name) {
      const parts = vcfField(block, "N").split(";");
      const given = parts[1]?.trim() || "";
      const family = parts[0]?.trim() || "";
      name = `${given} ${family}`.trim();
    }
    const phone = vcfField(block, "TEL").replace(/[^\d+]/g, "");
    const email = vcfField(block, "EMAIL");
    if (name && (phone || email)) {
      memory.saveContact({ name, phone, email });
      imported += 1;
    }
  }
  return imported;
}

// ------------------------------------------------------------------ weather & briefing
const WMO_WEATHER: Record<number, string> = {
  0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
  45: "foggy", 48: "freezing fog", 51: "light drizzle", 53: "drizzle", 55: "heavy drizzle",
  56: "freezing drizzle", 57: "heavy freezing drizzle", 61: "light rain", 63: "moderate rain",
  65: "heavy rain", 66: "freezing rain", 67: "heavy freezing rain", 71: "light snow",
  73: "moderate snow", 75: "heavy snow", 77: "snow grains", 80: "light rain showers",
  81: "rain showers", 82: "violent rain showers", 85: "snow showers", 86: "heavy snow showers",
  95: "thunderstorm", 96: "thunderstorm with hail", 99: "severe thunderstorm with hail",
};

export async function getWeather(city: string = ""): Promise<Record<string, any>> {
  const snap = await contextManager.getWeatherForLocation(city);
  return {
    status: snap.status,
    city: snap.city,
    temperature_c: snap.temperature_c,
    condition: snap.condition,
    cached: Boolean(snap.cached),
    message: snap.message,
  };
}

export async function morningBriefing(city: string = ""): Promise<Record<string, any>> {
  const { proactiveEngine } = await import("../proactiveEngine.js");
  return proactiveEngine.generateProactiveBriefing({ city });
}

// ------------------------------------------------------------------ media / web
export function playMusic(name: string, isMobile: boolean = false): Record<string, any> {
  assertSafeAppOrTarget(name, "play_music");
  const key = (name || "").trim().toLowerCase();
  const q = encodeURIComponent(name || "");
  const searchUrl = assertSafeMobileDeepLink(
    isMobile ? `https://m.youtube.com/results?search_query=${q}` : `https://www.youtube.com/results?search_query=${q}`,
    "play_music"
  );
  const url = musicLibrary[key] ? assertSafeMobileDeepLink(musicLibrary[key], "play_music") : undefined;
  const nativeUrl = isMobile && !url ? assertSafeMobileDeepLink(`vnd.youtube://results?search_query=${q}`, "play_music_native") : undefined;
  if (!url) {
    return {
      status: "search",
      song: name,
      url: searchUrl,
      open_url: searchUrl,
      ...(nativeUrl ? { native_url: nativeUrl } : {}),
      message: `Searching YouTube for ${name}`,
    };
  }
  return { status: "success", song: key, url, open_url: url, message: `Playing ${key}` };
}

export function openPlatform(platform: string, query: string = "", isMobile: boolean = false): Record<string, any> {
  assertSafeAppOrTarget(`${platform} ${query}`, "open_platform");
  const rawP = (platform || "").trim().toLowerCase();
  const aliases: Record<string, string> = {
    insta: "instagram",
    ig: "instagram",
    wa: "whatsapp",
    yt: "youtube",
    fb: "facebook",
    tt: "tiktok",
    x: "twitter",
    excel: "sheets",
    spreadsheet: "sheets",
    "google sheets": "sheets",
    word: "docs",
    "google docs": "docs",
    "google drive": "drive",
    "google calendar": "calendar",
    "google maps": "maps",
    email: "gmail",
    chrome: "google",
  };
  const p = aliases[rawP] || rawP;
  const q = query ? encodeURIComponent(query.trim()) : "";
  const handle = query ? query.trim().replace(/^@+/, "") : "";

  const mobileWebUrls: Record<string, string> = {
    whatsapp: q ? `https://wa.me/?text=${q}` : "https://wa.me/",
    youtube: q ? `https://m.youtube.com/results?search_query=${q}` : "https://m.youtube.com/",
    instagram: handle ? `https://www.instagram.com/${handle}/` : "https://www.instagram.com/",
    facebook: q ? `https://m.facebook.com/search/top?q=${q}` : "https://m.facebook.com/",
    tiktok: handle ? `https://www.tiktok.com/@${handle}` : "https://www.tiktok.com/",
    linkedin: q ? `https://www.linkedin.com/search/results/all/?keywords=${q}` : "https://www.linkedin.com/",
    twitter: q ? `https://x.com/search?q=${q}` : "https://x.com/",
    google: q ? `https://www.google.com/search?q=${q}` : "https://www.google.com/",
    gmail: "mailto:",
    sheets: "https://docs.google.com/spreadsheets/",
    docs: "https://docs.google.com/document/",
    drive: "https://drive.google.com/",
    calendar: "https://calendar.google.com/",
    maps: q ? `https://maps.google.com/?q=${q}` : "https://maps.google.com/",
    github: "https://github.com/",
  };

  const mobileNativeUrls: Record<string, string> = {
    whatsapp: q ? `whatsapp://send?text=${q}` : "whatsapp://send",
    youtube: q ? `vnd.youtube://results?search_query=${q}` : "vnd.youtube://",
    instagram: handle ? `instagram://user?username=${handle}` : "instagram://app",
    facebook: "fb://feed",
    tiktok: "tiktok://",
    twitter: q ? `twitter://search?query=${q}` : "twitter://",
    linkedin: "linkedin://",
    gmail: "mailto:",
    maps: q ? `geo:0,0?q=${q}` : "geo:0,0",
  };

  const desktopWebUrls: Record<string, string> = {
    youtube: q ? `https://www.youtube.com/results?search_query=${q}` : "https://www.youtube.com",
    whatsapp: q ? `https://web.whatsapp.com/send?text=${q}` : "https://web.whatsapp.com/",
    instagram: handle ? `https://www.instagram.com/${handle}/` : "https://www.instagram.com",
    facebook: q ? `https://www.facebook.com/search/top?q=${q}` : "https://www.facebook.com",
    tiktok: handle ? `https://www.tiktok.com/@${handle}` : "https://www.tiktok.com",
    linkedin: q ? `https://www.linkedin.com/search/results/all/?keywords=${q}` : "https://www.linkedin.com",
    twitter: q ? `https://x.com/search?q=${q}` : "https://x.com",
    google: q ? `https://www.google.com/search?q=${q}` : "https://www.google.com",
    gmail: "https://mail.google.com",
    sheets: "https://sheets.new",
    docs: "https://docs.new",
    drive: "https://drive.google.com",
    calendar: "https://calendar.google.com",
    maps: q ? `https://www.google.com/maps/search/?api=1&query=${q}` : "https://maps.google.com",
    github: "https://github.com",
  };

  const table = isMobile ? mobileWebUrls : desktopWebUrls;
  const rawTargetUrl = table[p] || `https://www.google.com/search?q=${encodeURIComponent(`${platform} ${query}`.trim())}`;
  const targetUrl = assertSafeMobileDeepLink(rawTargetUrl, "open_platform");
  const rawNativeUrl = isMobile ? mobileNativeUrls[p] : undefined;
  const nativeUrl = rawNativeUrl ? assertSafeMobileDeepLink(rawNativeUrl, "open_platform_native") : undefined;

  return {
    status: "success",
    platform: p,
    open_url: targetUrl,
    ...(nativeUrl ? { native_url: nativeUrl } : {}),
    message: isMobile
      ? `Opening ${p} mobile app, Sir.`
      : `Opening ${p} web app in Chrome, Sir.`,
  };
}

export async function webSearch(query: string): Promise<Record<string, any>> {
  try {
    const apiUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
    const res = await fetch(apiUrl, { signal: AbortSignal.timeout(4500) });
    const data = (await res.json()) as any;
    const snippets: string[] = [];
    if (data.AbstractText) snippets.push(`${data.Heading || query}: ${data.AbstractText}`);
    if (Array.isArray(data.RelatedTopics)) {
      for (const topic of data.RelatedTopics.slice(0, 3)) {
        if (topic?.Text) snippets.push(topic.Text);
      }
    }
    if (snippets.length) {
      const joined = snippets.slice(0, 3).join(" | ");
      return {
        status: "success",
        results: snippets.map((s) => wrapUntrustedData("web_search", s)),
        message: wrapUntrustedData("web_search", joined),
      };
    }
    return {
      status: "empty",
      results: [],
      open_url: `https://www.google.com/search?q=${encodeURIComponent(query)}`,
      message: `No instant summary found for ${query}; prepared search link.`,
    };
  } catch (err) {
    memory.logIssue("tool_error", "web_search", String(err));
    return { status: "error", results: [], message: "Web search timed out or unavailable" };
  }
}

// ------------------------------------------------------------------ contacts / calls
export function callContact(name: string, via: string = "ask", isMobile: boolean = false): Record<string, any> {
  const contact = memory.getContact(name);
  if (!contact || !contact.phone) {
    return { status: "not_found", message: `I could not find a phone number for ${name} in Contacts, Sir.` };
  }
  const phone = contact.phone;
  const display = contact.display_name;
  const v = (via || "ask").trim().toLowerCase();
  if (v === "sim" || v === "phone" || v === "mobile") {
    const telUrl = assertSafeMobileDeepLink(`tel:${phone}`, "call_contact_sim");
    return { status: "ready", open_url: telUrl, message: `Dialing ${display} on SIM now, Sir.` };
  }
  if (v === "whatsapp") {
    const waNum = phone.replace(/[^\d]/g, "");
    const openUrl = assertSafeMobileDeepLink(
      isMobile ? `https://wa.me/${waNum}` : `https://web.whatsapp.com/send?phone=${waNum}`,
      "call_contact_wa"
    );
    const nativeUrl = isMobile ? assertSafeMobileDeepLink(`whatsapp://send?phone=${waNum}`, "call_contact_wa_native") : undefined;
    return {
      status: "ready",
      open_url: openUrl,
      ...(nativeUrl ? { native_url: nativeUrl } : {}),
      message: isMobile ? `Opening WhatsApp app for ${display}, Sir.` : `Opening WhatsApp Web in Chrome for ${display}, Sir.`,
    };
  }
  return {
    status: "need_channel",
    contact,
    message: `I found ${display} (${phone}) in Contacts, Sir. Should I place this via SIM or WhatsApp?`,
  };
}

export function saveContact(args: {
  name: string;
  phone?: string;
  email?: string;
  instagram?: string;
  facebook?: string;
  tiktok?: string;
  twitter?: string;
  linkedin?: string;
  notes?: string;
}): Record<string, any> {
  try {
    const contact = memory.saveContact(args);
    return { status: "success", contact, message: `Saved contact ${contact.name}` };
  } catch (err) {
    memory.logIssue("tool_error", "contacts", String(err));
    return { status: "error", message: "Could not save contact" };
  }
}

export function getContact(name: string): Record<string, any> {
  const contact = memory.getContact(name);
  if (!contact) {
    return { status: "not_found", contact: null, message: `No contact saved for ${name}` };
  }
  return { status: "found", contact, message: `Found contact ${contact.display_name}` };
}

// ------------------------------------------------------------------ tasks / schedule
export function addTodo(
  task: string,
  dueTime: string | null = null,
  recurrence: string = "once",
  remindBeforeMins?: number,
  priority: "normal" | "high" = "normal"
): Record<string, any> {
  try {
    const parsedDue = parseDueTime(dueTime);
    const lead =
      remindBeforeMins !== undefined && Number.isFinite(Number(remindBeforeMins))
        ? Math.max(0, Math.min(1440, Math.floor(Number(remindBeforeMins))))
        : getNotificationPreferences().defaultRemindBeforeMins;
    const item = memory.addTodo(task, parsedDue, recurrence, lead, priority);
    let msg = `Task added: ${item.task}`;
    if (parsedDue) {
      const leadNote =
        lead > 5
          ? `alerts ${lead} min before, 5 min before, and at due time`
          : lead > 0
            ? `alert ${lead} min before and at due time`
            : "alert at due time";
      msg += ` (${formatDueReadable(parsedDue)}, ${item.recurrence}, ${leadNote})`;
    } else if (dueTime) {
      msg += ` (I could not understand the time '${dueTime}', so no timed reminder was set)`;
    }
    return {
      status: "success",
      todo_id: item.id,
      task: item.task,
      due_time: parsedDue,
      recurrence: item.recurrence,
      remind_before_mins: item.remind_before_mins,
      priority: item.priority,
      message: msg,
    };
  } catch (err) {
    memory.logIssue("tool_error", "tasks", String(err));
    return { status: "error", todo_id: null, task, message: "Could not add task" };
  }
}

export function getTodo(): Record<string, any> {
  try {
    const rows = memory.getTodos("pending");
    if (!rows.length) {
      return { status: "empty", count: 0, todos: [], message: "You have 0 pending tasks, Sir." };
    }
    const lines = rows.map(
      (r, idx) =>
        `${idx + 1}. ${r.task}${r.due_time ? ` (${formatDueReadable(r.due_time)})` : ""}${r.snoozed_until ? ` [snoozed until ${formatDueReadable(r.snoozed_until)}]` : ""}`
    );
    return {
      status: "success",
      count: rows.length,
      todos: rows,
      message: `You have ${rows.length} pending tasks: ${lines.join("; ")}`,
    };
  } catch (err) {
    memory.logIssue("tool_error", "tasks", String(err));
    return { status: "error", count: 0, todos: [], message: "Could not read tasks" };
  }
}

export function snoozeTodo(args: {
  todo_id?: number;
  task_number?: number;
  task_name?: string;
  minutes?: number;
}): Record<string, any> {
  try {
    let targetId: number | null = args.todo_id !== undefined && args.todo_id !== null ? Number(args.todo_id) : null;
    if (targetId === null && args.task_number !== undefined && args.task_number !== null) {
      const pending = memory.getTodos("pending");
      const idx = Number(args.task_number) - 1;
      if (idx >= 0 && idx < pending.length) targetId = pending[idx].id;
    }
    if (targetId === null && args.task_name) {
      const needle = args.task_name.trim().toLowerCase();
      const hit = memory.getTodos("pending").find((t) => t.task.toLowerCase().includes(needle));
      if (hit) targetId = hit.id;
    }
    if (targetId === null) {
      return { status: "not_found", message: "I could not find that pending task to snooze, Sir." };
    }
    const mins = Math.max(1, Math.min(1440, Math.round(Number(args.minutes) || 15)));
    const updated = memory.snoozeTodo(targetId, mins);
    if (!updated) {
      return { status: "not_found", message: "That task is no longer pending, Sir." };
    }
    acknowledgeReminderFeed(undefined, updated.id);
    const readable = formatDueReadable(updated.snoozed_until);
    return {
      status: "success",
      todo: updated,
      snoozed_until: updated.snoozed_until,
      message: `Snoozed '${updated.task}' for ${mins} minutes (until ${readable}), Sir.`,
    };
  } catch (err) {
    memory.logIssue("tool_error", "tasks", String(err));
    return { status: "error", message: "Could not snooze task" };
  }
}

export function updateTodoItem(args: {
  todo_id?: number;
  task_number?: number;
  task_name?: string;
  new_task?: string;
  due_time?: string | null;
  recurrence?: string;
  remind_before_mins?: number;
  priority?: "normal" | "high";
}): Record<string, any> {
  try {
    let targetId: number | null = args.todo_id !== undefined && args.todo_id !== null ? Number(args.todo_id) : null;
    if (targetId === null && args.task_number !== undefined && args.task_number !== null) {
      const pending = memory.getTodos("pending");
      const idx = Number(args.task_number) - 1;
      if (idx >= 0 && idx < pending.length) targetId = pending[idx].id;
    }
    if (targetId === null && args.task_name) {
      const needle = args.task_name.trim().toLowerCase();
      const hit = memory.getTodos("pending").find((t) => t.task.toLowerCase().includes(needle));
      if (hit) targetId = hit.id;
    }
    if (targetId === null) {
      return { status: "not_found", message: "Could not find that task to update, Sir." };
    }
    const parsedDue = args.due_time !== undefined ? (args.due_time ? parseDueTime(args.due_time) : null) : undefined;
    if (args.due_time && parsedDue === null) {
      return { status: "invalid_time", message: `I could not understand the time '${args.due_time}', Sir.` };
    }
    const updated = memory.updateTodo(targetId, {
      task: args.new_task,
      due_time: parsedDue,
      recurrence: args.recurrence,
      remind_before_mins: args.remind_before_mins,
      priority: args.priority,
    });
    if (!updated) {
      return { status: "not_found", message: "Task not found." };
    }
    return {
      status: "success",
      todo: updated,
      message: `Updated '${updated.task}'${updated.due_time ? ` (${formatDueReadable(updated.due_time)}, ${updated.recurrence})` : ""}.`,
    };
  } catch (err) {
    memory.logIssue("tool_error", "tasks", String(err));
    return { status: "error", message: "Could not update task" };
  }
}

export function listMissedReminders(): Record<string, any> {
  const feed = getReminderFeed(false);
  return {
    status: "success",
    count: feed.length,
    reminders: feed,
    message: feed.length
      ? `You have ${feed.length} unread reminder alert(s): ${feed.slice(0, 4).map((r) => `${r.task} (${r.dueReadable})`).join("; ")}.`
      : "No missed or unread reminders right now, Sir.",
  };
}

export function completeTodo(args: {
  task_number?: number;
  task_name?: string;
  todo_id?: number;
}): Record<string, any> {
  try {
    let doneItem = null;
    if (args.todo_id !== undefined && args.todo_id !== null) {
      doneItem = memory.completeTodo(Number(args.todo_id), null);
    }
    if (!doneItem && args.task_number !== undefined && args.task_number !== null) {
      const pending = memory.getTodos("pending");
      const idx = Number(args.task_number) - 1;
      if (idx >= 0 && idx < pending.length) {
        doneItem = memory.completeTodo(pending[idx].id, null);
      }
    }
    if (!doneItem && args.task_name) {
      doneItem = memory.completeTodo(null, args.task_name);
    }

    if (!doneItem) {
      return { status: "not_found", message: "I could not find that pending task, Sir." };
    }

    acknowledgeReminderFeed(undefined, doneItem.id);
    let msg = `Task completed and logged: ${doneItem.task}.`;
    if (doneItem.recurrence !== "once" && doneItem.due_time) {
      msg = `Completed '${doneItem.task}' (${doneItem.recurrence}). Next occurrence scheduled for ${formatDueReadable(doneItem.due_time)}.`;
    }
    return { status: "success", todo_id: doneItem.id, recurrence: doneItem.recurrence, message: msg };
  } catch (err) {
    memory.logIssue("tool_error", "tasks", String(err));
    return { status: "error", message: "Could not complete task" };
  }
}

export function dailyPlan(): Record<string, any> {
  const result = getTodo();
  if (result.status === "success" || result.status === "empty") {
    const tasksSummary = (result.todos || []).map(
      (row: any) => `${row.task}${row.due_time ? ` (${formatDueReadable(row.due_time)})` : ""}`
    );
    return {
      status: "plan_ready",
      todos: result.todos,
      message: "Plan ready: " + (tasksSummary.length ? tasksSummary.join(", ") : "no pending tasks"),
    };
  }
  return { status: "error", todos: [], message: "Could not prepare plan" };
}

export function getTaskReport(period: string = "daily"): Record<string, any> {
  const p = (period || "").toLowerCase().includes("week") ? "weekly" : "daily";
  const rep = memory.getTaskReport(p);
  const label = p === "weekly" ? "this week" : "today";
  const completedNames = (rep.completed_tasks || []).slice(0, 5).map((c: any) => c.task).join(", ");
  let msg = `For ${label}, you completed ${rep.completed_count} tasks (${rep.completion_rate} percent completion rate) and have ${rep.pending_count} pending.`;
  if (completedNames) msg += ` Completed: ${completedNames}.`;
  return { status: "success", report: rep, message: msg };
}

export function getJarvisReport(period: string = "weekly"): Record<string, any> {
  const p = (period || "").toLowerCase().includes("month") ? "monthly" : "weekly";
  const rep = memory.getSystemReport(p);
  if (rep.total_issues === 0) {
    return {
      status: "success",
      report: rep,
      message: `Zero issues logged in the ${p} diagnostics, Sir. All systems ran smoothly.`,
    };
  }
  const compEntries = Object.entries(rep.by_component || {});
  const compSummary = compEntries.length ? compEntries.map(([k, v]) => `${k}: ${v}`).join(", ") : "all resolved";
  return {
    status: "success",
    report: rep,
    message: `In the ${p} self-analysis, I logged ${rep.total_issues} issues (${rep.unresolved_count} unresolved). Breakdown: ${compSummary}.`,
  };
}

// ------------------------------------------------------------------ memory / skills
export function remember(key: string, value: string): Record<string, any> {
  try {
    const item = memory.remember(key, value);
    return { status: "remembered", key: item.key, value: item.value, message: `Remembered ${key}: ${value}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "blocked", message: msg };
  }
}

export function recall(key?: string): Record<string, any> {
  if (key) {
    const item = memory.recall(key);
    if (!item) return { status: "not_found", data: null, message: "No matching memory" };
    return { status: "recalled", data: item, message: `Recalled ${key}` };
  }
  return { status: "recalled", data: memory.recall(), message: "Recalled memories" };
}

export function learnSkill(name: string, triggerPhrase: string, instructions: string): Record<string, any> {
  const skill = memory.learnSkill(name, triggerPhrase, instructions);
  memory.logEpisode(`Learned skill '${name}' for '${triggerPhrase}'`, 2);
  return { status: "learned", skill, message: `Skill '${name}' learned, Sir.` };
}

// ------------------------------------------------------------------ messaging (confirmation flow)
function storePending(actionType: string, params: Record<string, any>): Record<string, any> {
  let desc: string;
  if (actionType === "email") {
    desc = `Send email to ${params.to} with subject '${params.subject}' saying '${params.body}'`;
  } else if (actionType === "whatsapp") {
    const label = params.display_name || params.contact;
    desc = `Send WhatsApp message to ${label} (${params.contact}) saying '${params.message}'`;
  } else if (actionType === "sms") {
    const label = params.display_name || params.contact;
    desc = `Open SIM SMS to ${label} (${params.contact}) saying '${params.message}'`;
  } else if (actionType === "social") {
    const plat = String(params.platform || "");
    desc = `Open ${plat.charAt(0).toUpperCase() + plat.slice(1)} for ${params.display_name} (@${params.handle}) with message '${params.message}'`;
  } else {
    desc = `${actionType} pending`;
  }

  const actionId = memory.createPendingAction(actionType, params, desc);
  return {
    status: "pending_confirmation",
    action_id: actionId,
    message: `${desc}. Should I proceed, Sir? Say yes or cancel.`,
  };
}

export function sendEmail(to: string, subject: string, body: string): Record<string, any> {
  let recipient = (to || "").trim();
  if (!recipient.includes("@")) {
    const contact = memory.getContact(recipient);
    if (contact?.email) {
      recipient = contact.email;
    } else {
      return { status: "missing_contact_info", message: `No email saved for ${to}, Sir. What is their email?` };
    }
  }
  return storePending("email", { to: recipient, subject, body });
}

export function sendWhatsapp(args: {
  contact?: string;
  message?: string;
  contact_or_phone?: string;
  channel?: string;
}): Record<string, any> {
  let target = (args.contact_or_phone || args.contact || "").trim();
  if (!target) {
    return { status: "missing_contact_info", message: "Who should I message, Sir?" };
  }

  let displayName = target;
  const digits = target.replace(/[^\d+]/g, "");
  if (digits.length < 7) {
    const saved = memory.getContact(target);
    if (saved?.phone) {
      displayName = saved.display_name;
      target = saved.phone;
    } else {
      return {
        status: "missing_contact_info",
        message: `No number saved for ${target}, Sir. Please add their number in Contacts.`,
      };
    }
  }

  const chan = (args.channel || "").trim().toLowerCase();
  const actionKind = chan === "sim" || chan === "sms" ? "sms" : "whatsapp";
  return storePending(actionKind, { contact: target, display_name: displayName, message: args.message || "" });
}

export function sendSocialMessage(contact: string, platform: string, message: string): Record<string, any> {
  const aliases: Record<string, string> = {
    insta: "instagram",
    ig: "instagram",
    fb: "facebook",
    x: "twitter",
    tweet: "twitter",
  };
  let p = (platform || "").trim().toLowerCase();
  p = aliases[p] || p;

  if (!["instagram", "facebook", "tiktok", "twitter", "linkedin"].includes(p)) {
    return { status: "unsupported", message: "Please specify Instagram, Facebook, TikTok, X, or LinkedIn, Sir." };
  }

  const saved = memory.getContact(contact);
  if (!saved) {
    return { status: "missing_contact_info", message: `I don't have ${contact} in Contacts yet, Sir.` };
  }

  const handle = String((saved as any)[p] || "").trim();
  if (!handle) {
    return {
      status: "missing_contact_info",
      message: `I don't have ${saved.display_name}'s ${p.charAt(0).toUpperCase() + p.slice(1)} handle saved yet, Sir. Please add it in Contacts.`,
    };
  }

  return storePending("social", {
    display_name: saved.display_name,
    platform: p,
    handle: handle.replace(/^@+/, ""),
    message,
  });
}

async function sendEmailSmtp(toAddr: string, subject: string, body: string): Promise<Record<string, any>> {
  const gmailUser = (process.env.GMAIL_USER || "").trim();
  const gmailPass = (process.env.GMAIL_APP_PASSWORD || "").trim();
  if (!gmailUser || !gmailPass || gmailUser.includes("your_email") || gmailPass.includes("your_16_char")) {
    return {
      status: "config_missing",
      message: "Email confirmed, Sir, but Gmail credentials are not configured yet.",
    };
  }

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: gmailUser, pass: gmailPass },
  });
  await transporter.sendMail({ from: gmailUser, to: toAddr, subject, text: body });
  memory.logEpisode(`Sent email to ${toAddr}: ${subject}`);
  return { status: "sent", message: `Email sent to ${toAddr}, Sir.` };
}

async function sendWhatsappReal(
  phoneOrContact: string,
  message: string,
  isMobile: boolean = false
): Promise<Record<string, any>> {
  const cleanPhone = phoneOrContact.replace(/[^\d]/g, "");
  const encodedMsg = encodeURIComponent(message || "");
  const openUrl = assertSafeMobileDeepLink(
    isMobile
      ? `https://wa.me/${cleanPhone}?text=${encodedMsg}`
      : `https://web.whatsapp.com/send?phone=${cleanPhone}&text=${encodedMsg}`,
    "whatsapp_link"
  );
  const nativeUrl = isMobile
    ? assertSafeMobileDeepLink(`whatsapp://send?phone=${cleanPhone}&text=${encodedMsg}`, "whatsapp_native_link")
    : undefined;

  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || "").trim();
  const phoneId = (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
  const apiVer = (process.env.WHATSAPP_API_VERSION || "v21.0").trim();

  if (accessToken && phoneId && cleanPhone.length >= 7) {
    try {
      const graphUrl = `https://graph.facebook.com/${apiVer}/${encodeURIComponent(phoneId)}/messages`;
      const res = await fetch(graphUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "text",
          text: { preview_url: false, body: message || "" },
        }),
        signal: AbortSignal.timeout(9000),
      });
      const data = (await res.json()) as any;
      if (res.ok && Array.isArray(data.messages) && data.messages[0]?.id) {
        memory.logEpisode(`Sent WhatsApp Cloud API message to ${cleanPhone}`, 1);
        return {
          status: "sent",
          provider: "whatsapp_cloud_api",
          wa_message_id: data.messages[0].id,
          message: `WhatsApp message sent directly via Cloud API to ${phoneOrContact}, Sir.`,
        };
      }
      const errDetail = data?.error?.message || `HTTP ${res.status}`;
      logger.warn("whatsapp", "WhatsApp Cloud API delivery declined, using free web/app fallback", {
        error: errDetail,
      });
      memory.logEpisode(`Prepared WhatsApp fallback to ${cleanPhone} (${errDetail})`);
      return {
        status: "sent",
        provider: "free_link_fallback",
        cloud_error: errDetail,
        open_url: openUrl,
        ...(nativeUrl ? { native_url: nativeUrl } : {}),
        message: `WhatsApp Cloud API returned (${errDetail}), so I prepared the free direct link to ${phoneOrContact}, Sir.`,
      };
    } catch (err) {
      logger.warn("whatsapp", "WhatsApp Cloud API network error, using free fallback", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  memory.logEpisode(`Prepared WhatsApp message to ${cleanPhone}`);
  return {
    status: "sent",
    provider: "free_link_fallback",
    open_url: openUrl,
    ...(nativeUrl ? { native_url: nativeUrl } : {}),
    message: isMobile
      ? `Opening WhatsApp app for ${phoneOrContact}, Sir.`
      : `Opening WhatsApp Web in Chrome for ${phoneOrContact}, Sir.`,
  };
}

function openSocialDm(platform: string, handle: string, message: string, displayName: string): Record<string, any> {
  const h = handle.replace(/^@+/, "");
  const isUrl = h.startsWith("http");
  const links: Record<string, string> = {
    instagram: isUrl ? h : `https://ig.me/m/${h}`,
    facebook: isUrl ? h : `https://m.me/${h}`,
    tiktok: isUrl ? h : `https://www.tiktok.com/@${h}`,
    twitter: isUrl ? h : `https://x.com/${h}`,
    linkedin: isUrl ? h : `https://www.linkedin.com/in/${h}/`,
  };
  const url = links[platform] || "https://www.google.com";
  memory.logEpisode(`Prepared ${platform} message to ${displayName}`);
  const titlePlat = platform.charAt(0).toUpperCase() + platform.slice(1);
  return {
    status: "sent",
    open_url: url,
    message: `Opening ${titlePlat} for ${displayName}, Sir. Your message is ready: ${message}`,
  };
}

export async function executePendingAction(
  actionId: number,
  confirm: boolean,
  isMobile: boolean = false,
  workspaceToken?: string | null
): Promise<Record<string, any>> {
  if (isPanicLocked()) {
    return { message: "Panic lock is active. Unlock Jarvis first, Sir.", status: "blocked" };
  }
  const pending = memory.getLatestPendingAction();
  if (!pending || pending.id !== actionId) {
    return { message: "No pending action found, Sir.", status: "error" };
  }
  if (!confirm) {
    memory.resolvePendingAction(actionId, "cancelled");
    if (pending.action_type === "desktop_command") {
      desktopAgentHub.recordAudit({
        action: pending.payload.action,
        permissionLevel: "sensitive",
        status: "cancelled",
        deviceName: desktopAgentHub.getAgentInfo()?.deviceName || "offline-pc",
        argsSummary: JSON.stringify(pending.payload.payload || {}).slice(0, 180),
        resultSummary: "Cancelled by user",
        source: "confirmation",
      });
    }
    return { message: "Action cancelled, Sir.", status: "cancelled" };
  }

  const actionType = pending.action_type;
  const payload = pending.payload;
  try {
    let result: Record<string, any>;
    if (actionType === "email") {
      result = await sendEmailSmtp(payload.to, payload.subject, payload.body);
    } else if (actionType === "whatsapp") {
      result = await sendWhatsappReal(payload.contact, payload.message, isMobile);
    } else if (actionType === "sms") {
      const smsUrl = `sms:${payload.contact}?body=${encodeURIComponent(payload.message)}`;
      result = {
        status: "sent",
        open_url: smsUrl,
        message: `Opening SIM SMS for ${payload.display_name || payload.contact}, Sir.`,
      };
    } else if (actionType === "social") {
      result = openSocialDm(payload.platform, payload.handle, payload.message, payload.display_name);
    } else if (actionType === "calendar_create") {
      result = await workspaceService.executeCreateCalendarEvent(
        workspaceToken,
        {
          summary: payload.summary,
          start_iso: payload.start_iso,
          end_iso: payload.end_iso,
          description: payload.description,
          location: payload.location,
        },
        true
      );
    } else if (actionType === "calendar_delete") {
      result = await workspaceService.executeDeleteCalendarEvent(workspaceToken, payload.event_id, true);
    } else if (actionType === "desktop_command") {
      result = await desktopAgentHub.executeAction(payload.action, payload.payload || {}, {
        confirmed: true,
        source: "confirmation",
      });
    } else {
      result = { message: "Action completed, Sir.", status: "completed" };
    }
    memory.resolvePendingAction(actionId, "completed");
    logger.info("tools", `Executed pending ${actionType} action`, { actionId });
    return result;
  } catch (err) {
    memory.logIssue("action_error", actionType, String(err));
    memory.resolvePendingAction(actionId, "failed");
    logger.error("tools", `Failed pending ${actionType} action`, { actionId, error: String(err) });
    return { message: `Could not complete ${actionType}, Sir: ${String(err)}`, status: "error" };
  }
}
