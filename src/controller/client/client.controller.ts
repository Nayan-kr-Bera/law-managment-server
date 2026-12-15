import bcrypt from "bcrypt";
import { and, count, countDistinct, desc, eq, gt, ilike, inArray, isNotNull, lt, or, sql, SQL } from "drizzle-orm";
import { NextFunction, Request, Response } from "express";
import db from "../../db/index.js";
import {
  caseClients,
  cases,
  caseTypes,
  clientInvitations,
  clientLedger,
  clientProfiles,
  clients,
  invoices,
  offices,
  payments,
  tenants,
  user as usersTable,
} from "../../db/schema/index.js";
import CustomErrorHandler from "../../utils/customErrorHandler.js";
import {
  sendClientConsentRequestEmail,
} from "../../services/clientEmail.service.js";
import {
  notifyClientAddedToCase,
  notifyClientRemovedFromCase,
} from "../../services/caseAssignmentNotification.service.js";
import {
  CONSENT_EXPIRY_MS,
  ensureClientInvitationsReady,
  generateConsentToken,
  resolveClientPortalUrl,
} from "../../utils/clientConsent.js";
import {
  cleanStrOrNull,
  ensureClientProfilesReady,
  resolveTenantOfficeId,
} from "../../utils/tenantClientProfile.js";
import {
  createClientSchema,
  formatZodClientError,
  updateClientSchema,
} from "../../validators/client.validator.js";

