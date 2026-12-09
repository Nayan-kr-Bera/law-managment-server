import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Request } from "express";
import db from "../db/index.js";
import { clientProfiles, offices } from "../db/schema/index.js";

let initPromise: Promise<void> | null = null;

/**
 * Ensures `client_profiles` has all tenant-specific profile columns and runs
 * a one-time idempotent backfill for legacy `clients` rows that were created
 * before `client_profiles` was populated.
 *
 * Uses `clients.legacy_profile_backfilled` so once a client has been backfilled
 * (or newly created), deleting a tenant's `client_profiles` row will NEVER be
 * resurrected on future server restarts.
 */
export async function ensureClientProfilesReady(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      await db.execute(sql`
        ALTER TABLE "client_profiles"
          ADD COLUMN IF NOT EXISTS "first_name" varchar(255),
          ADD COLUMN IF NOT EXISTS "last_name" varchar(255),
          ADD COLUMN IF NOT EXISTS "phone" varchar(20),
          ADD COLUMN IF NOT EXISTS "address" varchar(500),
          ADD COLUMN IF NOT EXISTS "city" varchar(100),
          ADD COLUMN IF NOT EXISTS "state" varchar(100),
          ADD COLUMN IF NOT EXISTS "country" varchar(100)
      `);

      await db.execute(sql`
        ALTER TABLE "clients"
          ADD COLUMN IF NOT EXISTS "legacy_profile_backfilled" boolean NOT NULL DEFAULT false
      `);

      // 1. Backfill missing client_profiles for legacy clients (where legacy_profile_backfilled = false)
      //    from invoices, cases, appointments, or creator's default tenant scope.
      await db.execute(sql`
        WITH candidate_links AS (
          SELECT DISTINCT inv."client_id" AS identity_id, inv."tenant_id" AS tenant_id, inv."office_id" AS office_id
          FROM "invoices" inv
          JOIN "clients" c ON c."id" = inv."client_id"
          WHERE c."legacy_profile_backfilled" = false
            AND inv."client_id" IS NOT NULL
            AND inv."tenant_id" IS NOT NULL

          UNION

          SELECT DISTINCT cc."client_id" AS identity_id, ca."tenant_id" AS tenant_id, ca."office_id" AS office_id
          FROM "case_clients" cc
          JOIN "cases" ca ON ca."id" = cc."case_id"
          JOIN "clients" c ON c."id" = cc."client_id"
          WHERE c."legacy_profile_backfilled" = false
            AND cc."client_id" IS NOT NULL
            AND ca."tenant_id" IS NOT NULL

          UNION

          SELECT DISTINCT ap."client_id" AS identity_id, ap."tenant_id" AS tenant_id, ap."office_id" AS office_id
          FROM "appointments" ap
          JOIN "clients" c ON c."id" = ap."client_id"
          WHERE c."legacy_profile_backfilled" = false
            AND ap."client_id" IS NOT NULL
            AND ap."tenant_id" IS NOT NULL

          UNION

          SELECT DISTINCT c."id" AS identity_id, us."tenant_id" AS tenant_id, NULL::uuid AS office_id
          FROM "clients" c
          JOIN "user_scopes" us ON us."user_id" = c."created_by"
          JOIN "tenants" t ON t."id" = us."tenant_id"
          WHERE c."legacy_profile_backfilled" = false
            AND t."slug" <> 'system'
        ),
        deduped_links AS (
          SELECT DISTINCT ON (cl.identity_id, cl.tenant_id)
            cl.identity_id,
            cl.tenant_id,
            COALESCE(
              cl.office_id,
              (
                SELECT o."id"
                FROM "offices" o
                WHERE o."tenant_id" = cl.tenant_id
                  AND o."is_active" = true
                ORDER BY o."created_at" ASC
                LIMIT 1
              )
            ) AS resolved_office_id
          FROM candidate_links cl
          ORDER BY cl.identity_id, cl.tenant_id, (cl.office_id IS NULL) ASC
        )
        INSERT INTO "client_profiles" (
          "identity_id",
          "tenant_id",
          "office_id",
          "first_name",
          "last_name",
          "phone",
          "address",
          "city",
          "state",
          "country",
          "company_name",
          "notes",
          "status",
          "created_by",
          "created_at",
          "updated_at"
        )
        SELECT
          dl.identity_id,
          dl.tenant_id,
          dl.resolved_office_id,
          c."first_name",
          c."last_name",
          c."phone",
          c."address",
          c."city",
          c."state",
          c."country",
          c."company_name",
          c."notes",
          'active',
          c."created_by",
          c."created_at",
          NOW()
        FROM deduped_links dl
        JOIN "clients" c ON c."id" = dl.identity_id
        WHERE NOT EXISTS (
          SELECT 1
          FROM "client_profiles" cp
          WHERE cp."identity_id" = dl.identity_id
            AND cp."tenant_id" = dl.tenant_id
        )
        ON CONFLICT DO NOTHING
      `);

      // 2. Populate any legacy NULL first_name/contact fields on existing client_profiles rows
      await db.execute(sql`
        UPDATE "client_profiles" cp
        SET
          "first_name" = COALESCE(NULLIF(TRIM(cp."first_name"), ''), c."first_name"),
          "last_name" = COALESCE(NULLIF(TRIM(cp."last_name"), ''), c."last_name"),
          "phone" = COALESCE(NULLIF(TRIM(cp."phone"), ''), c."phone"),
          "address" = COALESCE(NULLIF(TRIM(cp."address"), ''), c."address"),
          "city" = COALESCE(NULLIF(TRIM(cp."city"), ''), c."city"),
          "state" = COALESCE(NULLIF(TRIM(cp."state"), ''), c."state"),
          "country" = COALESCE(NULLIF(TRIM(cp."country"), ''), c."country"),
          "company_name" = COALESCE(NULLIF(TRIM(cp."company_name"), ''), c."company_name"),
          "notes" = COALESCE(cp."notes", c."notes"),
          "office_id" = COALESCE(
            cp."office_id",
            (
              SELECT o."id"
              FROM "offices" o
              WHERE o."tenant_id" = cp."tenant_id"
                AND o."is_active" = true
              ORDER BY o."created_at" ASC
              LIMIT 1
            )
          )
        FROM "clients" c
        WHERE c."id" = cp."identity_id"
          AND (cp."first_name" IS NULL OR TRIM(cp."first_name") = '' OR cp."office_id" IS NULL)
      `);

      // 3. Mark all existing clients as backfilled so subsequent tenant deletes are permanent for that tenant
      await db.execute(sql`
        UPDATE "clients"
        SET "legacy_profile_backfilled" = true
        WHERE "legacy_profile_backfilled" = false
      `);

      // 4. Clean up any invalid non-phone text previously saved via browser autofill
      await db.execute(sql`
        UPDATE "client_profiles"
        SET "phone" = NULL
        WHERE "phone" IS NOT NULL
          AND TRIM("phone") !~ '^[+]?[0-9() -]{7,20}$'
      `);
      await db.execute(sql`
        UPDATE "clients"
        SET "phone" = NULL
        WHERE "phone" IS NOT NULL
          AND TRIM("phone") !~ '^[+]?[0-9() -]{7,20}$'
      `);

      // 5. Keep client_profiles first_name/last_name synced with global clients identity
      await db.execute(sql`
        UPDATE "client_profiles" cp
        SET
          "first_name" = c."first_name",
          "last_name" = c."last_name"
        FROM "clients" c
        WHERE c."id" = cp."identity_id"
          AND (
            cp."first_name" IS DISTINCT FROM c."first_name"
            OR cp."last_name" IS DISTINCT FROM c."last_name"
          )
      `);
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }

  return initPromise;
}

