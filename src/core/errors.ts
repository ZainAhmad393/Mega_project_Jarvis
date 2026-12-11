import { Request, Response, NextFunction, RequestHandler } from "express";
import { logger } from "./logger.js";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(message: string, statusCode: number = 500, code: string = "INTERNAL_ERROR", details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 400, "VALIDATION_ERROR", details);
  }
}

export class AuthError extends AppError {
  constructor(message: string = "Authentication required") {
    super(message, 401, "AUTH_ERROR");
  }
}

export class NotFoundError extends AppError {
  constructor(message: string = "Resource not found") {
    super(message, 404, "NOT_FOUND");
  }
}

export class RateLimitError extends AppError {
  public readonly retryAfterSec: number;
  constructor(message: string = "Too many requests", retryAfterSec: number = 60) {
    super(message, 429, "RATE_LIMIT_EXCEEDED", { retryAfterSec });
    this.retryAfterSec = retryAfterSec;
  }
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function globalErrorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const reqId = res.getHeader("X-Request-ID") || req.headers["x-request-id"] || undefined;

  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      logger.error("http", err.message, { code: err.code, path: req.path, reqId });
    } else {
      logger.warn("http", err.message, { code: err.code, statusCode: err.statusCode, path: req.path, reqId });
    }
    if (err instanceof RateLimitError) {
      res.setHeader("Retry-After", String(err.retryAfterSec));
    }
    res.status(err.statusCode).json({
      error: err.code,
      detail: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }

  const msg = err instanceof Error ? err.message : String(err);
  logger.error("http", "Unhandled route exception", {
    path: req.path,
    method: req.method,
    reqId,
    error: msg,
  });

  res.status(500).json({
    error: "INTERNAL_ERROR",
    detail: "An unexpected server error occurred, Sir.",
  });
}
