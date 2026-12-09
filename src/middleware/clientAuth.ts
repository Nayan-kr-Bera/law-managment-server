import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import db from "../db/index.js";
import clients from "../db/schema/clients/clients.js";
import clientProfiles from "../db/schema/clients/clientProfiles.js";
import { and, eq } from "drizzle-orm";
import JwtService from "../utils/jwtServices.js";
import { AppError } from "./errorHandler.js";
import { IClientJwtPayload } from "../@types/payload.types.js";

const clientAuth = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const authHeader = req.headers.authorization;
    let token: string | undefined;

    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.split(" ")[1];
    } else if (typeof req.query.token === "string" && req.query.token) {
      token = req.query.token;
    }

    if (!token) {
      throw new AppError("Unauthorized Client", 401);
    }
    const decoded = JwtService.verifyClient(token);

    if (!decoded || (!decoded.clientUserId && !decoded.clientId)) {
      throw new AppError("Invalid client token payload", 401);
    }

    if (decoded.requiresProfileSelection) {
      throw new AppError(
        "Profile selection required. Please call /auth/select-profile first.",
        403,
      );
    }

    const targetClientId = decoded.clientId || decoded.clientUserId;
    if (targetClientId) {
      const existingClient = await db.query.clients.findFirst({
        where: eq(clients.id, targetClientId),
      });

      if (!existingClient) {
        throw new AppError("Client account not found", 401);
      }
    }

    let activeProfile: typeof clientProfiles.$inferSelect | undefined;

    if (decoded.profileId) {
      activeProfile = await db.query.clientProfiles.findFirst({
        where: eq(clientProfiles.id, decoded.profileId),
      });

      // If Org X deleted/unlinked this client while they still belong to Org Y,
      // seamlessly fall back to another active chamber profile instead of locking them out.
      if ((!activeProfile || activeProfile.status !== "active") && targetClientId) {
        const fallbackProfile = await db.query.clientProfiles.findFirst({
          where: and(
            eq(clientProfiles.identityId, targetClientId),
            eq(clientProfiles.status, "active"),
          ),
        });
        if (fallbackProfile) {
          activeProfile = fallbackProfile;
          decoded.profileId = fallbackProfile.id;
          decoded.tenantId = fallbackProfile.tenantId;
          decoded.officeId = fallbackProfile.officeId ?? undefined;
        }
      }

      if (!activeProfile) {
        throw new AppError("Client firm profile not found", 401);
      }

      if (activeProfile.status !== "active") {
        throw new AppError(
          "Your access to this law firm has been deactivated. Please contact the firm.",
          403,
        );
      }

      if (activeProfile.identityId !== targetClientId) {
        throw new AppError("Token profile mismatch", 401);
      }
    }

    req.clientUser = decoded;

    const headerTenantId = req.headers["x-tenant-id"] as string | undefined;
    const headerOfficeId = req.headers["x-office-id"] as string | undefined;

    // Only honor x-tenant-id header if the client actually has an active membership in that tenant
    if (headerTenantId && targetClientId && headerTenantId !== decoded.tenantId) {
      const headerProfile = await db.query.clientProfiles.findFirst({
        where: and(
          eq(clientProfiles.identityId, targetClientId),
          eq(clientProfiles.tenantId, headerTenantId),
          eq(clientProfiles.status, "active"),
        ),
      });
      if (headerProfile) {
        req.tenantId = headerTenantId;
        req.officeId = headerOfficeId || headerProfile.officeId || undefined;
      } else {
        req.tenantId = decoded.tenantId;
        req.officeId = decoded.officeId;
        // Overwrite stale x-tenant-id / x-office-id headers (e.g. after Org X removed the client)
        if (decoded.tenantId) {
          req.headers["x-tenant-id"] = decoded.tenantId;
        } else {
          delete req.headers["x-tenant-id"];
        }
        if (decoded.officeId) {
          req.headers["x-office-id"] = decoded.officeId;
        } else {
          delete req.headers["x-office-id"];
        }
      }
    } else {
      req.tenantId = decoded.tenantId;
      req.officeId = headerOfficeId || decoded.officeId;
    }

    next();
  } catch (err) {
    if (
      err instanceof jwt.TokenExpiredError ||
      err instanceof jwt.JsonWebTokenError
    ) {
      return next(new AppError("Unauthorized Client Token", 401));
    }

    return next(err);
  }
};

export default clientAuth;
