import { and, eq, inArray } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import db from "../db/index.js";
import { caseClients, cases, clientProfiles } from "../db/schema/index.js";
import { AppError } from "./errorHandler.js";
import { ensureClientProfilesReady } from "../utils/tenantClientProfile.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (val: unknown): val is string =>
  typeof val === "string" && UUID_REGEX.test(val.trim());

/**
 * Reusable chamber-side tenant ownership guard middleware.
 *
 * Inspects `caseId`, `clientId`, and `clients[].clientId` on incoming requests
 * and ensures every referenced resource actually belongs to `req.user.tenantId`
 * (via `cases.tenantId` and `client_profiles.tenantId`) without modifying any
 * existing controller logic.
 */
export const verifyTenantResourceOwnership = async (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  try {
    const tenantId = req.user?.tenantId;
    if (!tenantId) {
      return next();
    }

    // 1. Validate caseId ownership if present in body or params
    const candidateCaseId = req.body?.caseId ?? req.params?.caseId;
    if (isUuid(candidateCaseId)) {
      const caseRow = await db.query.cases.findFirst({
        where: and(
          eq(cases.id, candidateCaseId.trim()),
          eq(cases.tenantId, tenantId),
        ),
        columns: { id: true },
      });

      if (!caseRow) {
        return next(new AppError("Case not found in your chamber", 404));
      }
    }

    // 2. Collect any client IDs referenced in body (`clientId` or `clients[].clientId`)
    const clientIds: string[] = [];
    if (isUuid(req.body?.clientId)) {
      clientIds.push(req.body.clientId.trim());
    }
    if (Array.isArray(req.body?.clients)) {
      for (const item of req.body.clients) {
        if (isUuid(item?.clientId)) {
          clientIds.push(item.clientId.trim());
        } else if (isUuid(item)) {
          clientIds.push(item.trim());
        }
      }
    }

    const uniqueClientIds = [...new Set(clientIds)];
    if (uniqueClientIds.length > 0) {
      await ensureClientProfilesReady();
      const matchedProfiles = await db
        .select({ identityId: clientProfiles.identityId })
        .from(clientProfiles)
        .where(
          and(
            eq(clientProfiles.tenantId, tenantId),
            inArray(clientProfiles.identityId, uniqueClientIds),
          ),
        );

      const matchedSet = new Set(matchedProfiles.map((p) => p.identityId));
      const unauthorizedClient = uniqueClientIds.find(
        (id) => !matchedSet.has(id),
      );
      if (unauthorizedClient) {
        return next(
          new AppError(
            "One or more selected clients do not belong to your chamber",
            404,
          ),
        );
      }
    }

    return next();
  } catch (error) {
    return next(error);
  }
};

/**
 * Reusable Client Portal guard middleware:
 * When a client submits a `caseId` (e.g., booking an appointment), verifies
 * that this client is actually assigned to that case via `case_clients`.
 */
export const verifyClientPortalCaseAccess = async (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  try {
    const clientId = req.clientUser?.clientId;
    const candidateCaseId = req.body?.caseId;

    if (!clientId || !candidateCaseId) {
      return next();
    }

    if (!isUuid(candidateCaseId)) {
      return next(new AppError("Invalid case ID", 400));
    }

    const access = await db.query.caseClients.findFirst({
      where: and(
        eq(caseClients.caseId, candidateCaseId.trim()),
        eq(caseClients.clientId, clientId),
      ),
      columns: { caseId: true },
    });

    if (!access) {
      return next(
        new AppError("Access denied: You are not assigned to this case", 403),
      );
    }

    return next();
  } catch (error) {
    return next(error);
  }
};

// Lightweight sliding-window rate limiter for `GET /clients/lookup-email` (40 req/min per user)
const lookupTimestampsByUser = new Map<string, number[]>();
const LOOKUP_WINDOW_MS = 60_000;
const LOOKUP_MAX_REQUESTS = 40;

export const rateLimitClientEmailLookup = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const userId = req.user?.userId || req.ip || "anonymous";
  const now = Date.now();
  const recent = (lookupTimestampsByUser.get(userId) || []).filter(
    (ts) => now - ts < LOOKUP_WINDOW_MS,
  );

  if (recent.length >= LOOKUP_MAX_REQUESTS) {
    return res.status(429).json({
      success: false,
      message: "Too many email lookups. Please wait a moment and try again.",
    });
  }

  recent.push(now);
  lookupTimestampsByUser.set(userId, recent);

  // Periodic cleanup to prevent unbounded memory growth
  if (lookupTimestampsByUser.size > 5000) {
    for (const [key, timestamps] of lookupTimestampsByUser.entries()) {
      const active = timestamps.filter((ts) => now - ts < LOOKUP_WINDOW_MS);
      if (active.length === 0) {
        lookupTimestampsByUser.delete(key);
      } else {
        lookupTimestampsByUser.set(key, active);
      }
    }
  }

  return next();
};

// Strict sliding-window rate limiter for public `/client-portal/consent/*` endpoints (15 req / 15 min per IP)
const consentTimestampsByIp = new Map<string, number[]>();
const CONSENT_WINDOW_MS = 15 * 60 * 1000;
const CONSENT_MAX_REQUESTS = 15;

export const rateLimitClientConsent = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const ip =
    (typeof req.headers["x-forwarded-for"] === "string"
      ? req.headers["x-forwarded-for"].split(",")[0]?.trim()
      : undefined) ||
    req.ip ||
    "unknown";
  const now = Date.now();
  const recent = (consentTimestampsByIp.get(ip) || []).filter(
    (ts) => now - ts < CONSENT_WINDOW_MS,
  );

  if (recent.length >= CONSENT_MAX_REQUESTS) {
    return res.status(429).json({
      success: false,
      message: "Too many requests. Please wait a few minutes before trying again.",
    });
  }

  recent.push(now);
  consentTimestampsByIp.set(ip, recent);

  if (consentTimestampsByIp.size > 5000) {
    for (const [key, timestamps] of consentTimestampsByIp.entries()) {
      const active = timestamps.filter((ts) => now - ts < CONSENT_WINDOW_MS);
      if (active.length === 0) {
        consentTimestampsByIp.delete(key);
      } else {
        consentTimestampsByIp.set(key, active);
      }
    }
  }

  return next();
};
