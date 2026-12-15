import bcrypt from "bcrypt";
import { and, eq, gt, sql } from "drizzle-orm";
import { NextFunction, Request, Response } from "express";
import db from "../../db/index.js";
import {
  clientConsents,
  clientInvitations,
  clientProfiles,
  clients,
  offices,
  tenants,
} from "../../db/schema/index.js";
import clientEmailService, {
  sendChamberLinkedClientEmail,
} from "../../services/clientEmail.service.js";
import {
  ensureClientInvitationsReady,
  generateRandomClientPassword,
  hashConsentToken,
  isValidConsentTokenFormat,
  maskEmailAddress,
  resolveClientPortalUrl,
} from "../../utils/clientConsent.js";
import { ensureClientProfilesReady } from "../../utils/tenantClientProfile.js";

function setNoLeakHeaders(res: Response) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
}

function getClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim().slice(0, 100);
  }
  return (req.ip || "unknown").slice(0, 100);
}

const clientConsentController = {
  /**
   * GET /client-portal/consent/:token
   * Public, rate-limited, token-verified lookup.
   * Returns minimal details ONLY while pending & unexpired.
   * Once accepted/declined/expired/cancelled, returns ONLY the terminal status.
   */
  async getConsentDetails(req: Request, res: Response, next: NextFunction) {
    try {
      setNoLeakHeaders(res);

      const rawToken = String(req.params.token ?? "").trim();
      if (!isValidConsentTokenFormat(rawToken)) {
        return res.status(404).json({
          success: false,
          code: "INVALID",
          message: "This consent link is invalid or no longer available.",
        });
      }

      await ensureClientInvitationsReady();

      const tokenHash = hashConsentToken(rawToken);
      const invite = await db.query.clientInvitations.findFirst({
        where: eq(clientInvitations.tokenHash, tokenHash),
      });

      if (!invite) {
        return res.status(404).json({
          success: false,
          code: "INVALID",
          message: "This consent link is invalid or no longer available.",
        });
      }

      const now = new Date();
      let effectiveStatus = invite.status;

      if (effectiveStatus === "pending" && now > invite.expiresAt) {
        await db
          .update(clientInvitations)
          .set({ status: "expired", updatedAt: now })
          .where(
            and(
              eq(clientInvitations.id, invite.id),
              eq(clientInvitations.status, "pending"),
            ),
          );
        effectiveStatus = "expired";
      }

      // Strictly one-time: once completed, declined, cancelled, or expired, expose ONLY status
      if (effectiveStatus !== "pending") {
        return res.status(200).json({
          success: true,
          data: {
            status: effectiveStatus,
            respondedAt: invite.respondedAt ?? null,
          },
        });
      }

      const [tenantRow, officeRow] = await Promise.all([
        db.query.tenants.findFirst({
          where: eq(tenants.id, invite.tenantId),
          columns: { name: true },
        }),
        invite.officeId
          ? db.query.offices.findFirst({
              where: eq(offices.id, invite.officeId),
              columns: { name: true },
            })
          : Promise.resolve(undefined),
      ]);

      return res.status(200).json({
        success: true,
        data: {
          status: "pending",
          firmName: tenantRow?.name || "Law Chamber",
          officeName: officeRow?.name || null,
          clientFirstName: invite.firstName,
          maskedEmail: maskEmailAddress(invite.email),
          expiresAt: invite.expiresAt,
        },
      });
    } catch (error) {
      return next(error);
    }
  },

  /**
   * POST /client-portal/consent/:token/accept
   * Atomically verifies pending + unexpired token, creates/links client & profile,
   * logs immutable consent proof in `client_consents`, and sends welcome/linked email.
   */
  async acceptConsent(req: Request, res: Response, next: NextFunction) {
    try {
      setNoLeakHeaders(res);

      const rawToken = String(req.params.token ?? "").trim();
      if (!isValidConsentTokenFormat(rawToken)) {
        return res.status(404).json({
          success: false,
          code: "INVALID",
          message: "This consent link is invalid or no longer available.",
        });
      }

      await Promise.all([
        ensureClientProfilesReady(),
        ensureClientInvitationsReady(),
      ]);

      const tokenHash = hashConsentToken(rawToken);
      const now = new Date();
      const ipAddress = getClientIp(req);
      const userAgent = String(req.headers["user-agent"] || "").slice(0, 1000) || null;

      const txResult = await db.transaction(async (tx) => {
        const existingInvite = await tx.query.clientInvitations.findFirst({
          where: eq(clientInvitations.tokenHash, tokenHash),
        });

        if (!existingInvite) {
          return { outcome: "invalid" as const };
        }

        if (existingInvite.status !== "pending") {
          return {
            outcome: "already_processed" as const,
            status: existingInvite.status,
          };
        }

        if (now > existingInvite.expiresAt) {
          await tx
            .update(clientInvitations)
            .set({ status: "expired", updatedAt: now })
            .where(
              and(
                eq(clientInvitations.id, existingInvite.id),
                eq(clientInvitations.status, "pending"),
              ),
            );
          return { outcome: "expired" as const };
        }

        // Atomic claim so concurrent double-clicks cannot both succeed
        const [claimedInvite] = await tx
          .update(clientInvitations)
          .set({
            status: "accepted",
            respondedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(clientInvitations.id, existingInvite.id),
              eq(clientInvitations.status, "pending"),
              gt(clientInvitations.expiresAt, now),
            ),
          )
          .returning();

        if (!claimedInvite) {
          return { outcome: "already_processed" as const, status: "accepted" };
        }

        const normalizedEmail = claimedInvite.email.trim().toLowerCase();

        // 1. Find or create global client identity
        let identity = await tx.query.clients.findFirst({
          where: sql`LOWER(${clients.email}) = ${normalizedEmail}`,
        });

        let isNewIdentity = false;
        let plainPasswordToSend = "";

        if (!identity) {
          let passwordHashToStore = claimedInvite.passwordHash;
          if (!passwordHashToStore) {
            plainPasswordToSend = generateRandomClientPassword();
            passwordHashToStore = await bcrypt.hash(plainPasswordToSend, 10);
          }

          const [newClient] = await tx
            .insert(clients)
            .values({
              firstName: claimedInvite.firstName,
              lastName: claimedInvite.lastName,
              email: normalizedEmail,
              phone: claimedInvite.phone,
              companyName: claimedInvite.companyName,
              address: claimedInvite.address,
              city: claimedInvite.city,
              state: claimedInvite.state,
              country: claimedInvite.country || "India",
              passwordHash: passwordHashToStore,
              status: "active",
              legacyProfileBackfilled: true,
              createdBy: claimedInvite.invitedBy,
            })
            .returning();

          identity = newClient;
          isNewIdentity = true;
        } else if (!identity.passwordHash) {
          let passwordHashToStore = claimedInvite.passwordHash;
          if (!passwordHashToStore) {
            plainPasswordToSend = generateRandomClientPassword();
            passwordHashToStore = await bcrypt.hash(plainPasswordToSend, 10);
          }

          const [updatedClient] = await tx
            .update(clients)
            .set({
              passwordHash: passwordHashToStore,
              legacyProfileBackfilled: true,
            })
            .where(eq(clients.id, identity.id))
            .returning();

          identity = updatedClient;
          isNewIdentity = true;
        }

        // 2. Ensure tenant-specific profile exists for this firm
        const existingProfile = await tx.query.clientProfiles.findFirst({
          where: and(
            eq(clientProfiles.identityId, identity.id),
            eq(clientProfiles.tenantId, claimedInvite.tenantId),
          ),
        });

        if (!existingProfile) {
          await tx.insert(clientProfiles).values({
            identityId: identity.id,
            tenantId: claimedInvite.tenantId,
            officeId: claimedInvite.officeId,
            firstName: claimedInvite.firstName,
            lastName: claimedInvite.lastName,
            phone: claimedInvite.phone,
            address: claimedInvite.address,
            city: claimedInvite.city,
            state: claimedInvite.state,
            country: claimedInvite.country || "India",
            companyName: claimedInvite.companyName,
            notes: claimedInvite.notes,
            status: "active",
            createdBy: claimedInvite.invitedBy,
          });
        }

        // 3. Link accepted client id on invitation
        await tx
          .update(clientInvitations)
          .set({ acceptedClientId: identity.id, updatedAt: now })
          .where(eq(clientInvitations.id, claimedInvite.id));

        // 4. Record immutable audit trail in client_consents
        await tx.insert(clientConsents).values({
          clientId: identity.id,
          version: "v1.0-firm-link",
          consentGiven: true,
          ipAddress,
          userAgent,
          consentedBy: null,
          consentedAt: now,
        });

        return {
          outcome: "accepted" as const,
          invite: claimedInvite,
          identity,
          isNewIdentity,
          plainPasswordToSend,
          displayClientName: `${claimedInvite.firstName} ${claimedInvite.lastName ?? ""}`.trim(),
        };
      });

      if (txResult.outcome === "invalid") {
        return res.status(404).json({
          success: false,
          code: "INVALID",
          message: "This consent link is invalid or no longer available.",
        });
      }

      if (txResult.outcome === "expired") {
        return res.status(410).json({
          success: false,
          code: "EXPIRED",
          message: "This consent link has expired. Please ask the law firm to send a new invitation.",
          data: { status: "expired" },
        });
      }

      if (txResult.outcome === "already_processed") {
        return res.status(409).json({
          success: false,
          code: "ALREADY_PROCESSED",
          message: "This consent link has already been used.",
          data: { status: txResult.status },
        });
      }

      const {
        invite,
        isNewIdentity,
        plainPasswordToSend,
        displayClientName,
      } = txResult;

      const [tenantRow, officeRow] = await Promise.all([
        db.query.tenants.findFirst({
          where: eq(tenants.id, invite.tenantId),
          columns: { name: true },
        }),
        invite.officeId
          ? db.query.offices.findFirst({
              where: eq(offices.id, invite.officeId),
              columns: { name: true },
            })
          : Promise.resolve(undefined),
      ]);

      // Send existing onboarding / chamber-linked email AFTER DB transaction commits
      if (isNewIdentity && plainPasswordToSend) {
        void clientEmailService({
          clientName: displayClientName,
          clientEmail: invite.email,
          password: plainPasswordToSend,
          firmName: tenantRow?.name,
          officeName: officeRow?.name,
        });
      } else {
        void sendChamberLinkedClientEmail({
          clientName: displayClientName,
          clientEmail: invite.email,
          firmName: tenantRow?.name,
          officeName: officeRow?.name,
        });
      }

      const basePortalUrl = resolveClientPortalUrl();

      return res.status(200).json({
        success: true,
        message: "Consent confirmed! You have been added to the law firm.",
        data: {
          status: "accepted",
          firmName: tenantRow?.name || "Law Chamber",
          isNewClient: isNewIdentity,
          loginUrl: `${basePortalUrl}/login`,
        },
      });
    } catch (error) {
      return next(error);
    }
  },

  /**
   * POST /client-portal/consent/:token/decline
   * Marks the pending invitation as declined. No client or firm link is created.
   */
  async declineConsent(req: Request, res: Response, next: NextFunction) {
    try {
      setNoLeakHeaders(res);

      const rawToken = String(req.params.token ?? "").trim();
      if (!isValidConsentTokenFormat(rawToken)) {
        return res.status(404).json({
          success: false,
          code: "INVALID",
          message: "This consent link is invalid or no longer available.",
        });
      }

      await ensureClientInvitationsReady();

      const tokenHash = hashConsentToken(rawToken);
      const now = new Date();

      const existingInvite = await db.query.clientInvitations.findFirst({
        where: eq(clientInvitations.tokenHash, tokenHash),
      });

      if (!existingInvite) {
        return res.status(404).json({
          success: false,
          code: "INVALID",
          message: "This consent link is invalid or no longer available.",
        });
      }

      if (existingInvite.status !== "pending") {
        return res.status(409).json({
          success: false,
          code: "ALREADY_PROCESSED",
          message: "This consent link has already been used.",
          data: { status: existingInvite.status },
        });
      }

      if (now > existingInvite.expiresAt) {
        await db
          .update(clientInvitations)
          .set({ status: "expired", updatedAt: now })
          .where(
            and(
              eq(clientInvitations.id, existingInvite.id),
              eq(clientInvitations.status, "pending"),
            ),
          );

        return res.status(410).json({
          success: false,
          code: "EXPIRED",
          message: "This consent link has expired.",
          data: { status: "expired" },
        });
      }

      const [updated] = await db
        .update(clientInvitations)
        .set({
          status: "declined",
          respondedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(clientInvitations.id, existingInvite.id),
            eq(clientInvitations.status, "pending"),
          ),
        )
        .returning();

      if (!updated) {
        return res.status(409).json({
          success: false,
          code: "ALREADY_PROCESSED",
          message: "This consent link has already been used.",
          data: { status: "declined" },
        });
      }

      return res.status(200).json({
        success: true,
        message: "You have declined this request. You were not added to the law firm.",
        data: {
          status: "declined",
        },
      });
    } catch (error) {
      return next(error);
    }
  },
};

export default clientConsentController;
