import { and, eq, ne } from "drizzle-orm";
import { NextFunction, Request, Response } from "express";
import db from "../../db/index.js";
import { cases, underSections } from "../../db/schema/index.js";
import ResponseHandler from "../../utils/responseHandler.js";
import CustomErrorHandler from "../../utils/customErrorHandler.js";
import slugify from "slugify";

const underSectionController = {
  async getunderSections(req: Request, res: Response, next: NextFunction) {
    const tenantId = req.user.tenantId;
    try {
      const underSectiondata = await db.query.underSections.findMany({
        where: eq(underSections.tenantId, tenantId),
        columns: {
          id: true,
          actName: true,
          description: true,
          section: true,
        },
      });

      return res
        .status(200)
        .send(
          ResponseHandler(
            200,
            "underSections fetched successfully",
            underSectiondata,
          ),
        );
    } catch (error) {
      console.error(error);
      return next(CustomErrorHandler.serverError());
    }
  },
  async createunderSection(req: Request, res: Response, next: NextFunction) {
    try {
      const actName = String(req.body.actName ?? "").trim();
      const section = String(req.body.section ?? "").trim();
      const description =
        req.body.description !== undefined && req.body.description !== null
          ? String(req.body.description).trim()
          : "";
      const tenantId = req.user.tenantId;

      if (!actName) {
        return next(
          CustomErrorHandler.badRequest("Act Name is required"),
        );
      }

      if (!section) {
        return next(
          CustomErrorHandler.badRequest("Section is required"),
        );
      }

      const slug = slugify(`${actName} ${section}`, {
        lower: true,
        strict: true,
        trim: true,
      });

      const existingunderSection = await db.query.underSections.findFirst({
        where: and(
          eq(underSections.slug, slug),
          eq(underSections.tenantId, tenantId),
        ),
      });

      if (existingunderSection) {
        return next(
          CustomErrorHandler.badRequest("Under Section already exists"),
        );
      }

      await db.insert(underSections).values({
        actName,
        section,
        slug,
        tenantId,
        description: description || null,
      });

      return res
        .status(201)
        .send(ResponseHandler(201, "Under Section created successfully"));
    } catch (error) {
      console.log(error);
      return next(CustomErrorHandler.serverError());
    }
  },
  async updateunderSection(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const tenantId = req.user.tenantId;
      const actName = String(req.body.actName ?? "").trim();
      const section = String(req.body.section ?? "").trim();
      const description =
        req.body.description !== undefined && req.body.description !== null
          ? String(req.body.description).trim()
          : "";

      if (!id) {
        return next(
          CustomErrorHandler.badRequest("Under Section id is required"),
        );
      }

      if (!actName) {
        return next(
          CustomErrorHandler.badRequest("Act Name is required"),
        );
      }

      if (!section) {
        return next(
          CustomErrorHandler.badRequest("Section is required"),
        );
      }

      const slug = slugify(`${actName} ${section}`, {
        lower: true,
        strict: true,
        trim: true,
      });

      const underSection = await db.query.underSections.findFirst({
        where: and(
          eq(underSections.id, id),
          eq(underSections.tenantId, tenantId),
        ),
      });

      if (!underSection) {
        return next(CustomErrorHandler.notFound("Under Section not found"));
      }
      if (slug && slug !== underSection.slug) {
        const duplicateName = await db.query.underSections.findFirst({
          where: and(
            eq(underSections.slug, slug),
            eq(underSections.tenantId, tenantId),
            ne(underSections.id, id),
          ),
        });

        if (duplicateName) {
          return next(
            CustomErrorHandler.badRequest(
              "Under Section already exists",
            ),
          );
        }
      }
      await db
        .update(underSections)
        .set({
          actName,
          section,
          slug,
          description: description || null,
        })
        .where(eq(underSections.id, id));

      return res
        .status(200)
        .send(ResponseHandler(200, "Under Section updated successfully"));
    } catch (error) {
      console.error(error);
      return next(CustomErrorHandler.serverError());
    }
  },
  async deleteunderSection(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const tenantId = req.user.tenantId;

      if (!id) {
        return next(CustomErrorHandler.badRequest("Under Section id is required"));
      }

      const underSection = await db.query.underSections.findFirst({
        where: and(
          eq(underSections.id, id),
          eq(underSections.tenantId, tenantId),
        ),
      });

      if (!underSection) {
        return next(CustomErrorHandler.notFound("Under Section not found"));
      }

      const assignedCase = await db.query.cases.findFirst({
        where: and(eq(cases.underSectionId, id), eq(cases.tenantId, tenantId)),
      });

      if (assignedCase) {
        return next(
          CustomErrorHandler.badRequest(
            "Under Section is assigned to one or more cases. Remove or update those cases first.",
          ),
        );
      }

      await db
        .delete(underSections)
        .where(
          and(eq(underSections.id, id), eq(underSections.tenantId, tenantId)),
        );

      return res
        .status(200)
        .send(ResponseHandler(200, "Under Section deleted successfully"));
    } catch (error) {
      console.error(error);
      return next(CustomErrorHandler.serverError());
    }
  },
};

export default underSectionController;
