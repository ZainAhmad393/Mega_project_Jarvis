export const ENV_DEFAULT_TIMEZONE = (process.env.APP_TIMEZONE || "").trim();

let activeTimezoneProvider: (() => string) | null = null;

export function setActiveTimezoneProvider(provider: () => string): void {
  activeTimezoneProvider = provider;
}

export function isValidTimeZone(tz?: string | null): boolean {
  const clean = String(tz || "").trim();
  if (!clean) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: clean });
    return true;
  } catch {
    return false;
  }
}

export function getActiveTimezone(): string {
  const provided = activeTimezoneProvider?.();
  if (provided && isValidTimeZone(provided)) return provided;
  if (ENV_DEFAULT_TIMEZONE && isValidTimeZone(ENV_DEFAULT_TIMEZONE)) return ENV_DEFAULT_TIMEZONE;
  return "UTC";
}

// Keep APP_TIMEZONE export for backward compatibility (resolves dynamically via env if valid else UTC)
export const APP_TIMEZONE = isValidTimeZone(ENV_DEFAULT_TIMEZONE) ? ENV_DEFAULT_TIMEZONE : "UTC";

export interface ZonedTimeParts {
  timeZone: string;
  tzAbbrev: string;
  utcOffsetMinutes: number;
  utcOffsetLabel: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  hourFloat: number;
  weekday: string;
  shortDate: string;
  localTime: string;
  isoMinutes: string;
  isoSeconds: string;
  greeting: string;
}

export function getGreetingByHour(hour: number): string {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  if (h >= 5 && h < 12) return "Good morning";
  if (h >= 12 && h < 17) return "Good afternoon";
  if (h >= 17 && h < 21) return "Good evening";
  return "Good night";
}

export function formatUtcOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(Math.round(offsetMinutes));
  const hrs = String(Math.floor(abs / 60)).padStart(2, "0");
  const mins = String(abs % 60).padStart(2, "0");
  return `UTC${sign}${hrs}:${mins}`;
}

export function getUtcOffsetMinutes(timeZone: string = getActiveTimezone(), dateInput: Date = new Date()): number {
  const safeTz = isValidTimeZone(timeZone) ? timeZone : "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: safeTz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(dateInput);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
    const rawHour = get("hour");
    const hour = rawHour === 24 ? 0 : rawHour;
    const zonedAsUtcMs = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      hour,
      get("minute"),
      get("second")
    );
    const actualSecUtcMs = Math.floor(dateInput.getTime() / 1000) * 1000;
    return Math.round((zonedAsUtcMs - actualSecUtcMs) / 60_000);
  } catch {
    return 0;
  }
}

export function getTimeZoneAbbrev(timeZone: string = getActiveTimezone(), dateInput: Date = new Date()): string {
  const safeTz = isValidTimeZone(timeZone) ? timeZone : "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: safeTz,
      timeZoneName: "short",
    }).formatToParts(dateInput);
    const tzName = parts.find((p) => p.type === "timeZoneName")?.value?.trim();
    if (tzName && !/^GMT[+-]/.test(tzName)) {
      return tzName;
    }
    if (safeTz === "Asia/Karachi") return "PKT";
    if (safeTz === "Asia/Dubai") return "GST";
    return tzName || formatUtcOffset(getUtcOffsetMinutes(safeTz, dateInput));
  } catch {
    return "UTC";
  }
}

