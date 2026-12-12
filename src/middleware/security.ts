import { Request, Response, NextFunction } from "express";
import { config } from "../config/index.js";

/**
 * Checks whether a CORS origin is allowed.
 * In development, localhost / LAN / Expo origins are permitted.
 * In production, only explicitly configured origins are permitted (no wildcard *.vercel.app).
 */
export function isAllowedOrigin(origin?: string): boolean {
  if (!origin) return true; // Mobile apps, curl, server-to-server
  if (config.NODE_ENV !== "production") {
    return true;
  }

  const allowedOrigins = [
    config.ORIGIN_FRONTEND,
    config.ORIGIN_CLIENT,
    config.ORIGIN_ADMIN,
    ...(process.env.ALLOWED_ORIGINS
      ? process.env.ALLOWED_ORIGINS.split(",").map((s) => s.trim())
      : []),
  ].filter(Boolean) as string[];

  return allowedOrigins.includes(origin);
}

/**
 * Sets baseline HTTP security headers (equivalent to core Helmet protections).
 */
export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (config.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
}

interface RateLimitOptions {
  windowMs: number;
  max: number;
  message?: string;
}

/**
 * Zero-dependency in-memory IP rate limiter for sensitive endpoints (auth, OTP, password, AI).
 */
export function createRateLimiter({
  windowMs,
  max,
  message = "Too many requests. Please try again later.",
}: RateLimitOptions) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  // Periodically prune expired entries to prevent memory growth
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }, Math.min(windowMs, 5 * 60 * 1000));
  if (typeof cleanupTimer.unref === "function") {
    cleanupTimer.unref();
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const ip =
      (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
      req.ip ||
      req.socket.remoteAddress ||
      "unknown";
    const now = Date.now();
    const record = hits.get(ip);

    if (!record || now >= record.resetAt) {
      hits.set(ip, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }

    if (record.count >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({
        success: false,
        message,
      });
      return;
    }

    record.count += 1;
    next();
  };
}
