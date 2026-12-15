import crypto from "crypto";
import { sql } from "drizzle-orm";
import { config } from "../config/index.js";
import db from "../db/index.js";

/** Consent links strictly expire after 48 hours (2 days). */
export const CONSENT_EXPIRY_MS = 48 * 60 * 60 * 1000;

export const CONSENT_TOKEN_REGEX = /^[a-f0-9]{64}$/i;

/**
 * Resolves the Client Portal base URL:
 * - In development (`NODE_ENV !== "production"`), uses `CLIENT_PORTAL_URL` / `ORIGIN_CLIENT_LOCAL`,
 *   or `ORIGIN_CLIENT` if it's already localhost, otherwise defaults to `http://localhost:5174`.
 * - In production, uses `CLIENT_PORTAL_URL` / `ORIGIN_CLIENT` (Vercel URL).
 */
export function resolveClientPortalUrl(): string {
  const explicit = process.env.CLIENT_PORTAL_URL?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }

  const originClient = config.ORIGIN_CLIENT?.trim();

  if (config.NODE_ENV !== "production") {
    const localOverride = process.env.ORIGIN_CLIENT_LOCAL?.trim();
    if (localOverride) {
      return localOverride.replace(/\/+$/, "");
    }
    if (originClient && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(originClient)) {
      return originClient.replace(/\/+$/, "");
    }
    return "http://localhost:5174";
  }

  return (originClient || "https://law-managment-clint-portal.vercel.app").replace(/\/+$/, "");
}

export function generateConsentToken(): { rawToken: string; tokenHash: string } {
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashConsentToken(rawToken);
  return { rawToken, tokenHash };
}

export function hashConsentToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken.trim().toLowerCase()).digest("hex");
}

export function isValidConsentTokenFormat(token: unknown): token is string {
  return typeof token === "string" && CONSENT_TOKEN_REGEX.test(token.trim());
}

export function maskEmailAddress(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) return "***";
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (local.length <= 2) {
    return `${local[0]}***@${domain}`;
  }
  return `${local[0]}${"*".repeat(Math.min(local.length - 2, 5))}${local[local.length - 1]}@${domain}`;
}

export function generateRandomClientPassword(): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "@#$!";
  const all = upper + lower + digits;

  const chars = [
    upper[crypto.randomInt(0, upper.length)],
    lower[crypto.randomInt(0, lower.length)],
    lower[crypto.randomInt(0, lower.length)],
    digits[crypto.randomInt(0, digits.length)],
    digits[crypto.randomInt(0, digits.length)],
    symbols[crypto.randomInt(0, symbols.length)],
  ];

  for (let i = 0; i < 4; i++) {
    chars.push(all[crypto.randomInt(0, all.length)]);
  }

  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }

  return chars.join("");
}

let invitationsInitPromise: Promise<void> | null = null;

/**
 * Idempotently ensures the `client_invitations` table and indexes exist
 * so consent invitations work immediately even before manual Drizzle migrations.
 */
export async function ensureClientInvitationsReady(): Promise<void> {
  if (!invitationsInitPromise) {
    invitationsInitPromise = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS "client_invitations" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
          "office_id" uuid REFERENCES "offices"("id") ON DELETE SET NULL,
          "invited_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
          "email" varchar(255) NOT NULL,
          "first_name" varchar(255) NOT NULL,
          "last_name" varchar(255),
          "phone" varchar(20),
          "address" varchar(500),
          "city" varchar(100),
          "state" varchar(100),
          "country" varchar(100),
          "company_name" varchar(255),
          "notes" text,
          "password_hash" varchar(255),
          "token_hash" varchar(128) NOT NULL UNIQUE,
          "status" varchar(30) NOT NULL DEFAULT 'pending',
          "expires_at" timestamp NOT NULL,
          "responded_at" timestamp,
          "accepted_client_id" uuid REFERENCES "clients"("id") ON DELETE SET NULL,
          "created_at" timestamp DEFAULT now() NOT NULL,
          "updated_at" timestamp DEFAULT now() NOT NULL
        )
      `);

      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS "idx_client_invitations_tenant_status"
        ON "client_invitations" ("tenant_id", "status")
      `);

      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS "idx_client_invitations_tenant_email"
        ON "client_invitations" ("tenant_id", LOWER("email"))
      `);
    })().catch((err) => {
      invitationsInitPromise = null;
      throw err;
    });
  }

  return invitationsInitPromise;
}
