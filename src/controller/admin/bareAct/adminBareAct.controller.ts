import { NextFunction, Request, Response } from "express";
import bareActService from "../../../services/bareAct.service.js";
import indiaCodeService from "../../../services/indiaCode.service.js";
import openIndiaLawService from "../../../services/openIndiaLaw.service.js";
import {
  bulkImportBareActSchema,
  createBareActSchema,
  createChapterSchema,
  createSectionSchema,
  updateBareActSchema,
  updateChapterSchema,
  updateSectionSchema,
  assignSectionsToChapterSchema,
  unassignSectionsSchema,
} from "../../../validators/bareAct.validator.js";
import { eq } from "drizzle-orm";
import db from "../../../db/index.js";
import { bareActs } from "../../../db/schema/index.js";
import ResponseHandler from "../../../utils/responseHandler.js";

export const adminBareActController = {
  async getActs(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        q,
        category,
        jurisdiction,
        state,
        status,
        source,
        year,
        isFeatured,
        page,
        limit,
        sortBy,
        sortOrder,
      } = req.query;

      const result = await bareActService.listActs({
        q: q as string,
        category: category as string,
        jurisdiction: jurisdiction as string,
        state: state as string,
        status: status as string,
        source: source as string,
        year: year ? Number(year) : undefined,
        isFeatured: isFeatured !== undefined ? isFeatured === "true" : undefined,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        sortBy: sortBy as "title" | "year" | "totalSections" | "createdAt" | undefined,
        sortOrder: sortOrder as "asc" | "desc" | undefined,
      });

      return res
        .status(200)
        .json(ResponseHandler(200, "Acts fetched for admin console", result));
    } catch (error) {
      return next(error);
    }
  },

  async getActSlugs(req: Request, res: Response, next: NextFunction) {
    try {
      const rows = await db.select({ slug: bareActs.slug }).from(bareActs);
      const slugs = rows.map((r) => r.slug).filter(Boolean);
      return res.status(200).json(ResponseHandler(200, "Act slugs fetched", slugs));
    } catch (error) {
      return next(error);
    }
  },

  async getActById(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const act = await bareActService.getActBySlugOrId(id);
      return res
        .status(200)
        .json(ResponseHandler(200, "Act details fetched successfully", act));
    } catch (error) {
      return next(error);
    }
  },

  async createAct(req: Request, res: Response, next: NextFunction) {
    try {
      const validated = createBareActSchema.parse(req.body);
      const adminUserId = req.adminUser?.userId || req.user?.userId;

      const created = await bareActService.createAct(validated, adminUserId);
      return res
        .status(201)
        .json(ResponseHandler(201, "Bare act created successfully", created));
    } catch (error) {
      return next(error);
    }
  },

  async updateAct(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const validated = updateBareActSchema.parse(req.body);
      const updated = await bareActService.updateAct(id, validated);
      return res
        .status(200)
        .json(ResponseHandler(200, "Bare act updated successfully", updated));
    } catch (error) {
      return next(error);
    }
  },

  async deleteAct(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const result = await bareActService.deleteAct(id);
      return res.status(200).json(ResponseHandler(200, result.message));
    } catch (error) {
      return next(error);
    }
  },

  async createChapter(req: Request, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const validated = createChapterSchema.parse(req.body);
      const chapter = await bareActService.createChapter(id, validated);
      return res
        .status(201)
        .json(ResponseHandler(201, "Chapter added successfully", chapter));
    } catch (error) {
      return next(error);
    }
  },

  async updateChapter(req: Request, res: Response, next: NextFunction) {
    try {
      const chapterId = req.params.chapterId as string;
      const validated = updateChapterSchema.parse(req.body);
      const updated = await bareActService.updateChapter(chapterId, validated);
      return res
        .status(200)
        .json(ResponseHandler(200, "Chapter updated successfully", updated));
    } catch (error) {
      return next(error);
    }
  },

  async deleteChapter(req: Request, res: Response, next: NextFunction) {
    try {
      const chapterId = req.params.chapterId as string;
      const result = await bareActService.deleteChapter(chapterId);
      return res.status(200).json(ResponseHandler(200, result.message));
    } catch (error) {
      return next(error);
    }
  },

  async assignSections(req: Request, res: Response, next: NextFunction) {
    try {
      const chapterId = req.params.chapterId as string;
      const validated = assignSectionsToChapterSchema.parse(req.body);
      const result = await bareActService.assignSectionsToChapter(chapterId, validated);
      return res.status(200).json(ResponseHandler(200, result.message, result));
    } catch (error) {
      return next(error);
    }
  },

  async unassignSections(req: Request, res: Response, next: NextFunction) {
    try {
      const validated = unassignSectionsSchema.parse(req.body);
      const result = await bareActService.unassignSections(validated.sectionIds);
      return res.status(200).json(ResponseHandler(200, result.message, result));
    } catch (error) {
      return next(error);
    }
  },

  async createSection(req: Request, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const validated = createSectionSchema.parse(req.body);
      const section = await bareActService.createSection(id, validated);
      return res
        .status(201)
        .json(ResponseHandler(201, "Section created successfully", section));
    } catch (error) {
      return next(error);
    }
  },

  async updateSection(req: Request, res: Response, next: NextFunction) {
    try {
      const sectionId = req.params.sectionId as string;
      const validated = updateSectionSchema.parse(req.body);
      const updated = await bareActService.updateSection(sectionId, validated);
      return res
        .status(200)
        .json(ResponseHandler(200, "Section updated successfully", updated));
    } catch (error) {
      return next(error);
    }
  },

  async deleteSection(req: Request, res: Response, next: NextFunction) {
    try {
      const sectionId = req.params.sectionId as string;
      const result = await bareActService.deleteSection(sectionId);
      return res.status(200).json(ResponseHandler(200, result.message));
    } catch (error) {
      return next(error);
    }
  },

  async bulkImportAct(req: Request, res: Response, next: NextFunction) {
    try {
      const validated = bulkImportBareActSchema.parse(req.body);
      const adminUserId = req.adminUser?.userId || req.user?.userId;
      const result = await bareActService.bulkImportAct(validated, adminUserId);
      return res
        .status(201)
        .json(ResponseHandler(201, "Bare act bulk imported successfully", result));
    } catch (error) {
      return next(error);
    }
  },

  async seedLibrary(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await bareActService.reseedLibrary();
      return res.status(200).json(ResponseHandler(200, result.message));
    } catch (error) {
      return next(error);
    }
  },

  async searchIndiaCode(req: Request, res: Response, next: NextFunction) {
    try {
      const { q, jurisdiction, ministry, year, limit, offset } = req.query;
      const cleanQ = q && q !== "undefined" && q !== "null" ? String(q).trim() : "";
      const cleanJur =
        jurisdiction && jurisdiction !== "undefined" && jurisdiction !== "null" && jurisdiction !== "all"
          ? String(jurisdiction).trim()
          : undefined;
      const cleanMinistry =
        ministry && ministry !== "undefined" && ministry !== "null" ? String(ministry).trim() : undefined;

      console.log(`[AdminBareActController] searchIndiaCode called: q="${cleanQ}", jurisdiction="${cleanJur || "all"}", limit=${limit}`);

      const result = await indiaCodeService.searchActs(cleanQ, {
        jurisdiction: cleanJur,
        ministry: cleanMinistry,
        year: year ? Number(year) : undefined,
        limit: limit ? Number(limit) : 24,
        offset: offset ? Number(offset) : 0,
      });
      return res
        .status(200)
        .json(ResponseHandler(200, "IndiaCode Acts fetched successfully", result));
    } catch (error) {
      return next(error);
    }
  },

  async previewIndiaCodeAct(req: Request, res: Response, next: NextFunction) {
    try {
      const { actSlug } = req.params;
      const cleanSlug = (actSlug || "").trim();
      if (!cleanSlug || cleanSlug === "undefined" || cleanSlug === "null") {
        return res.status(400).json(ResponseHandler(400, "A valid actSlug is required to preview an enactment"));
      }

      let result: Record<string, unknown> & {
        act?: Record<string, unknown>;
        count?: number;
        sections?: Record<string, unknown>[];
      };
      try {
        result = (await indiaCodeService.getActOverview(cleanSlug)) as unknown as typeof result;
      } catch (err: unknown) {
        const dbAct = await db.query.bareActs.findFirst({
          where: eq(bareActs.slug, cleanSlug),
          with: {
            sections: true,
          },
        });

        if (dbAct) {
          const sections = dbAct.sections || [];
          return res.status(200).json(
            ResponseHandler(200, "Act preview loaded from local database", {
              id: dbAct.id,
              slug: dbAct.slug,
              title: dbAct.title,
              short_title: dbAct.title,
              actNumber: dbAct.actNumber || null,
              act_number: dbAct.actNumber || null,
              actYear: dbAct.actYear || null,
              act_year: dbAct.actYear || null,
              longTitle: dbAct.longTitle || dbAct.description || null,
              long_title: dbAct.longTitle || dbAct.description || null,
              ministry: dbAct.ministry || null,
              jurisdiction: dbAct.jurisdiction || "Central",
              totalSections: dbAct.totalSections || sections.length,
              sections: sections.map((sec) => ({
                number: sec.sectionNumber?.replace(/^(Section|Article)\s+/i, "") || sec.sectionNumber,
                sectionNumber: sec.sectionNumber,
                title: sec.title || `Section ${sec.sectionNumber}`,
                heading: sec.title || `Section ${sec.sectionNumber}`,
              })),
            })
          );
        }

        throw err;
      }

      const normalizedOverview = {
        ...result,
        id: result.act?.id || cleanSlug,
        slug: result.act?.id || cleanSlug,
        title: result.act?.short_title || result.act?.id || cleanSlug,
        short_title: result.act?.short_title || result.act?.id || cleanSlug,
        actNumber: result.act?.act_number || null,
        act_number: result.act?.act_number || null,
        actYear: result.act?.act_year || null,
        act_year: result.act?.act_year || null,
        longTitle: result.act?.long_title || null,
        long_title: result.act?.long_title || null,
        ministry: result.act?.ministry || null,
        jurisdiction: result.act?.jurisdiction || "Central",
        totalSections: result.act?.section_count || result.count || result.sections?.length || 0,
        sections: (result.sections || []).map((sec) => ({
          ...sec,
          number: sec.number,
          sectionNumber: sec.number,
          title: sec.heading || sec.title || `Section ${sec.number}`,
          heading: sec.heading || sec.title || `Section ${sec.number}`,
        })),
      };

      return res
        .status(200)
        .json(ResponseHandler(200, "IndiaCode Act overview fetched successfully", normalizedOverview));
    } catch (error) {
      return next(error);
    }
  },

  async importFromIndiaCode(req: Request, res: Response, next: NextFunction) {
    try {
      const { actSlug, slug, id, category, maxSections, batchSize } = req.body;
      const targetSlug = (actSlug || slug || id || "").toString().trim();
      if (!targetSlug) {
        return res.status(400).json(ResponseHandler(400, "actSlug is required"));
      }

      const adminUserId = req.adminUser?.userId || req.user?.userId;
      const result = await indiaCodeService.importActWithSections(targetSlug, {
        category,
        maxSections: maxSections ? Number(maxSections) : undefined,
        batchSize: batchSize ? Number(batchSize) : 5,
        uploadedByAdminId: adminUserId,
      });

      return res
        .status(201)
        .json(ResponseHandler(201, `Act '${result.title}' successfully imported from IndiaCode into database!`, result));
    } catch (error) {
      return next(error);
    }
  },

  async startBulkIngestAll(req: Request, res: Response, next: NextFunction) {
    try {
      const adminUserId = req.adminUser?.userId || req.user?.userId;
      const status = await indiaCodeService.startBulkIngestAll(adminUserId);
      return res
        .status(202)
        .json(ResponseHandler(202, "Bulk ingestion started", status));
    } catch (error) {
      return next(error);
    }
  },

  async getBulkIngestStatus(_req: Request, res: Response, next: NextFunction) {
    try {
      const status = indiaCodeService.getBulkIngestStatus();
      return res
        .status(200)
        .json(ResponseHandler(200, "Bulk ingestion status fetched", status));
    } catch (error) {
      return next(error);
    }
  },

  async cancelBulkIngest(_req: Request, res: Response, next: NextFunction) {
    try {
      const status = indiaCodeService.cancelBulkIngest();
      return res
        .status(200)
        .json(ResponseHandler(200, "Bulk ingestion cancellation requested", status));
    } catch (error) {
      return next(error);
    }
  },

  async listOpenLawJurisdictions(_req: Request, res: Response, next: NextFunction) {
    try {
      const data = await openIndiaLawService.listJurisdictions();
      return res
        .status(200)
        .json(ResponseHandler(200, "Open India Law jurisdictions fetched", data));
    } catch (error) {
      return next(error);
    }
  },

  async startOpenLawImport(req: Request, res: Response, next: NextFunction) {
    try {
      const { jurisdictions } = (req.body || {}) as { jurisdictions?: string[] };
      const adminUserId = req.adminUser?.userId || req.user?.userId;
      const status = await openIndiaLawService.startImport(jurisdictions, adminUserId);
      return res
        .status(202)
        .json(ResponseHandler(202, "Open India Law ingestion started", status));
    } catch (error) {
      return next(error);
    }
  },

  async getOpenLawImportStatus(_req: Request, res: Response, next: NextFunction) {
    try {
      const status = openIndiaLawService.getImportStatus();
      return res
        .status(200)
        .json(ResponseHandler(200, "Open India Law import status fetched", status));
    } catch (error) {
      return next(error);
    }
  },

  async cancelOpenLawImport(_req: Request, res: Response, next: NextFunction) {
    try {
      const status = openIndiaLawService.cancelImport();
      return res
        .status(200)
        .json(ResponseHandler(200, "Open India Law import cancellation requested", status));
    } catch (error) {
      return next(error);
    }
  },
};

export default adminBareActController;
