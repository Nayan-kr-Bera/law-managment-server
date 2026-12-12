import { Request, Response, NextFunction } from "express";
import { and, eq, ilike, isNull } from "drizzle-orm";

import db from "../../db/index.js";
import users from "../../db/schema/users.js";
import CustomErrorHandler from "../../utils/customErrorHandler.js";
import {
  deleteFileFromCloudinary,
  uploadFileToCloudinary,
} from "../../services/cloudinary.service.js";
import tenants from "../../db/schema/tenants.js";
import userScopes from "../../db/schema/userScope.js";

const userController = {
  async getUsers(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;

      if (!tenantId) {
        return next(
          CustomErrorHandler.notFound("Tenant information not found"),
        );
      }

      const search =
        typeof req.query.search === "string" ? req.query.search.trim() : "";

      const conditions = [isNull(users.deletedAt)];

      if (search) {
        conditions.push(ilike(users.name, `%${search}%`));
      }

      const userList = await db
        .selectDistinct({
          id: users.id,
          name: users.name,
          email: users.email,
          phone: users.phone,
          avatar: users.avatar,
          isEmailVerified: users.isEmailVerified,
          isPhoneVerified: users.isPhoneVerified,
          status: users.status,
          lastLoginAt: users.lastLoginAt,
          createdAt: users.createdAt,
          updatedAt: users.updatedAt,
        })
        .from(users)
        .innerJoin(userScopes, eq(userScopes.userId, users.id))
        .where(and(...conditions, eq(userScopes.tenantId, tenantId)));

      return res.status(200).json({
        success: true,
        message: "Users fetched successfully",
        data: userList,
      });
    } catch (error) {
      next(error);
    }
  },

  async getUserById(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;

      const requesterId = req.user?.userId;
      const tenantId = req.user?.tenantId;
      if (id !== requesterId) {
        if (!tenantId) {
          return next(CustomErrorHandler.forbidden("Access denied"));
        }
        const [scope] = await db
          .select({ id: userScopes.id })
          .from(userScopes)
          .where(and(eq(userScopes.userId, id), eq(userScopes.tenantId, tenantId)))
          .limit(1);
        if (!scope) {
          return next(CustomErrorHandler.notFound("User not found"));
        }
      }
      const user = await db.query.user.findFirst({
        where: and(eq(users.id, id), isNull(users.deletedAt)),
        columns: {
          id: true,
          name: true,
          email: true,
          phone: true,
          avatar: true,
          password: true,
          authProvider: true,
          isEmailVerified: true,
          isPhoneVerified: true,
          status: true,
          lastLoginAt: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      if (!user) {
        return next(CustomErrorHandler.notFound("User not found"));
      }

      const { password: rawPassword, ...safeUser } = user;

      return res.status(200).json({
        success: true,
        message: "User fetched successfully",
        data: {
          ...safeUser,
          hasPassword: Boolean(rawPassword),
        },
      });
    } catch (error) {
      next(error);
    }
  },
  async updateUser(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const { name, email, phone } = req.body;
      const requesterId = req.user?.userId;
      const tenantId = req.user?.tenantId;
      if (id !== requesterId) {
        if (!tenantId) {
          return next(CustomErrorHandler.forbidden("Access denied"));
        }
        const [scope] = await db
          .select({ id: userScopes.id })
          .from(userScopes)
          .where(and(eq(userScopes.userId, id), eq(userScopes.tenantId, tenantId)))
          .limit(1);
        if (!scope) {
          return next(CustomErrorHandler.forbidden("You do not have permission to update this user"));
        }
      }

      const existingUser = await db.query.user.findFirst({
        where: and(eq(users.id, id), isNull(users.deletedAt)),
        columns: {
          id: true,
          avatar: true,
        },
      });

      if (!existingUser) {
        console.log("User not found:", id);

        return next(CustomErrorHandler.notFound("User not found"));
      }

      let avatarUrl: string | undefined;

      if (req.file) {
        if (existingUser.avatar) {
          try {
            await deleteFileFromCloudinary(existingUser.avatar, "image");
          } catch (deleteError) {
            console.error("Failed to delete old avatar from Cloudinary:", deleteError);
          }
        }

        const uploadedFile = await uploadFileToCloudinary({
          buffer: req.file.buffer,
          originalName: req.file.originalname,
          mimetype: req.file.mimetype,
          folder: "mi_law_practice",
        });

        avatarUrl = uploadedFile.secureUrl;
      }

      const [updatedUser] = await db
        .update(users)
        .set({
          ...(name !== undefined && { name }),
          ...(email !== undefined && { email }),
          ...(phone !== undefined && { phone }),
          ...(avatarUrl !== undefined && {
            avatar: avatarUrl,
          }),
          updatedBy: req.user?.userId,
          updatedAt: new Date(),
        })
        .where(and(eq(users.id, id), isNull(users.deletedAt)))
        .returning({
          id: users.id,
          name: users.name,
          email: users.email,
          phone: users.phone,
          avatar: users.avatar,
          status: users.status,
          updatedAt: users.updatedAt,
        });

      if (!updatedUser) {
        return next(CustomErrorHandler.notFound("User not found"));
      }

      return res.status(200).json({
        success: true,
        message: "User updated successfully",
        data: updatedUser,
      });
    } catch (error) {
      next(error);
    }
  },

  async updateUserStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const { status } = req.body;
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.forbidden("Access denied"));
      }
      const [scope] = await db
        .select({ id: userScopes.id })
        .from(userScopes)
        .where(and(eq(userScopes.userId, id), eq(userScopes.tenantId, tenantId)))
        .limit(1);
      if (!scope) {
        return next(CustomErrorHandler.notFound("User not found"));
      }

      if (!status) {
        return next(CustomErrorHandler.badRequest("Status is required"));
      }

      const [updatedUser] = await db
        .update(users)
        .set({
          status,
          updatedBy: req.user?.userId,
          updatedAt: new Date(),
        })
        .where(and(eq(users.id, id), isNull(users.deletedAt)))
        .returning({
          id: users.id,
          name: users.name,
          email: users.email,
          status: users.status,
          updatedAt: users.updatedAt,
        });

      if (!updatedUser) {
        return next(CustomErrorHandler.notFound("User not found"));
      }

      return res.status(200).json({
        success: true,
        message: "User status updated successfully",
        data: updatedUser,
      });
    } catch (error) {
      next(error);
    }
  },
  async deleteUser(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;

      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.forbidden("Access denied"));
      }
      const [scope] = await db
        .select({ id: userScopes.id })
        .from(userScopes)
        .where(and(eq(userScopes.userId, id), eq(userScopes.tenantId, tenantId)))
        .limit(1);
      if (!scope) {
        return next(CustomErrorHandler.notFound("User not found"));
      }
      const existingUser = await db.query.user.findFirst({
        where: and(eq(users.id, id), isNull(users.deletedAt)),
        columns: {
          id: true,
          name: true,
          email: true,
          avatar: true,
        },
      });

      if (!existingUser) {
        return next(CustomErrorHandler.notFound("User not found"));
      }

      if (existingUser.avatar) {
        await deleteFileFromCloudinary(existingUser.avatar, "image");
      }

      const [deletedUser] = await db
        .update(users)
        .set({
          deletedAt: new Date(),
          deletedBy: req.user?.userId,
          updatedAt: new Date(),
        })
        .where(and(eq(users.id, id), isNull(users.deletedAt)))
        .returning({
          id: users.id,
          name: users.name,
          email: users.email,
        });

      if (!deletedUser) {
        return next(CustomErrorHandler.notFound("User not found"));
      }

      return res.status(200).json({
        success: true,
        message: "User deleted successfully",
        data: deletedUser,
      });
    } catch (error) {
      console.error("DELETE USER ERROR:", error);

      return next(error);
    }
  },
  async getMyTenants(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user.userId;

      const userTenants = await db
        .selectDistinct({
          id: tenants.id,
          name: tenants.name,
          slug: tenants.slug,
          logo: tenants.logo,
          gst: tenants.gst,
          organisationEmail: tenants.organisationEmail,
          organisationPhone: tenants.organisationPhone,
          timezone: tenants.timezone,
          status: tenants.status,

          isDefault: userScopes.isDefault,
        })
        .from(userScopes)
        .innerJoin(tenants, eq(userScopes.tenantId, tenants.id))
        .where(eq(userScopes.userId, userId));

      return res.status(200).json({
        success: true,
        message: "My tenants fetched successfully",
        data: userTenants,
      });
    } catch (error) {
      next(error);
    }
  },
};

export default userController;