export const cleanStrOrNull = (val: unknown): string | null => {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Resolves a valid `officeId` belonging to `tenantId` from request body,
 * `req.officeId`, `x-office-id` header, query string, or the tenant's first active office.
 */
export async function resolveTenantOfficeId(
  req: Request,
  tenantId: string,
): Promise<string | null> {
  const candidate =
    cleanStrOrNull(req.body?.officeId) ||
    cleanStrOrNull(req.officeId) ||
    cleanStrOrNull(req.headers["x-office-id"]) ||
    cleanStrOrNull(req.query?.officeId);

  if (candidate) {
    const validOffice = await db.query.offices.findFirst({
      where: and(eq(offices.id, candidate), eq(offices.tenantId, tenantId)),
      columns: { id: true },
    });
    if (validOffice) {
      return validOffice.id;
    }
  }

  const defaultOffice = await db.query.offices.findFirst({
    where: and(eq(offices.tenantId, tenantId), eq(offices.isActive, true)),
    orderBy: [asc(offices.createdAt)],
    columns: { id: true },
  });

  return defaultOffice?.id ?? null;
}

const pickOverride = (
  overrideVal?: string | null,
  globalVal?: string | null,
): string | null => {
  const trimmed = overrideVal?.trim();
  return trimmed ? trimmed : (globalVal ?? null);
};

/**
 * Batch-fetches `client_profiles` rows for `(tenantId, clientIds)` in a single query.
 */
export async function buildTenantProfileMap(
  tenantId: string | null | undefined,
  clientIds: Array<string | null | undefined>,
): Promise<Map<string, typeof clientProfiles.$inferSelect>> {
  await ensureClientProfilesReady();
  const uniqueIds = [
    ...new Set(clientIds.filter((id): id is string => Boolean(id))),
  ];
  const map = new Map<string, typeof clientProfiles.$inferSelect>();
  if (!tenantId || uniqueIds.length === 0) return map;

  const profiles = await db
    .select()
    .from(clientProfiles)
    .where(
      and(
        eq(clientProfiles.tenantId, tenantId),
        inArray(clientProfiles.identityId, uniqueIds),
      ),
    );

  for (const p of profiles) {
    if (!map.has(p.identityId)) {
      map.set(p.identityId, p);
    }
  }
  return map;
}

/**
 * Overlays tenant-specific `client_profiles` fields over a `clients` object
 * so every module (Cases, Invoices, Receipts, Appointments) reads the tenant's own client profile.
 */
export function applyClientProfileOverride<
  T extends
    | {
        id?: string;
        firstName?: string | null;
        lastName?: string | null;
        companyName?: string | null;
        phone?: string | null;
        address?: string | null;
        city?: string | null;
        state?: string | null;
        country?: string | null;
        notes?: string | null;
      }
    | null
    | undefined,
>(client: T, profile?: typeof clientProfiles.$inferSelect): T {
  if (!client || !profile) return client;
  const merged: Record<string, unknown> = {
    ...client,
    profileId: profile.id,
    tenantId: profile.tenantId,
    officeId: profile.officeId,
    // Name is always unified with global `clients` identity; contact & address fields are per-tenant
    firstName: client.firstName || profile.firstName?.trim() || "Client",
    lastName: client.lastName ?? profile.lastName?.trim() ?? null,
    companyName: profile.companyName?.trim() || null,
    phone: profile.phone?.trim() || null,
  };
  if ("address" in client)
    merged.address = profile.address?.trim() || null;
  if ("city" in client) merged.city = profile.city?.trim() || null;
  if ("state" in client)
    merged.state = profile.state?.trim() || null;
  if ("country" in client)
    merged.country = profile.country?.trim() || null;
  if ("notes" in client)
    merged.notes = profile.notes ?? null;
  return merged as T;
}
