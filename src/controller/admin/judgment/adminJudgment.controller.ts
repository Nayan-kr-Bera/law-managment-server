import { type NextFunction, type Request, type Response } from "express";
import db from "../../../db/index.js";
import { courtJudgments } from "../../../db/schema/index.js";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import ResponseHandler from "../../../utils/responseHandler.js";
import CustomErrorHandler from "../../../utils/customErrorHandler.js";
import {
  getCachedJudgmentAggregates,
  invalidateJudgmentStatsCache,
} from "../../../utils/judgmentStatsCache.js";
import openIndiaLawJudgmentsService from "../../../services/openIndiaLawJudgments.service.js";

export const adminJudgmentController = {
  async getJudgments(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        q,
        courtLevel,
        year,
        isFeatured,
        page = "1",
        limit = "20",
      } = req.query as Record<string, string | undefined>;

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
      const offset = (pageNum - 1) * limitNum;

      const conditions = [];
      const hasSearch = Boolean(q && q.trim());
      const hasCourtLevel = Boolean(courtLevel && courtLevel !== "all");
      const hasYear = Boolean(year && year.trim());
      const hasFeatured = isFeatured !== undefined;

      if (hasSearch) {
        const cleanQ = q!.trim();
        const queryPattern = `%${cleanQ}%`;
        // Use GIN pg_trgm indexed columns (with IS NOT NULL predicate to match partial trigram indexes!)
        if (/\d/.test(cleanQ)) {
          conditions.push(
            or(
              ilike(courtJudgments.title, queryPattern),
              sql`(${courtJudgments.neutralCitation} IS NOT NULL AND ${courtJudgments.neutralCitation} ILIKE ${queryPattern})`,
              sql`(${courtJudgments.citation} IS NOT NULL AND ${courtJudgments.citation} ILIKE ${queryPattern})`
            )
          );
        } else {
          conditions.push(ilike(courtJudgments.title, queryPattern));
        }
      }

      if (hasCourtLevel) {
        conditions.push(eq(courtJudgments.courtLevel, courtLevel!));
      }

      if (hasYear) {
        conditions.push(eq(courtJudgments.year, parseInt(year!, 10)));
      }

      if (hasFeatured) {
        conditions.push(eq(courtJudgments.isFeatured, isFeatured === "true"));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
      const canUseCachedCount = !hasSearch && !hasYear && !hasFeatured;

      // Omit heavy TOASTed fullText column on the Admin paginated list (95% smaller payload & zero TOAST reads)
      const [judgmentsList, total] = await Promise.all([
        db
          .select({
            id: courtJudgments.id,
            title: courtJudgments.title,
            citation: courtJudgments.citation,
            neutralCitation: courtJudgments.neutralCitation,
            equivalentCitations: courtJudgments.equivalentCitations,
            court: courtJudgments.court,
            courtLevel: courtJudgments.courtLevel,
            date: courtJudgments.date,
            decisionDate: courtJudgments.decisionDate,
            year: courtJudgments.year,
            bench: courtJudgments.bench,
            benchStrength: courtJudgments.benchStrength,
            petitioner: courtJudgments.petitioner,
            respondent: courtJudgments.respondent,
            actSection: courtJudgments.actSection,
            ratioDecidendi: courtJudgments.ratioDecidendi,
            summary: courtJudgments.summary,
            cnr: courtJudgments.cnr,
            url: courtJudgments.url,
            isFeatured: courtJudgments.isFeatured,
            createdAt: courtJudgments.createdAt,
            updatedAt: courtJudgments.updatedAt,
          })
          .from(courtJudgments)
          .where(whereClause)
          .orderBy(sql`${courtJudgments.year} DESC NULLS LAST`, desc(courtJudgments.createdAt))
          .limit(limitNum)
          .offset(offset),
        canUseCachedCount
          ? getCachedJudgmentAggregates().then((agg) => {
              if (hasCourtLevel) {
                if (courtLevel === "supreme_court") return agg.supremeCourtCount;
                if (courtLevel === "high_court") return agg.highCourtsTotal;
                if (courtLevel === "tribunal") return agg.tribunalTotal;
              }
              return agg.total;
            })
          : db
              .select({ count: sql<number>`count(*)::int` })
              .from(courtJudgments)
              .where(whereClause)
              .then((r) => r[0]?.count || 0),
      ]);

      return res.status(200).json(
        ResponseHandler(200, "Judgments retrieved successfully", {
          data: judgmentsList,
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum),
          },
        })
      );
    } catch (err) {
      console.error("[adminJudgmentController.getJudgments] Error:", err);
      return next(err);
    }
  },

  async createJudgment(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        title,
        citation,
        court,
        courtLevel = "supreme_court",
        date,
        year,
        bench,
        petitioner,
        respondent,
        actSection,
        ratioDecidendi,
        summary,
        fullText,
        cnr,
        url,
        isFeatured = false,
      } = req.body;

      if (!title || !court) {
        return next(CustomErrorHandler.badRequest("Title and Court are required."));
      }

      const adminUserId = req.adminUser?.userId || req.user?.userId;

      const [newJudgment] = await db
        .insert(courtJudgments)
        .values({
          title,
          citation: citation || null,
          court,
          courtLevel,
          date: date || null,
          year: year ? parseInt(year, 10) : null,
          bench: bench || null,
          petitioner: petitioner || null,
          respondent: respondent || null,
          actSection: actSection || null,
          ratioDecidendi: ratioDecidendi || null,
          summary: summary || null,
          fullText: fullText || null,
          cnr: cnr || null,
          url: url || null,
          isFeatured: Boolean(isFeatured),
          uploadedByAdminId: adminUserId || null,
        })
        .returning();

      invalidateJudgmentStatsCache();

      return res
        .status(201)
        .json(ResponseHandler(201, "Judgment added to central legal library", newJudgment));
    } catch (err) {
      console.error("[adminJudgmentController.createJudgment] Error:", err);
      return next(err);
    }
  },

  async updateJudgment(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      if (!id) {
        return next(CustomErrorHandler.badRequest("Judgment ID is required"));
      }

      const existing = await db.query.courtJudgments.findFirst({
        where: eq(courtJudgments.id, id),
      });

      if (!existing) {
        return next(CustomErrorHandler.notFound("Judgment not found"));
      }

      const {
        title,
        citation,
        court,
        courtLevel,
        date,
        year,
        bench,
        petitioner,
        respondent,
        actSection,
        ratioDecidendi,
        summary,
        fullText,
        cnr,
        url,
        isFeatured,
      } = req.body;

      const [updated] = await db
        .update(courtJudgments)
        .set({
          ...(title !== undefined && { title }),
          ...(citation !== undefined && { citation }),
          ...(court !== undefined && { court }),
          ...(courtLevel !== undefined && { courtLevel }),
          ...(date !== undefined && { date }),
          ...(year !== undefined && { year: year ? parseInt(year, 10) : null }),
          ...(bench !== undefined && { bench }),
          ...(petitioner !== undefined && { petitioner }),
          ...(respondent !== undefined && { respondent }),
          ...(actSection !== undefined && { actSection }),
          ...(ratioDecidendi !== undefined && { ratioDecidendi }),
          ...(summary !== undefined && { summary }),
          ...(fullText !== undefined && { fullText }),
          ...(cnr !== undefined && { cnr }),
          ...(url !== undefined && { url }),
          ...(isFeatured !== undefined && { isFeatured: Boolean(isFeatured) }),
        })
        .where(eq(courtJudgments.id, id))
        .returning();

      invalidateJudgmentStatsCache();

      return res
        .status(200)
        .json(ResponseHandler(200, "Judgment updated successfully", updated));
    } catch (err) {
      console.error("[adminJudgmentController.updateJudgment] Error:", err);
      return next(err);
    }
  },

  async deleteJudgment(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      if (!id) {
        return next(CustomErrorHandler.badRequest("Judgment ID is required"));
      }

      const [deleted] = await db
        .delete(courtJudgments)
        .where(eq(courtJudgments.id, id))
        .returning();

      if (!deleted) {
        return next(CustomErrorHandler.notFound("Judgment not found"));
      }

      invalidateJudgmentStatsCache();

      return res
        .status(200)
        .json(ResponseHandler(200, "Judgment deleted from central library", { id }));
    } catch (err) {
      console.error("[adminJudgmentController.deleteJudgment] Error:", err);
      return next(err);
    }
  },

  async seedLandmarkJudgments(req: Request, res: Response, next: NextFunction) {
    try {
      const defaultActs = [
        "the-constitution-of-india",
        "the-indian-penal-code",
        "the-code-of-criminal-procedure-1973",
        "the-code-of-civil-procedure-1908",
        "the-indian-evidence-act-1872",
        "the-negotiable-instruments-act-1881",
        "the-arbitration-and-conciliation-act-1996",
      ];

      const actsToFetch: string[] = Array.isArray(req.body?.acts) && req.body.acts.length > 0
        ? req.body.acts
        : defaultActs;

      let totalFetched = 0;
      let insertedCount = 0;
      const actResults: { act: string; fetched: number; inserted: number }[] = [];

      for (const actSlug of actsToFetch) {
        try {
          const targetUrl = `https://indiacode.ecourtsindia.com/api/v1/judgments?act=${encodeURIComponent(actSlug)}`;
          const resp = await fetch(targetUrl, { redirect: "follow" });
          if (!resp.ok) {
            console.warn(`[seedLandmarkJudgments] Failed to fetch for act ${actSlug}: status ${resp.status}`);
            continue;
          }

          const json = (await resp.json()) as { judgments?: Record<string, unknown>[] };
          const rawJudgments = Array.isArray(json.judgments) ? json.judgments : [];
          totalFetched += rawJudgments.length;

          let actInserted = 0;
          for (const raw of rawJudgments) {
            const parsed = parseEcourtsJudgmentItem(raw, actSlug);
            if (!parsed) continue;

            const existing = await db.query.courtJudgments.findFirst({
              where: parsed.cnr
                ? or(eq(courtJudgments.title, parsed.title), eq(courtJudgments.cnr, parsed.cnr))
                : eq(courtJudgments.title, parsed.title),
            });

            if (!existing) {
              await db.insert(courtJudgments).values({
                ...parsed,
                uploadedByAdminId: (req as Request & { user?: { id?: string } }).user?.id || null,
              });
              insertedCount++;
              actInserted++;
            }
          }

          actResults.push({ act: actSlug, fetched: rawJudgments.length, inserted: actInserted });
        } catch (actErr) {
          console.error(`[seedLandmarkJudgments] Error fetching ${actSlug}:`, actErr);
        }
      }

      return res.status(200).json(
        ResponseHandler(
          200,
          `Successfully seeded ${insertedCount} live judgments from eCourts API across ${actResults.length} acts (${totalFetched} total retrieved).`,
          {
            insertedCount,
            totalFetched,
            actResults,
          }
        )
      );
    } catch (err) {
      console.error("[adminJudgmentController.seedLandmarkJudgments] Error:", err);
      return next(err);
    }
  },

  async importFromEcourts(req: Request, res: Response, next: NextFunction) {
    try {
      const { actSlug, sectionNumber } = req.body as { actSlug: string; sectionNumber?: string };

      if (!actSlug) {
        return next(CustomErrorHandler.badRequest("actSlug is required (e.g. 'the-indian-penal-code' or 'the-code-of-criminal-procedure-1973')"));
      }

      const cleanSection = (sectionNumber || "").replace(/[^0-9A-Za-z]/g, "").trim();
      const targetUrl = `https://indiacode.ecourtsindia.com/api/v1/judgments?act=${encodeURIComponent(actSlug)}${cleanSection ? `&section=${encodeURIComponent(cleanSection)}` : ""}`;

      const resp = await fetch(targetUrl, { redirect: "follow" });
      if (!resp.ok) {
        throw new Error(`eCourts judgment API returned status ${resp.status}`);
      }

      const json = (await resp.json()) as { judgments?: Record<string, unknown>[] };
      const rawJudgments = Array.isArray(json.judgments) ? json.judgments : [];

      let imported = 0;
      for (const j of rawJudgments) {
        const parsed = parseEcourtsJudgmentItem(j, actSlug, cleanSection);
        if (!parsed) continue;

        const existing = await db.query.courtJudgments.findFirst({
          where: parsed.cnr
            ? or(eq(courtJudgments.title, parsed.title), eq(courtJudgments.cnr, parsed.cnr))
            : eq(courtJudgments.title, parsed.title),
        });

        if (!existing) {
          await db.insert(courtJudgments).values({
            ...parsed,
            uploadedByAdminId: (req as Request & { user?: { id?: string } }).user?.id || null,
          });
          imported++;
        }
      }

      return res.status(200).json(
        ResponseHandler(200, `Successfully ingested ${imported} judgments from eCourts (${rawJudgments.length} retrieved from API)`, {
          importedCount: imported,
          totalApiCount: rawJudgments.length,
          apiUrl: targetUrl,
        })
      );
    } catch (err: unknown) {
      console.error("[adminJudgmentController.importFromEcourts] Error:", err);
      const msg = err instanceof Error ? err.message : "Failed to import from eCourts";
      return next(CustomErrorHandler.serverError(msg));
    }
  },

  async listOpenLawCourts(_req: Request, res: Response, next: NextFunction) {
    try {
      const data = await openIndiaLawJudgmentsService.listCourts();
      return res
        .status(200)
        .json(ResponseHandler(200, "Open India Law courts fetched", data));
    } catch (error) {
      return next(error);
    }
  },

  async startOpenLawJudgmentImport(req: Request, res: Response, next: NextFunction) {
    try {
      const { courts, limitPerCourt, mode } = (req.body || {}) as {
        courts?: string[];
        limitPerCourt?: number;
        mode?: "latest" | "from_start";
      };
      const adminUserId = req.adminUser?.userId || req.user?.userId;
      const status = await openIndiaLawJudgmentsService.startImport(
        courts,
        limitPerCourt ?? 100,
        adminUserId,
        mode ?? "latest"
      );
      return res
        .status(202)
        .json(ResponseHandler(202, "Open India Law judgment import started", status));
    } catch (error) {
      return next(error);
    }
  },

  async getOpenLawJudgmentImportStatus(_req: Request, res: Response, next: NextFunction) {
    try {
      const status = openIndiaLawJudgmentsService.getImportStatus();
      return res
        .status(200)
        .json(ResponseHandler(200, "Open India Law judgment import status fetched", status));
    } catch (error) {
      return next(error);
    }
  },

  async cancelOpenLawJudgmentImport(_req: Request, res: Response, next: NextFunction) {
    try {
      const status = openIndiaLawJudgmentsService.cancelImport();
      return res
        .status(200)
        .json(ResponseHandler(200, "Open India Law judgment import cancellation requested", status));
    } catch (error) {
      return next(error);
    }
  },
};

