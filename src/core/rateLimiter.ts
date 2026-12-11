import { Request, Response, NextFunction, RequestHandler } from "express";

export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  keyPrefix?: string;
  message?: string;
}

interface BucketEntry {
  timestamps: number[];
}

export class SlidingWindowLimiter {
  private buckets = new Map<string, BucketEntry>();
  private readonly windowMs: number;
  private readonly max: number;
  private readonly keyPrefix: string;

  constructor(opts: { windowMs: number; max: number; keyPrefix?: string }) {
    this.windowMs = Math.max(1000, opts.windowMs);
    this.max = Math.max(1, opts.max);
    this.keyPrefix = opts.keyPrefix || "rl";

    const timer = setInterval(() => this.prune(), Math.min(this.windowMs, 60_000));
    if (typeof timer.unref === "function") timer.unref();
  }

  consume(key: string): { allowed: boolean; remaining: number; resetSec: number; retryAfterSec: number } {
    const now = Date.now();
    const fullKey = `${this.keyPrefix}:${key}`;
    const entry = this.buckets.get(fullKey) || { timestamps: [] };
    entry.timestamps = entry.timestamps.filter((t) => now - t < this.windowMs);

    if (entry.timestamps.length >= this.max) {
      const oldest = entry.timestamps[0] || now;
      const retryMs = Math.max(1000, this.windowMs - (now - oldest));
      const retryAfterSec = Math.ceil(retryMs / 1000);
      this.buckets.set(fullKey, entry);
      return {
        allowed: false,
        remaining: 0,
        resetSec: retryAfterSec,
        retryAfterSec,
      };
    }

    entry.timestamps.push(now);
    this.buckets.set(fullKey, entry);
    const remaining = Math.max(0, this.max - entry.timestamps.length);
    const resetSec = Math.ceil(this.windowMs / 1000);
    return { allowed: true, remaining, resetSec, retryAfterSec: 0 };
  }

  reset(key: string): void {
    this.buckets.delete(`${this.keyPrefix}:${key}`);
  }

  private prune(): void {
    const now = Date.now();
    for (const [k, entry] of this.buckets.entries()) {
      entry.timestamps = entry.timestamps.filter((t) => now - t < this.windowMs);
      if (entry.timestamps.length === 0) {
        this.buckets.delete(k);
      }
    }
  }
}

export function getClientIp(req: Request): string {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

export function rateLimitMiddleware(opts: RateLimiterOptions): RequestHandler {
  const limiter = new SlidingWindowLimiter(opts);
  const message = opts.message || "Rate limit exceeded. Please wait briefly before retrying.";

  return (req: Request, res: Response, next: NextFunction) => {
    const ip = getClientIp(req);
    const result = limiter.consume(ip);

    res.setHeader("X-RateLimit-Limit", String(opts.max));
    res.setHeader("X-RateLimit-Remaining", String(result.remaining));
    res.setHeader("X-RateLimit-Reset", String(result.resetSec));

    if (!result.allowed) {
      res.setHeader("Retry-After", String(result.retryAfterSec));
      res.status(429).json({
        error: "RATE_LIMIT_EXCEEDED",
        detail: message,
        retry_after_sec: result.retryAfterSec,
      });
      return;
    }

    next();
  };
}