export function getZonedParts(
  timeZone: string = getActiveTimezone(),
  dateInput: Date = new Date()
): ZonedTimeParts {
  const safeTz = isValidTimeZone(timeZone) ? timeZone : "UTC";
  const pad = (n: number) => String(n).padStart(2, "0");
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: safeTz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "long",
      hour12: false,
    }).formatToParts(dateInput);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || "00";
    const year = Number(get("year"));
    const month = Number(get("month"));
    const day = Number(get("day"));
    const rawHour = Number(get("hour"));
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = Number(get("minute"));
    const second = Number(get("second"));
    const weekday = get("weekday") || "Today";

    const shortDate = new Intl.DateTimeFormat("en-US", {
      timeZone: safeTz,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(dateInput);

    const utcOffsetMinutes = getUtcOffsetMinutes(safeTz, dateInput);
    const tzAbbrev = getTimeZoneAbbrev(safeTz, dateInput);
    const utcOffsetLabel = formatUtcOffset(utcOffsetMinutes);
    const ampm = hour >= 12 ? "PM" : "AM";
    const localTime = `${hour % 12 || 12}:${pad(minute)} ${ampm}`;
    const isoMinutes = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
    const isoSeconds = `${isoMinutes}:${pad(second)}`;

    return {
      timeZone: safeTz,
      tzAbbrev,
      utcOffsetMinutes,
      utcOffsetLabel,
      year,
      month,
      day,
      hour,
      minute,
      second,
      hourFloat: hour + minute / 60,
      weekday,
      shortDate,
      localTime,
      isoMinutes,
      isoSeconds,
      greeting: getGreetingByHour(hour),
    };
  } catch {
    const d = dateInput;
    const hour = d.getUTCHours();
    const minute = d.getUTCMinutes();
    const second = d.getUTCSeconds();
    const ampm = hour >= 12 ? "PM" : "AM";
    const isoMinutes = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(hour)}:${pad(minute)}`;
    return {
      timeZone: "UTC",
      tzAbbrev: "UTC",
      utcOffsetMinutes: 0,
      utcOffsetLabel: "UTC+00:00",
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour,
      minute,
      second,
      hourFloat: hour + minute / 60,
      weekday: d.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long" }),
      shortDate: d.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }),
      localTime: `${hour % 12 || 12}:${pad(minute)} ${ampm}`,
      isoMinutes,
      isoSeconds: `${isoMinutes}:${pad(second)}`,
      greeting: getGreetingByHour(hour),
    };
  }
}

/**
 * Converts a wall-clock string ("YYYY-MM-DDTHH:mm[:ss]") in the given IANA timezone
 * into a true UTC Date instant. If the input already carries an explicit offset ("Z" or "+HH:MM"),
 * parses it directly as a UTC instant.
 */
export function parseWallTimeInZone(input: string, timeZone: string = getActiveTimezone()): Date | null {
  const raw = String(input || "").trim();
  if (!raw) return null;

  if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(raw)) {
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) {
    const fallback = new Date(raw);
    return Number.isNaN(fallback.getTime()) ? null : fallback;
  }

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6] || "0");
  const safeTz = isValidTimeZone(timeZone) ? timeZone : "UTC";

  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = new Date(targetAsUtc);
  for (let i = 0; i < 3; i++) {
    const offsetMins = getUtcOffsetMinutes(safeTz, guess);
    const nextMs = targetAsUtc - offsetMins * 60_000;
    if (Math.abs(nextMs - guess.getTime()) < 1000) {
      guess = new Date(nextMs);
      break;
    }
    guess = new Date(nextMs);
  }
  return Number.isNaN(guess.getTime()) ? null : guess;
}

export function formatIsoWithOffset(dateInput: Date = new Date(), timeZone: string = getActiveTimezone()): string {
  const z = getZonedParts(timeZone, dateInput);
  const sign = z.utcOffsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(Math.round(z.utcOffsetMinutes));
  const hrs = String(Math.floor(abs / 60)).padStart(2, "0");
  const mins = String(abs % 60).padStart(2, "0");
  return `${z.isoSeconds}${sign}${hrs}:${mins}`;
}

export function toUtcIsoSeconds(dt: Date = new Date()): string {
  return dt.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function localNow(): Date {
  return new Date();
}

export function toLocalIsoMinutes(dt: Date = new Date(), timeZone: string = getActiveTimezone()): string {
  return getZonedParts(timeZone, dt).isoMinutes;
}

export function toLocalIsoSeconds(dt: Date = new Date(), timeZone: string = getActiveTimezone()): string {
  return getZonedParts(timeZone, dt).isoSeconds;
}