function parseEcourtsJudgmentItem(
  j: Record<string, unknown>,
  actSlug: string,
  sectionNumber?: string
) {
  const title = (String(j.title || "")).trim();
  if (!title) return null;

  let petitioner: string | null = null;
  let respondent: string | null = null;
  const vParts = title.split(/\s+(?:v\.|vs\.|v\/s|versus)\s+/i);
  if (vParts.length >= 2) {
    petitioner = vParts[0].trim();
    respondent = vParts.slice(1).join(" v. ").trim();
  } else {
    petitioner = title;
  }

  const courtVal = j.court_name || (j.court === "SC" ? "Supreme Court of India" : j.court) || "Supreme Court of India";
  const rawCourt = String(courtVal).trim();
  const lowerCourt = rawCourt.toLowerCase();
  let courtLevel: "supreme_court" | "high_court" | "tribunal" = "supreme_court";
  if (lowerCourt.includes("high")) {
    courtLevel = "high_court";
  } else if (lowerCourt.includes("tribunal") || lowerCourt.includes("ngt") || lowerCourt.includes("cat")) {
    courtLevel = "tribunal";
  }

  const dateStr = j.date ? String(j.date).trim() : null;
  let year: number | null = null;
  if (dateStr && /^\d{4}/.test(dateStr)) {
    year = parseInt(dateStr.slice(0, 4), 10);
  } else if (j.citation) {
    const matchYear = String(j.citation).match(/\b(19\d\d|20\d\d)\b/);
    if (matchYear) year = parseInt(matchYear[1], 10);
  }

  let bench: string | null = null;
  if (j.citation) {
    const benchMatch = String(j.citation).match(/\(([^)]+JJ?\.?)\)/i);
    if (benchMatch) {
      bench = benchMatch[1].trim();
    }
  }

  const formattedAct = actSlug
    .replace(/^the-/, "")
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

  const actSection = j.applied_to_this_section
    ? `${formattedAct}, Section ${j.applied_to_this_section}`
    : sectionNumber
    ? `${formattedAct}, Section ${sectionNumber}`
    : formattedAct;

  const isFeatured = Boolean(
    j.court_marking === "reportable" ||
    (j.precedential_value && String(j.precedential_value).toLowerCase().includes("binding"))
  );

  const urlStr: string | null = j.url
    ? String(j.url).trim()
    : j.cnr
    ? `https://ecourtsindia.com/cnr/${j.cnr}`
    : null;

  let neutralCitation: string | null = null;
  let equivalentCitations: string | null = null;

  if (j.neutral_citation) {
    neutralCitation = String(j.neutral_citation).trim();
  } else if (j.neutralCitation) {
    neutralCitation = String(j.neutralCitation).trim();
  }

  const rawCit = j.citation ? String(j.citation).trim() : "";
  const ncMatch = rawCit.match(/\b(\d{4}\s+(?:INSC|[A-Z]{2,5}HC|[A-Z]{3,4})\s+\d+)\b/i);
  if (ncMatch && !neutralCitation) {
    neutralCitation = ncMatch[1].toUpperCase();
  }

  if (j.equivalent_citations) {
    equivalentCitations = String(j.equivalent_citations).trim();
  } else if (rawCit && neutralCitation && rawCit !== neutralCitation) {
    equivalentCitations = rawCit;
  }

  let benchStrength: number | null = null;
  if (bench) {
    const judges = bench.split(/,|&|and/i).filter((s) => s.trim().length > 0);
    benchStrength = judges.length > 0 ? judges.length : null;
  }

  let decisionDate: string | null = null;
  if (dateStr) {
    const d = new Date(dateStr);
    if (!isNaN(d.getTime())) {
      decisionDate = d.toISOString().split("T")[0];
    }
  }

  return {
    title,
    citation: rawCit || neutralCitation || null,
    neutralCitation: neutralCitation || null,
    equivalentCitations: equivalentCitations || null,
    court: rawCourt,
    courtLevel,
    date: dateStr,
    decisionDate,
    year,
    bench,
    benchStrength,
    petitioner,
    respondent,
    actSection,
    ratioDecidendi: j.ratio_decidendi ? String(j.ratio_decidendi).trim() : null,
    summary: j.ratio_decidendi ? String(j.ratio_decidendi).trim() : (j.order ? String(j.order).trim() : null),
    fullText: j.order ? String(j.order).trim() : (j.ratio_decidendi ? String(j.ratio_decidendi).trim() : null),
    cnr: j.cnr ? String(j.cnr).trim() : null,
    url: urlStr,
    isFeatured,
  };
}

export default adminJudgmentController;
