export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function resolveMinLevel(): LogLevel {
  const raw = String(process.env.LOG_LEVEL || "info").trim().toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") {
    return raw;
  }
  return "info";
}

function redactSecrets(input: unknown): unknown {
  if (typeof input === "string") {
    return input
      .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "AIza***REDACTED***")
      .replace(/\bgsk_[0-9A-Za-z_-]{16,}\b/g, "gsk_***REDACTED***")
      .replace(/\bsk-[0-9A-Za-z_-]{16,}\b/g, "sk-***REDACTED***")
      .replace(/\bghp_[0-9A-Za-z]{20,}\b/g, "ghp_***REDACTED***")
      .replace(/\bEAA[0-9A-Za-z]{20,}\b/g, "EAA***REDACTED***")
      .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "eyJ***JWT***")
      .replace(/postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/gi, "postgres://***:***@")
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***REDACTED***")
      .replace(/\b\d{5}-\d{7}-\d\b/g, "*****-*******-*")
      .replace(/\b([A-Za-z0-9._%+-]{2})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, "$1***@$2")
      .replace(/\b(otp|code|pin)\s*(?:is|:|=)\s*\d{4,8}\b/gi, "$1=***REDACTED***")
      .replace(/(?<!\w)(\+?\d[\d\s-]{8,14}\d)(?!\w)/g, (m) => {
        const d = m.replace(/\D/g, "");
        return d.length >= 10 ? `${d.slice(0, 3)}***${d.slice(-2)}` : m;
      });
  }
  if (Array.isArray(input)) {
    return input.map((item) => redactSecrets(item));
  }
  if (input && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      if (/key|token|secret|password|authorization|cookie|pin|otp|cvv|cnic/i.test(k)) {
        out[k] = "***REDACTED***";
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return input;
}

class StructuredLogger {
  private write(level: LogLevel, component: string, message: string, meta?: Record<string, unknown>): void {
    const minLevel = resolveMinLevel();
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[minLevel]) return;

    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: level.toUpperCase(),
      component,
      msg: redactSecrets(message),
    };
    if (meta && Object.keys(meta).length > 0) {
      entry.meta = redactSecrets(meta);
    }

    const line =
      process.env.NODE_ENV === "production"
        ? JSON.stringify(entry)
        : `[${entry.ts}] [${entry.level}] [${component}] ${String(entry.msg)}${
            entry.meta ? ` ${JSON.stringify(entry.meta)}` : ""
          }`;

    if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  debug(component: string, message: string, meta?: Record<string, unknown>): void {
    this.write("debug", component, message, meta);
  }

  info(component: string, message: string, meta?: Record<string, unknown>): void {
    this.write("info", component, message, meta);
  }

  warn(component: string, message: string, meta?: Record<string, unknown>): void {
    this.write("warn", component, message, meta);
  }

  error(component: string, message: string, meta?: Record<string, unknown>): void {
    this.write("error", component, message, meta);
  }
}

export const logger = new StructuredLogger();
