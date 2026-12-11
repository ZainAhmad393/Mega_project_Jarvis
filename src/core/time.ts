export const APP_TIMEZONE = (process.env.APP_TIMEZONE || "Asia/Karachi").trim() || "Asia/Karachi";

export interface ZonedTimeParts {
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
}

export function getZonedParts(timeZone: string = APP_TIMEZONE, dateInput: Date = new Date()): ZonedTimeParts {
  const pad = (n: number) => String(n).padStart(2, "0");
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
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
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(dateInput);

    const ampm = hour >= 12 ? "PM" : "AM";
    const localTime = `${hour % 12 || 12}:${pad(minute)} ${ampm}`;
    const isoMinutes = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
    const isoSeconds = `${isoMinutes}:${pad(second)}`;
    return {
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
    };
  } catch {
    const d = dateInput;
    const hour = d.getHours();
    const minute = d.getMinutes();
    const ampm = hour >= 12 ? "PM" : "AM";
    const isoMinutes = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(hour)}:${pad(minute)}`;
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour,
      minute,
      second: d.getSeconds(),
      hourFloat: hour + minute / 60,
      weekday: d.toLocaleDateString("en-US", { weekday: "long" }),
      shortDate: d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }),
      localTime: `${hour % 12 || 12}:${pad(minute)} ${ampm}`,
      isoMinutes,
      isoSeconds: `${isoMinutes}:${pad(d.getSeconds())}`,
    };
  }
}

export function localNow(): Date {
  const z = getZonedParts(APP_TIMEZONE);
  const pad = (n: number) => String(n).padStart(2, "0");
  return new Date(`${z.year}-${pad(z.month)}-${pad(z.day)}T${pad(z.hour)}:${pad(z.minute)}:${pad(z.second)}`);
}

export function toLocalIsoMinutes(dt: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function toLocalIsoSeconds(dt: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${toLocalIsoMinutes(dt)}:${pad(dt.getSeconds())}`;
}