const clientController = {
  async lookupClientByEmail(req: Request, res: Response, next: NextFunction) {
    try {
      await Promise.all([
        ensureClientProfilesReady(),
        ensureClientInvitationsReady(),
      ]);
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const rawEmail = String(req.query.email ?? "").trim().toLowerCase();

      if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        return res.status(200).json({
          success: true,
          data: {
            exists: false,
            alreadyInThisFirm: false,
            pendingInvitation: null,
            client: null,
          },
        });
      }

      const now = new Date();
      const [identity, pendingInvite] = await Promise.all([
        db.query.clients.findFirst({
          where: sql`LOWER(${clients.email}) = ${rawEmail}`,
        }),
        db.query.clientInvitations.findFirst({
          where: and(
            eq(clientInvitations.tenantId, tenantId),
            sql`LOWER(${clientInvitations.email}) = ${rawEmail}`,
            eq(clientInvitations.status, "pending"),
            gt(clientInvitations.expiresAt, now),
          ),
          columns: {
            id: true,
            expiresAt: true,
            createdAt: true,
          },
        }),
      ]);

      if (!identity) {
        return res.status(200).json({
          success: true,
          data: {
            exists: false,
            alreadyInThisFirm: false,
            pendingInvitation: pendingInvite ?? null,
            client: null,
          },
        });
      }

      const existingProfile = await db.query.clientProfiles.findFirst({
        where: and(
          eq(clientProfiles.identityId, identity.id),
          eq(clientProfiles.tenantId, tenantId),
        ),
      });

      // Return global `clients` defaults when linking an existing account so the chamber can optionally
      // click "Fill Existing Details" (or enter their own per-tenant phone/company/address in `client_profiles`).
      return res.status(200).json({
        success: true,
        data: {
          exists: true,
          alreadyInThisFirm: Boolean(existingProfile),
          pendingInvitation: pendingInvite ?? null,
          client: existingProfile
            ? {
              id: identity.id,
              profileId: existingProfile.id,
              firstName: identity.firstName,
              lastName: identity.lastName || "",
              email: identity.email || rawEmail,
              phone: existingProfile.phone || "",
              companyName: existingProfile.companyName || "",
              address: existingProfile.address || "",
              city: existingProfile.city || "",
              state: existingProfile.state || "",
              country: existingProfile.country || "",
            }
            : {
              id: identity.id,
              profileId: null,
              firstName: identity.firstName,
              lastName: identity.lastName || "",
              email: identity.email || rawEmail,
              phone: identity.phone || "",
              companyName: identity.companyName || "",
              address: identity.address || "",
              city: identity.city || "",
              state: identity.state || "",
              country: identity.country || "",
            },
        },
      });
    } catch (error) {
      next(error);
    }
  },

  async getClients(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }
      const page = Math.max(Number(req.query.page ?? 1) || 1, 1);
      const limit = Math.min(Math.max(Number(req.query.limit ?? 10) || 10, 1), 100);
      const search = String(req.query.search ?? "").trim();
      const queryOfficeId = cleanStrOrNull(req.query.officeId);

      // Strictly query THIS tenant's profiles from `client_profiles`
      const profileFilters: SQL[] = [eq(clientProfiles.tenantId, tenantId)];
      if (queryOfficeId) {
        profileFilters.push(eq(clientProfiles.officeId, queryOfficeId));
      }
      const identityFilters: SQL[] = [];

      if (search) {
        identityFilters.push(
          or(
            ilike(clientProfiles.firstName, `%${search}%`),
            ilike(clientProfiles.lastName, `%${search}%`),
            ilike(clients.firstName, `%${search}%`),
            ilike(clients.lastName, `%${search}%`),
            ilike(clients.email, `%${search}%`),
            ilike(clientProfiles.phone, `%${search}%`),
            ilike(clientProfiles.companyName, `%${search}%`),
            ilike(clients.email, `%${search}%`),
          )!,
        );
      }

      const allFilters = identityFilters.length > 0
        ? and(...profileFilters, ...identityFilters)
        : and(...profileFilters);

      const [{ total }] = await db
        .select({ total: countDistinct(clients.id) })
        .from(clientProfiles)
        .innerJoin(clients, eq(clientProfiles.identityId, clients.id))
        .where(allFilters);

      // Unified global name (clients) + per-tenant contact & address (client_profiles)
      const data = await db
        .select({
          id: clients.id,
          profileId: clientProfiles.id,
          tenantId: clientProfiles.tenantId,
          officeId: clientProfiles.officeId,
          companyName: clientProfiles.companyName,
          firstName: clients.firstName,
          lastName: clients.lastName,
          email: clients.email,
          phone: clientProfiles.phone,
          address: clientProfiles.address,
          city: clientProfiles.city,
          state: clientProfiles.state,
          country: clientProfiles.country,
          notes: clientProfiles.notes,
          profileStatus: clientProfiles.status,
          avatar: clients.avatar,
          createdBy: clientProfiles.createdBy,
          createdAt: clientProfiles.createdAt,
          // Strictly count ONLY cases belonging to this tenant
          caseCount: countDistinct(cases.id),
        })
        .from(clientProfiles)
        .innerJoin(clients, eq(clientProfiles.identityId, clients.id))
        .leftJoin(caseClients, eq(caseClients.clientId, clients.id))
        .leftJoin(
          cases,
          and(eq(cases.id, caseClients.caseId), eq(cases.tenantId, tenantId))
        )
        .where(allFilters)
        .groupBy(clients.id, clientProfiles.id)
        .orderBy(desc(clientProfiles.createdAt))
        .limit(limit)
        .offset((page - 1) * limit);

      const clientIds = data.map((row) => row.id);
      const sharedCounts =
        clientIds.length > 0
          ? await db
            .select({
              identityId: clientProfiles.identityId,
              profileCount: count(),
            })
            .from(clientProfiles)
            .where(inArray(clientProfiles.identityId, clientIds))
            .groupBy(clientProfiles.identityId)
          : [];
      const sharedClientIds = new Set(
        sharedCounts
          .filter((row) => row.profileCount > 1)
          .map((row) => row.identityId),
      );

      const enrichedClients = data.map((row) => ({
        ...row,
        isSharedClient: sharedClientIds.has(row.id),
      }));

      const totalCount = Number(total);

      return res.status(200).json({
        success: true,
        data: {
          clients: enrichedClients,
          pagination: {
            page,
            limit,
            total: totalCount,
            totalPages: Math.ceil(totalCount / limit),
          },
        },
      });
    } catch (error) {
      next(error);
    }
  },
  async getClient(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();
      const { id } = req.params;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }
      // Fetch strictly from this tenant's client_profiles joined with global clients for unified name/email/avatar
      const result = await db
        .select({
          id: clients.id,
          profileId: clientProfiles.id,
          tenantId: clientProfiles.tenantId,
          officeId: clientProfiles.officeId,
          companyName: clientProfiles.companyName,
          firstName: clients.firstName,
          lastName: clients.lastName,
          email: clients.email,
          phone: clientProfiles.phone,
          address: clientProfiles.address,
          city: clientProfiles.city,
          state: clientProfiles.state,
          country: clientProfiles.country,
          notes: clientProfiles.notes,
          profileStatus: clientProfiles.status,
          avatar: clients.avatar,
          createdBy: clientProfiles.createdBy,
          createdAt: clientProfiles.createdAt,
        })
        .from(clientProfiles)
        .innerJoin(clients, eq(clientProfiles.identityId, clients.id))
        .where(
          and(
            or(eq(clients.id, id), eq(clientProfiles.id, id)),
            eq(clientProfiles.tenantId, tenantId),
          ),
        )
        .limit(1);

      if (!result[0]) {
        return res.status(404).json({
          success: false,
          message: "Client not found",
        });
      }

      const [{ profileCount }] = await db
        .select({ profileCount: count() })
        .from(clientProfiles)
        .where(eq(clientProfiles.identityId, result[0].id));

      return res.status(200).json({
        success: true,
        data: {
          ...result[0],
          isSharedClient: profileCount > 1,
        },
      });
    } catch (error) {
      next(error);
    }
  },
  async createClient(req: Request, res: Response, next: NextFunction) {
    try {
      await Promise.all([
        ensureClientProfilesReady(),
        ensureClientInvitationsReady(),
      ]);

      const parsed = createClientSchema.safeParse(req.body);
      if (!parsed.success) {
        const { message, errors } = formatZodClientError(parsed.error);
        return res.status(400).json({
          success: false,
          message,
          errors,
        });
      }

      const {
        companyName,
        firstName,
        lastName,
        email,
        phone,
        address,
        city,
        state,
        country,
        notes,
        password,
      } = parsed.data;

      const { userId, tenantId } = req.user!;
      if (!userId || !tenantId) {
        return next(CustomErrorHandler.badRequest("User ID or Tenant ID is missing"));
      }

      const normalizedEmail = email;
      const resolvedOfficeId = await resolveTenantOfficeId(req, tenantId);
      const now = new Date();

      // 1. Check if this email is already an active client of this firm
      const existingIdentity = await db.query.clients.findFirst({
        where: sql`LOWER(${clients.email}) = ${normalizedEmail}`,
      });

      if (existingIdentity) {
        const existingProfile = await db.query.clientProfiles.findFirst({
          where: and(
            eq(clientProfiles.identityId, existingIdentity.id),
            eq(clientProfiles.tenantId, tenantId),
          ),
        });

        if (existingProfile) {
          return res.status(400).json({
            success: false,
            message: "This client is already registered in your chamber.",
          });
        }
      }

      // 2. Mark any expired pending invitations for this email as expired
      await db
        .update(clientInvitations)
        .set({ status: "expired", updatedAt: now })
        .where(
          and(
            eq(clientInvitations.tenantId, tenantId),
            sql`LOWER(${clientInvitations.email}) = ${normalizedEmail}`,
            eq(clientInvitations.status, "pending"),
            lt(clientInvitations.expiresAt, now),
          ),
        );

      // 3. Prevent duplicate active pending consent requests for the same email
      const activeInvite = await db.query.clientInvitations.findFirst({
        where: and(
          eq(clientInvitations.tenantId, tenantId),
          sql`LOWER(${clientInvitations.email}) = ${normalizedEmail}`,
          eq(clientInvitations.status, "pending"),
          gt(clientInvitations.expiresAt, now),
        ),
      });

      if (activeInvite) {
        return res.status(409).json({
          success: false,
          message:
            "A consent request has already been sent to this email and is waiting for client approval. You can resend it from Pending Consent.",
        });
      }

      const safeFirstName = firstName;
      const safeLastName = cleanStrOrNull(lastName);
      const safeCompanyName = cleanStrOrNull(companyName);
      const safePhone = cleanStrOrNull(phone);
      const safeAddress = cleanStrOrNull(address);
      const safeCity = cleanStrOrNull(city);
      const safeState = cleanStrOrNull(state);
      const safeCountry = cleanStrOrNull(country) || "India";
      const safeNotes = cleanStrOrNull(notes);

      // Hash custom password if provided (never store plaintext)
      const optionalPasswordHash =
        typeof password === "string" && password.trim().length > 0
          ? await bcrypt.hash(password.trim(), 10)
          : null;

      const { rawToken, tokenHash } = generateConsentToken();
      const expiresAt = new Date(now.getTime() + CONSENT_EXPIRY_MS);

      const [invitation] = await db
        .insert(clientInvitations)
        .values({
          tenantId,
          officeId: resolvedOfficeId,
          invitedBy: userId,
          email: normalizedEmail,
          firstName: safeFirstName,
          lastName: safeLastName,
          phone: safePhone,
          address: safeAddress,
          city: safeCity,
          state: safeState,
          country: safeCountry,
          companyName: safeCompanyName,
          notes: safeNotes,
          passwordHash: optionalPasswordHash,
          tokenHash,
          status: "pending",
          expiresAt,
        })
        .returning();

      const [tenantRow, officeRow, inviterRow] = await Promise.all([
        db.query.tenants.findFirst({
          where: eq(tenants.id, tenantId),
          columns: { name: true },
        }),
        resolvedOfficeId
          ? db.query.offices.findFirst({
              where: eq(offices.id, resolvedOfficeId),
              columns: { name: true },
            })
          : Promise.resolve(undefined),
        db.query.user.findFirst({
          where: eq(usersTable.id, userId),
          columns: { name: true },
        }),
      ]);

      const basePortalUrl = resolveClientPortalUrl();
      const consentUrl = `${basePortalUrl}/consent?token=${rawToken}`;
      const displayClientName = `${safeFirstName} ${safeLastName ?? ""}`.trim();
      const invitedByName = inviterRow?.name?.trim() || undefined;

      void sendClientConsentRequestEmail({
        clientName: displayClientName,
        clientEmail: normalizedEmail,
        firmName: tenantRow?.name,
        officeName: officeRow?.name,
        invitedByName,
        consentUrl,
        expiresAt,
        isExistingClient: Boolean(existingIdentity),
      });

      return res.status(201).json({
        success: true,
        message:
          "Consent request email sent to the client (valid for 48 hours). They will be added to your firm once they approve.",
        data: {
          pendingConsent: true,
          id: invitation.id,
          invitationId: invitation.id,
          tenantId: invitation.tenantId,
          officeId: invitation.officeId,
          email: invitation.email,
          firstName: invitation.firstName,
          lastName: invitation.lastName,
          phone: invitation.phone,
          address: invitation.address,
          city: invitation.city,
          state: invitation.state,
          country: invitation.country,
          companyName: invitation.companyName,
          notes: invitation.notes,
          status: invitation.status,
          expiresAt: invitation.expiresAt,
          createdAt: invitation.createdAt,
        },
      });
    } catch (err) {
      next(err);
    }
  },
  async getClientInvitations(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientInvitationsReady();
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const now = new Date();
      // Auto-mark expired pending invitations for this tenant
      await db
        .update(clientInvitations)
        .set({ status: "expired", updatedAt: now })
        .where(
          and(
            eq(clientInvitations.tenantId, tenantId),
            eq(clientInvitations.status, "pending"),
            lt(clientInvitations.expiresAt, now),
          ),
        );

      const statusFilter = String(req.query.status ?? "").trim().toLowerCase();
      const search = String(req.query.search ?? "").trim();

      const filters: SQL[] = [eq(clientInvitations.tenantId, tenantId)];

      if (
        statusFilter &&
        ["pending", "accepted", "declined", "expired", "cancelled"].includes(
          statusFilter,
        )
      ) {
        filters.push(eq(clientInvitations.status, statusFilter));
      } else {
        // By default show pending, expired, and declined (hide cancelled & already-active accepted)
        filters.push(
          inArray(clientInvitations.status, ["pending", "expired", "declined"]),
        );
      }

      if (search) {
        filters.push(
          or(
            ilike(clientInvitations.firstName, `%${search}%`),
            ilike(clientInvitations.lastName, `%${search}%`),
            ilike(clientInvitations.email, `%${search}%`),
            ilike(clientInvitations.phone, `%${search}%`),
            ilike(clientInvitations.companyName, `%${search}%`),
          )!,
        );
      }

      const rows = await db
        .select({
          id: clientInvitations.id,
          tenantId: clientInvitations.tenantId,
          officeId: clientInvitations.officeId,
          email: clientInvitations.email,
          firstName: clientInvitations.firstName,
          lastName: clientInvitations.lastName,
          phone: clientInvitations.phone,
          companyName: clientInvitations.companyName,
          status: clientInvitations.status,
          expiresAt: clientInvitations.expiresAt,
          respondedAt: clientInvitations.respondedAt,
          createdAt: clientInvitations.createdAt,
          updatedAt: clientInvitations.updatedAt,
        })
        .from(clientInvitations)
        .where(and(...filters))
        .orderBy(desc(clientInvitations.createdAt))
        .limit(100);

      return res.status(200).json({
        success: true,
        data: {
          invitations: rows,
        },
      });
    } catch (error) {
      next(error);
    }
  },
  async resendClientInvitation(req: Request, res: Response, next: NextFunction) {
    try {
      await Promise.all([
        ensureClientProfilesReady(),
        ensureClientInvitationsReady(),
      ]);
      const tenantId = req.user?.tenantId;
      const userId = req.user?.userId;
      const { id } = req.params;

      if (!tenantId || !userId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const invite = await db.query.clientInvitations.findFirst({
        where: and(
          eq(clientInvitations.id, id),
          eq(clientInvitations.tenantId, tenantId),
        ),
      });

      if (!invite) {
        return res.status(404).json({
          success: false,
          message: "Client invitation not found.",
        });
      }

      if (invite.status === "accepted") {
        return res.status(400).json({
          success: false,
          message: "This client has already given consent and joined your firm.",
        });
      }

      // Check if client was already added to this firm in the meantime
      const existingIdentity = await db.query.clients.findFirst({
        where: sql`LOWER(${clients.email}) = ${invite.email.toLowerCase()}`,
      });
      if (existingIdentity) {
        const existingProfile = await db.query.clientProfiles.findFirst({
          where: and(
            eq(clientProfiles.identityId, existingIdentity.id),
            eq(clientProfiles.tenantId, tenantId),
          ),
        });
        if (existingProfile) {
          return res.status(400).json({
            success: false,
            message: "This client is already registered in your chamber.",
          });
        }
      }

      const now = new Date();
      const { rawToken, tokenHash } = generateConsentToken();
      const expiresAt = new Date(now.getTime() + CONSENT_EXPIRY_MS);

      const [updated] = await db
        .update(clientInvitations)
        .set({
          tokenHash,
          status: "pending",
          expiresAt,
          respondedAt: null,
          updatedAt: now,
        })
        .where(eq(clientInvitations.id, invite.id))
        .returning();

      const [tenantRow, officeRow, inviterRow] = await Promise.all([
        db.query.tenants.findFirst({
          where: eq(tenants.id, tenantId),
          columns: { name: true },
        }),
        invite.officeId
          ? db.query.offices.findFirst({
              where: eq(offices.id, invite.officeId),
              columns: { name: true },
            })
          : Promise.resolve(undefined),
        db.query.user.findFirst({
          where: eq(usersTable.id, userId),
          columns: { name: true },
        }),
      ]);

      const basePortalUrl = resolveClientPortalUrl();
      const consentUrl = `${basePortalUrl}/consent?token=${rawToken}`;
      const displayClientName = `${invite.firstName} ${invite.lastName ?? ""}`.trim();
      const invitedByName = inviterRow?.name?.trim() || undefined;

      void sendClientConsentRequestEmail({
        clientName: displayClientName,
        clientEmail: invite.email,
        firmName: tenantRow?.name,
        officeName: officeRow?.name,
        invitedByName,
        consentUrl,
        expiresAt,
        isExistingClient: Boolean(existingIdentity),
      });

      return res.status(200).json({
        success: true,
        message: "Consent request email resent (valid for 48 hours).",
        data: {
          id: updated.id,
          status: updated.status,
          expiresAt: updated.expiresAt,
        },
      });
    } catch (error) {
      next(error);
    }
  },
  async cancelClientInvitation(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientInvitationsReady();
      const tenantId = req.user?.tenantId;
      const { id } = req.params;

      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const invite = await db.query.clientInvitations.findFirst({
        where: and(
          eq(clientInvitations.id, id),
          eq(clientInvitations.tenantId, tenantId),
        ),
      });

      if (!invite) {
        return res.status(404).json({
          success: false,
          message: "Client invitation not found.",
        });
      }

      if (invite.status === "accepted") {
        return res.status(400).json({
          success: false,
          message: "Cannot cancel an invitation that has already been accepted.",
        });
      }

      await db
        .update(clientInvitations)
        .set({
          status: "cancelled",
          updatedAt: new Date(),
        })
        .where(eq(clientInvitations.id, invite.id));

      return res.status(200).json({
        success: true,
        message: "Client consent invitation cancelled.",
      });
    } catch (error) {
      next(error);
    }
  },
  async assignCasesToClient(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();
      const { clientId } = req.params;
      const { caseIds } = req.body;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const clientProfile = await db.query.clientProfiles.findFirst({
        where: and(
          eq(clientProfiles.identityId, clientId),
          eq(clientProfiles.tenantId, tenantId),
        ),
      });
      if (!clientProfile) {
        return res.status(404).json({
          success: false,
          message: "Client not found in your firm.",
        });
      }

      if (!Array.isArray(caseIds) || caseIds.length === 0) {
        return res.status(400).json({
          success: false,
          message: "caseIds must be a non-empty array.",
        });
      }

      // Verify all cases exist AND belong to this chamber (tenantId)
      const existingCases = await db
        .select({
          id: cases.id,
        })
        .from(cases)
        .where(and(inArray(cases.id, caseIds), eq(cases.tenantId, tenantId)));

      if (existingCases.length !== caseIds.length) {
        return res.status(404).json({
          success: false,
          message: "One or more selected cases do not exist in your firm.",
        });
      }

      // Find already assigned cases
      const assignedCases = await db
        .select({
          caseId: caseClients.caseId,
        })
        .from(caseClients)
        .where(
          and(
            eq(caseClients.clientId, clientId),
            inArray(caseClients.caseId, caseIds),
          ),
        );

      const assignedIds = new Set(assignedCases.map((c) => c.caseId));

      const rows = caseIds
        .filter((id) => !assignedIds.has(id))
        .map((caseId) => ({
          clientId,
          caseId,
        }));

      if (rows.length > 0) {
        await db.insert(caseClients).values(rows);

        const tenantId = req.user?.tenantId;
        if (tenantId) {
          for (const row of rows) {
            notifyClientAddedToCase(row.caseId, clientId, tenantId).catch((err) =>
              console.error("Error notifying client on case assignment:", err),
            );
          }
        }
      }

      return res.status(200).json({
        success: true,
        message: `${rows.length} case(s) associated successfully.`,
        added: rows.length,
        skipped: assignedIds.size,
      });
    } catch (error) {
      next(error);
    }
  },
  async removeCasesFromClient(req: Request, res: Response, next: NextFunction) {
    try {
      const { clientId } = req.params;
      const { caseIds } = req.body;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      if (!Array.isArray(caseIds) || caseIds.length === 0) {
        return res.status(400).json({
          success: false,
          message: "caseIds must be a non-empty array.",
        });
      }

      // Scope caseIds strictly to cases owned by this chamber
      const tenantCases = await db
        .select({ id: cases.id })
        .from(cases)
        .where(and(inArray(cases.id, caseIds), eq(cases.tenantId, tenantId)));
      const allowedCaseIds = tenantCases.map((c) => c.id);

      const removedCases =
        allowedCaseIds.length > 0
          ? await db
            .delete(caseClients)
            .where(
              and(
                eq(caseClients.clientId, clientId),
                inArray(caseClients.caseId, allowedCaseIds),
              ),
            )
            .returning({
              caseId: caseClients.caseId,
            })
          : [];

      if (removedCases.length > 0) {
        for (const removed of removedCases) {
          if (removed.caseId) {
            notifyClientRemovedFromCase(removed.caseId, clientId, tenantId).catch(
              (err) =>
                console.error("Error notifying client on case removal:", err),
            );
          }
        }
      }

      return res.status(200).json({
        success: true,
        message: `${removedCases.length} case(s) removed successfully.`,
        removed: removedCases.length,
        removedCaseIds: removedCases.map((item) => item.caseId),
      });
    } catch (error) {
      next(error);
    }
  },
  async getClientCases(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();
      const { clientId } = req.params;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      // Verify client belongs to THIS tenant via client_profiles
      const profile = await db.query.clientProfiles.findFirst({
        where: and(
          eq(clientProfiles.identityId, clientId),
          eq(clientProfiles.tenantId, tenantId),
        ),
      });
      if (!profile) {
        return res.status(404).json({
          success: false,
          message: "Client not found in your firm.",
        });
      }

      const page = Math.max(Number(req.query.page ?? 1), 1);
      const limit = Math.max(Number(req.query.limit ?? 10), 1);
      const search = String(req.query.search ?? "").trim();
      const status = String(req.query.status ?? "")
        .trim()
        .toLowerCase();

      // Strictly scope cases to THIS chamber (tenantId)
      const filters: SQL[] = [
        eq(caseClients.clientId, clientId),
        eq(cases.tenantId, tenantId),
      ];

      /*
       * SEARCH FILTER
       */

      if (search) {
        filters.push(
          or(
            ilike(cases.cnrNumber, `%${search}%`),
            ilike(cases.caseNumber, `%${search}%`),
            ilike(cases.firstParty, `%${search}%`),
            ilike(cases.oppositeParty, `%${search}%`),
          )!,
        );
      }

      /*
       * STATUS FILTER
       * all
       * running
       * decided
       * pending-fees
       * Database:
       * Running:
       *   isDecided = false
       *   isAbandoned = false
       *   isArchived = false
       *
       * Decided / Abandoned:
       *   isDecided = true
       *   OR isAbandoned = true
       */

      switch (status) {
        case "running":
          filters.push(
            eq(cases.isDecided, false),
            eq(cases.isAbandoned, false),
            eq(cases.isArchived, false),
          );
          break;

        case "decided":
        case "decided/abandoned":
          filters.push(
            or(eq(cases.isDecided, true), eq(cases.isAbandoned, true))!,
          );
          break;

        case "all":
        case "":
          // No status filter
          break;

        default:
          return res.status(400).json({
            success: false,
            message: `Invalid status filter: ${status}`,
          });
      }

      /*
       * TOTAL
       */

      const [{ total }] = await db
        .select({
          total: sql<number>`count(*)`,
        })
        .from(caseClients)
        .innerJoin(cases, eq(caseClients.caseId, cases.id))
        .where(and(...filters));

      /*
       * DATA
       */

      const data = await db
        .select({
          id: cases.id,

          cnrNumber: cases.cnrNumber,

          referenceNumber: cases.referenceNumber,

          caseNumber: cases.caseNumber,

          year: cases.year,

          firstParty: cases.firstParty,

          oppositeParty: cases.oppositeParty,

          courtNumber: cases.courtNumber,

          nextDate: cases.nextHearingDate,

          caseType: caseTypes.name,

          status: cases.status,

          isDecided: cases.isDecided,

          isAbandoned: cases.isAbandoned,

          isArchived: cases.isArchived,

          updatedAt: cases.updatedAt,
        })
        .from(caseClients)
        .innerJoin(cases, eq(caseClients.caseId, cases.id))
        .leftJoin(caseTypes, eq(cases.caseTypeId, caseTypes.id))
        .where(and(...filters))
        .orderBy(desc(cases.updatedAt))
        .limit(limit)
        .offset((page - 1) * limit);

      /*
       * RESPONSE
       */

      return res.status(200).json({
        success: true,

        data,

        pagination: {
          page,
          limit,
          total: Number(total),
          totalPages: Math.ceil(Number(total) / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  },
  async updateClient(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();

      const parsed = updateClientSchema.safeParse(req.body);
      if (!parsed.success) {
        const { message, errors } = formatZodClientError(parsed.error);
        return res.status(400).json({
          success: false,
          message,
          errors,
        });
      }

      const { id } = req.params; // accepts clients.id (identityId) or clientProfiles.id

      const {
        officeId,
        companyName,
        firstName,
        lastName,
        phone,
        address,
        city,
        state,
        country,
        notes,
        status,
      } = parsed.data;

      const { tenantId } = req.user!;

      const profile = await db.query.clientProfiles.findFirst({
        where: and(
          eq(clientProfiles.tenantId, tenantId),
          or(eq(clientProfiles.identityId, id), eq(clientProfiles.id, id)),
        ),
      });

      if (!profile) {
        return res.status(404).json({
          success: false,
          message: "Client not found in your firm.",
        });
      }

      const identity = await db.query.clients.findFirst({
        where: eq(clients.id, profile.identityId),
      });

      if (!identity) {
        return res.status(404).json({
          success: false,
          message: "Client identity not found.",
        });
      }

      const resolvedOfficeId =
        officeId !== undefined
          ? await resolveTenantOfficeId(req, tenantId)
          : profile.officeId;

      // Check whether this client is shared across multiple organizations
      const [{ profileCount }] = await db
        .select({ profileCount: count() })
        .from(clientProfiles)
        .where(eq(clientProfiles.identityId, profile.identityId));
      const isSharedClient = profileCount > 1;

      // Unified name rule:
      // - Global `clients` and `client_profiles` ALWAYS share the exact same firstName & lastName.
      // - Only phone, address, city, state, country, companyName, and notes vary per chamber.
      // - If the client belongs ONLY to this single org (not shared yet), allow name correction
      //   synced to BOTH `clients` and `client_profiles`. If shared across 2+ orgs, keep name locked
      //   so neither org can alter the other org's client name.
      let finalFirstName = identity.firstName;
      let finalLastName = identity.lastName ?? null;

      if (!isSharedClient && (firstName !== undefined || lastName !== undefined)) {
        const nextFirst =
          firstName !== undefined
            ? cleanStrOrNull(firstName) || identity.firstName
            : identity.firstName;
        const nextLast =
          lastName !== undefined
            ? cleanStrOrNull(lastName)
            : (identity.lastName ?? null);

        if (nextFirst !== identity.firstName || nextLast !== (identity.lastName ?? null)) {
          await db
            .update(clients)
            .set({ firstName: nextFirst, lastName: nextLast })
            .where(eq(clients.id, profile.identityId));
          finalFirstName = nextFirst;
          finalLastName = nextLast;
        }
      }

      // Update THIS tenant's client_profiles row (keeping firstName/lastName synced with global identity)
      const [updatedProfile] = await db
        .update(clientProfiles)
        .set({
          officeId: resolvedOfficeId,
          ...(firstName !== undefined && {
            firstName: cleanStrOrNull(firstName) || profile.firstName || identity.firstName,
          }),
          ...(lastName !== undefined && { lastName: cleanStrOrNull(lastName) }),
          firstName: finalFirstName,
          lastName: finalLastName,
          ...(phone !== undefined && { phone: cleanStrOrNull(phone) }),
          ...(address !== undefined && { address: cleanStrOrNull(address) }),
          ...(city !== undefined && { city: cleanStrOrNull(city) }),
          ...(state !== undefined && { state: cleanStrOrNull(state) }),
          ...(country !== undefined && { country: cleanStrOrNull(country) }),
          ...(companyName !== undefined && { companyName: cleanStrOrNull(companyName) }),
          ...(notes !== undefined && { notes: cleanStrOrNull(notes) }),
          ...(status !== undefined &&
            (status === "active" || status === "inactive") && { status }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(clientProfiles.identityId, profile.identityId),
            eq(clientProfiles.tenantId, tenantId),
          ),
        )
        .returning();

      return res.status(200).json({
        success: true,
        message: "Client updated successfully.",
        data: {
          ...identity,
          id: identity.id,
          profileId: updatedProfile.id,
          tenantId: updatedProfile.tenantId,
          officeId: updatedProfile.officeId,
          firstName: updatedProfile.firstName || identity.firstName,
          lastName: updatedProfile.lastName ?? null,
          email: identity.email,
          avatar: identity.avatar,
          phone: updatedProfile.phone ?? null,
          address: updatedProfile.address ?? null,
          city: updatedProfile.city ?? null,
          state: updatedProfile.state ?? null,
          country: updatedProfile.country ?? null,
          companyName: updatedProfile.companyName ?? null,
          notes: updatedProfile.notes ?? null,
          isSharedClient,
          createdAt: updatedProfile.createdAt,
        },
      });
    } catch (error) {
      next(error);
    }
  },
  async deleteClient(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();
      const { id } = req.params; // accepts clients.id (identityId) or clientProfiles.id
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      /**
       * STRICT TENANT-ONLY DELETE (`client_profiles`):
       * - Deletes ONLY `client_profiles` row(s) belonging to THIS tenant (`tenantId`).
       * - Unlinks ONLY `case_clients` belonging to THIS tenant's cases (`cases.tenantId = tenantId`).
       * - NEVER deletes or modifies the global `clients` row, and NEVER touches any other tenant's
       *   `client_profiles`, cases, invoices, documents, or appointments.
       */
      const tenantProfiles = await db
        .select()
        .from(clientProfiles)
        .where(
          and(
            eq(clientProfiles.tenantId, tenantId),
            or(eq(clientProfiles.identityId, id), eq(clientProfiles.id, id)),
          ),
        );

      if (tenantProfiles.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Client not found in your firm.",
        });
      }

      const targetIdentityId = tenantProfiles[0].identityId;

      await db.transaction(async (tx) => {
        // 1. Unlink ONLY this tenant's cases from this client
        const firmCases = await tx
          .select({ id: cases.id })
          .from(cases)
          .where(eq(cases.tenantId, tenantId));

        if (firmCases.length > 0) {
          await tx
            .delete(caseClients)
            .where(
              and(
                eq(caseClients.clientId, targetIdentityId),
                inArray(
                  caseClients.caseId,
                  firmCases.map((c) => c.id),
                ),
              ),
            );
        }

        // 2. Delete ONLY this tenant's client_profiles row(s) — global `clients` is NEVER deleted!
        await tx
          .delete(clientProfiles)
          .where(
            and(
              eq(clientProfiles.identityId, targetIdentityId),
              eq(clientProfiles.tenantId, tenantId),
            ),
          );
      });

      return res.status(200).json({
        success: true,
        message: "Client removed from your firm successfully.",
      });
    } catch (error) {
      next(error);
    }
  },
  async getClientCaseSummary(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();
      const { clientId } = req.params;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      if (!clientId) {
        return res.status(400).json({
          success: false,
          message: "Client ID is required",
        });
      }

      // Verify client belongs to THIS tenant via client_profiles
      const profile = await db.query.clientProfiles.findFirst({
        where: and(
          eq(clientProfiles.identityId, clientId),
          eq(clientProfiles.tenantId, tenantId),
        ),
      });
      if (!profile) {
        return res.status(404).json({
          success: false,
          message: "Client not found in your firm.",
        });
      }

      /*
       * 1. CASE STATUS COUNTS (Strictly scoped to THIS tenant!)
       */

      const statusResult = await db
        .select({
          all: sql<number>`count(*)`,

          running: sql<number>`
          count(*) FILTER (
            WHERE
              ${cases.isDecided} = false
              AND ${cases.isAbandoned} = false
              AND ${cases.isArchived} = false
          )
        `,

          decidedAbandoned: sql<number>`
          count(*) FILTER (
            WHERE
              ${cases.isDecided} = true
              OR ${cases.isAbandoned} = true
          )
        `,
        })
        .from(cases)
        .innerJoin(caseClients, eq(caseClients.caseId, cases.id))
        .where(and(eq(caseClients.clientId, clientId), eq(cases.tenantId, tenantId)));

      const allCases = Number(statusResult[0]?.all ?? 0);
      const runningCases = Number(statusResult[0]?.running ?? 0);
      const decidedAbandonedCases = Number(
        statusResult[0]?.decidedAbandoned ?? 0,
      );

      /*
       * 2. TOTAL FEES + PAID FEES (Strictly scoped to THIS tenant!)
       */

      const paymentSubQuery = db
        .select({
          invoiceId: payments.invoiceId,

          paidAmount: sql<string>`
          COALESCE(SUM(${payments.amount}), 0)
        `.as("paid_amount"),
        })
        .from(payments)
        .groupBy(payments.invoiceId)
        .as("payment_totals");

      const feeResult = await db
        .select({
          totalFees: sql<string>`
          COALESCE(SUM(${invoices.total}), 0)
        `,

          totalPaid: sql<string>`
          COALESCE(
            SUM(
              COALESCE(${paymentSubQuery.paidAmount}, 0)
            ),
            0
          )
        `,
        })
        .from(invoices)
        .innerJoin(caseClients, eq(caseClients.caseId, invoices.caseId))
        .leftJoin(paymentSubQuery, eq(paymentSubQuery.invoiceId, invoices.id))
        .where(and(eq(caseClients.clientId, clientId), eq(invoices.tenantId, tenantId)));

      const totalFees = Number(feeResult[0]?.totalFees ?? 0);

      const totalPaid = Number(feeResult[0]?.totalPaid ?? 0);

      const totalPending = Math.max(totalFees - totalPaid, 0);

      /*
       * 3. PENDING FEE CASE (Strictly scoped to THIS tenant!)
       */

      const pendingFeeCasesResult = await db
        .select({
          count: sql<number>`
          COUNT(*)
        `,
        })
        .from(
          db
            .select({
              caseId: invoices.caseId,

              totalFees: sql<string>`
              COALESCE(SUM(${invoices.total}), 0)
            `.as("total_fees"),

              totalPaid: sql<string>`
              COALESCE(
                SUM(
                  COALESCE(${paymentSubQuery.paidAmount}, 0)
                ),
                0
              )
            `.as("total_paid"),
            })
            .from(invoices)
            .innerJoin(caseClients, eq(caseClients.caseId, invoices.caseId))
            .leftJoin(
              paymentSubQuery,
              eq(paymentSubQuery.invoiceId, invoices.id),
            )
            .where(and(eq(caseClients.clientId, clientId), eq(invoices.tenantId, tenantId)))
            .groupBy(invoices.caseId)
            .as("case_fee_totals"),
        )
        .where(sql`total_fees > total_paid`);

      const pendingFeeCases = Number(pendingFeeCasesResult[0]?.count ?? 0);

      /*
       * 4. RESPONS
       */

      return res.status(200).json({
        success: true,
        message: "Client case summary fetched successfully",

        data: {
          statusCounts: {
            all: allCases,
            running: runningCases,
            decidedAbandoned: decidedAbandonedCases,
            pendingFee: pendingFeeCases,
          },

          fees: {
            total: totalFees,
            paid: totalPaid,
            pending: totalPending,
          },
        },
      });
    } catch (error) {
      console.error("Get Client Case Summary Error:", error);

      return next(CustomErrorHandler.serverError());
    }
  },
  async getClientPendingFees(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();
      const { clientId } = req.params;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }

      // Verify client belongs to THIS tenant via client_profiles
      const profile = await db.query.clientProfiles.findFirst({
        where: and(
          eq(clientProfiles.identityId, clientId),
          eq(clientProfiles.tenantId, tenantId),
        ),
      });
      if (!profile) {
        return res.status(404).json({
          success: false,
          message: "Client not found in your firm.",
        });
      }
      const page = Math.max(Number(req.query.page) || 1, 1);
      const limit = Math.max(Number(req.query.limit) || 10, 1);
      const search = String(req.query.search || "").trim();

      if (!clientId) {
        return res.status(400).json({
          success: false,
          message: "Client ID is required",
        });
      }

      const offset = (page - 1) * limit;

      /*
       * 1. PAYMENT TOTAL PER INVOICE
       */

      const paymentSubQuery = db
        .select({
          invoiceId: payments.invoiceId,

          paidAmount: sql<string>`
          COALESCE(SUM(${payments.amount}), 0)
        `.as("paid_amount"),
        })
        .from(payments)
        .groupBy(payments.invoiceId)
        .as("payment_totals");

      /*
       * 2. TOTAL FEES / PAID FEES PER CASE (Strictly scoped to THIS tenant!)
       */

      const caseFeeSubQuery = db
        .select({
          caseId: invoices.caseId,

          totalFees: sql<string>`
          COALESCE(SUM(${invoices.total}), 0)
        `.as("total_fees"),

          feesPaid: sql<string>`
          COALESCE(
            SUM(
              COALESCE(${paymentSubQuery.paidAmount}, 0)
            ),
            0
          )
        `.as("fees_paid"),
        })
        .from(invoices)
        .leftJoin(paymentSubQuery, eq(paymentSubQuery.invoiceId, invoices.id))
        .where(and(isNotNull(invoices.caseId), eq(invoices.tenantId, tenantId)))
        .groupBy(invoices.caseId)
        .as("case_fee_totals");

      /*
       * 3. BASE CONDITION (Strictly scoped to THIS tenant!)
       */

      const conditions = [
        eq(caseClients.clientId, clientId),
        eq(cases.tenantId, tenantId),
        sql`
        ${caseFeeSubQuery.totalFees} >
        ${caseFeeSubQuery.feesPaid}
      `,
      ];

      /*
       * Search by:
       * - case number
       * - first party
       * - opposite party
       */

      if (search) {
        conditions.push(
          or(
            ilike(cases.caseNumber, `%${search}%`),
            ilike(cases.firstParty, `%${search}%`),
            ilike(cases.oppositeParty, `%${search}%`),
          )!,
        );
      }

      /*
       * 4. TOTAL COUNT
       */

      const countResult = await db
        .select({
          count: sql<number>`COUNT(*)`,
        })
        .from(caseClients)
        .innerJoin(
          caseFeeSubQuery,
          eq(caseFeeSubQuery.caseId, caseClients.caseId),
        )
        .innerJoin(cases, eq(cases.id, caseClients.caseId))
        .where(and(...conditions));

      const total = Number(countResult[0]?.count ?? 0);

      /*
       * 5. FETCH PAGINATED CASES
       */

      const pendingCases = await db
        .select({
          id: cases.id,

          caseNumber: cases.caseNumber,

          firstParty: cases.firstParty,

          oppositeParty: cases.oppositeParty,

          totalFees: sql<string>`
          ${caseFeeSubQuery.totalFees}
        `,

          feesPaid: sql<string>`
          ${caseFeeSubQuery.feesPaid}
        `,

          feesPending: sql<string>`
          (
            ${caseFeeSubQuery.totalFees} -
            ${caseFeeSubQuery.feesPaid}
          )
        `,
        })
        .from(caseClients)
        .innerJoin(
          caseFeeSubQuery,
          eq(caseFeeSubQuery.caseId, caseClients.caseId),
        )
        .innerJoin(cases, eq(cases.id, caseClients.caseId))
        .where(and(...conditions))
        .orderBy(cases.caseNumber)
        .limit(limit)
        .offset(offset);

      /*
       * 6. RESPONSE
       */

      const totalPages = Math.ceil(total / limit);

      return res.status(200).json({
        success: true,
        message: "Client pending fee cases fetched successfully",

        data: pendingCases.map((item) => ({
          id: item.id,
          caseNumber: item.caseNumber,
          firstParty: item.firstParty,
          oppositeParty: item.oppositeParty,

          totalFees: Number(item.totalFees ?? 0),
          feesPaid: Number(item.feesPaid ?? 0),
          feesPending: Number(item.feesPending ?? 0),
        })),

        pagination: {
          page,
          limit,
          total,
          totalPages,
        },
      });
    } catch (error) {
      console.error("Get Client Pending Fees Error:", error);

      return next(CustomErrorHandler.serverError());
    }
  },
  async getClientFeeLedger(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();
      const { clientId } = req.params;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }
      const page = Math.max(Number(req.query.page) || 1, 1);
      const limit = Math.max(Number(req.query.limit) || 10, 1);
      const search = String(req.query.search || "")
        .trim()
        .toLowerCase();

      if (!clientId) {
        return res.status(400).json({
          success: false,
          message: "Client ID is required",
        });
      }

      // Verify client belongs to this tenant via client_profiles
      const profile = await db.query.clientProfiles.findFirst({
        where: and(eq(clientProfiles.identityId, clientId), eq(clientProfiles.tenantId, tenantId)),
      });

      if (!profile) {
        return res.status(404).json({
          success: false,
          message: "Client not found",
        });
      }

      // Get ledger
      const ledger = await db.query.clientLedger.findMany({
        where: and(
          eq(clientLedger.clientId, clientId),
          eq(clientLedger.tenantId, tenantId),
        ),
        with: {
          case: true,
          invoice: true,
          payment: true,
        },
        orderBy: (ledger, { asc }) => [asc(ledger.transactionDate)],
      });

      // Search
      const filteredLedger = search
        ? ledger.filter((entry) => {
          const searchText = [
            entry.description,
            entry.case?.caseNumber,
            entry.case?.firstParty,
            entry.case?.oppositeParty,
            entry.invoice?.invoiceNo,
            entry.payment?.paymentMethod,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();

          return searchText.includes(search);
        })
        : ledger;

      // Running balance & summary
      let balance = 0;
      let totalBilled = 0;
      let totalPaid = 0;

      const ledgerWithBalance = filteredLedger.map((entry) => {
        const billed = entry.paymentId ? 0 : Number(entry.debit || 0);
        const paid = entry.paymentId ? Number(entry.credit || 0) : 0;

        totalBilled += billed;
        totalPaid += paid;
        balance += billed - paid;

        let displayDescription = entry.description;
        if (entry.paymentId && (!displayDescription || displayDescription.startsWith("Invoice updated:"))) {
          displayDescription = `Payment Received${entry.payment?.paymentMethod ? ` via ${entry.payment.paymentMethod}` : ""}`;
        }

        return {
          id: entry.id,
          date: entry.transactionDate,
          caseNumber: entry.case?.caseNumber ?? null,
          firstParty: entry.case?.firstParty ?? null,
          oppositeParty: entry.case?.oppositeParty ?? null,
          description: displayDescription,
          mode:
            entry.payment?.paymentMethod ??
            (entry.invoice ? "Invoice" : "Ledger"),
          billed,
          paid,
          balance,
        };
      });

      const totalBalance = totalBilled - totalPaid;

      // Pagination
      const total = ledgerWithBalance.length;
      const totalPages = Math.ceil(total / limit);
      const offset = (page - 1) * limit;

      return res.status(200).json({
        success: true,
        message: "Client fee ledger fetched successfully",
        data: ledgerWithBalance.slice(offset, offset + limit),
        summary: {
          totalBilled,
          totalPaid,
          totalBalance,
        },
        pagination: {
          page,
          limit,
          total,
          totalPages,
        },
      });
    } catch (error) {
      console.error("Get Client Fee Ledger Error:", error);

      return next(CustomErrorHandler.serverError());
    }
  },
  async getclienForFrom(req: Request, res: Response, next: NextFunction) {
    try {
      await ensureClientProfilesReady();
      const tenantId = req.user?.tenantId;
      const search = String(req.query.search ?? "").trim();
      const queryOfficeId = cleanStrOrNull(req.query.officeId);
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized());
      }
      // Strictly scope client list to this tenant via client_profiles join
      const clientsData = await db
        .select({
          id: clients.id,
          firstName: clients.firstName,
          lastName: clients.lastName,
          email: clients.email,
          phone: clientProfiles.phone,
          companyName: clientProfiles.companyName,
        })
        .from(clientProfiles)
        .innerJoin(clients, eq(clientProfiles.identityId, clients.id))
        .where(
          and(
            eq(clientProfiles.tenantId, tenantId),
            queryOfficeId ? eq(clientProfiles.officeId, queryOfficeId) : undefined,
            search
              ? or(
                ilike(clients.firstName, `%${search}%`),
                ilike(clients.lastName, `%${search}%`),
                ilike(clients.email, `%${search}%`),
                ilike(clientProfiles.phone, `%${search}%`),
                ilike(clientProfiles.companyName, `%${search}%`),
              )
              : undefined,
          ),
        )
        .orderBy(clients.firstName);

      // Deduplicate by client identity id in case a client has multiple office profiles in this tenant
      const seen = new Set<string>();
      const data = clientsData
        .filter((client) => {
          if (seen.has(client.id)) return false;
          seen.add(client.id);
          return true;
        })
        .map((client) => ({
          id: client.id,
          name:
            `${client.firstName ?? ""} ${client.lastName ?? ""}`.trim() ||
            client.companyName ||
            "",
          email: client.email || "",
          phone: client.phone || "",
          companyName: client.companyName || "",
        }));

      return res.status(200).json({
        success: true,
        data,
      });
    } catch (error) {
      next(error);
    }
  },
};

export default clientController;
