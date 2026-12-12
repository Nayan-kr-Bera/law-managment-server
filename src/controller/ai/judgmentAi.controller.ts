import { type Request, type Response, type NextFunction } from "express";
import aiProxyService, { type ChatMessage, type JudgmentMetadata } from "../../services/aiProxy.service.js";
import {
  deductJudgmentCredit,
  ensureJudgmentSessionsTable,
  resolveJudgmentKey,
  MAX_FOLLOWUP_PROMPT_CHARS,
  SESSION_TTL_MS,
} from "../../middleware/judgmentCreditGuard.js";
import db from "../../db/index.js";
import {
  courtJudgments,
  tenantSubscriptions,
  subscriptionPaymentHistory,
  judgmentAiSessions,
  type IJudgmentSessionMessage,
} from "../../db/schema/index.js";
import { and, desc, eq, gt, ilike, lte, or, sql } from "drizzle-orm";
import {
  OPEN_INDIA_LAW_COURTS,
} from "../../services/openIndiaLawJudgments.service.js";
import CustomErrorHandler from "../../utils/customErrorHandler.js";
import {
  COURT_MATCH_ALIASES,
  getCachedJudgmentAggregates,
  matchCourtCount,
} from "../../utils/judgmentStatsCache.js";
import razorpayService from "../../services/razorpay.service.js";
import ResponseHandler from "../../utils/responseHandler.js";
import { config } from "../../config/index.js";
import {
  JUDGMENT_CREDIT_PACKS,
  JUDGMENT_CREDIT_RATE_INR,
  CREDITS_PER_JUDGMENT_REPORT,
  JUDGMENT_CREDIT_GST_PERCENT,
} from "../../constants/judgmentCreditPacks.js";

const judgmentAiController = {
  async getQuota(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized("Authentication required"));
      }

      const subscription = await db.query.tenantSubscriptions.findFirst({
        where: eq(tenantSubscriptions.tenantId, tenantId),
        with: {
          plan: true,
        },
      });

      const isInternal = subscription?.plan?.code === "internal";
      const isTrial = subscription?.status === "trial" || subscription?.plan?.code === "free_trial";

      const rawMonthlyLimit = subscription?.plan?.monthlyAiDrafts ?? 0;
      const monthlyLimit = isInternal
        ? 999999
        : (isTrial && rawMonthlyLimit < CREDITS_PER_JUDGMENT_REPORT)
          ? Math.max(CREDITS_PER_JUDGMENT_REPORT, rawMonthlyLimit * CREDITS_PER_JUDGMENT_REPORT)
          : rawMonthlyLimit;

      let usedThisMonth = subscription?.aiDraftsUsedThisMonth ?? 0;
      let addonCredits = subscription?.aiDraftAddonCredits ?? 0;

      if (subscription?.aiDraftCycleResetDate) {
        const resetDate = new Date(subscription.aiDraftCycleResetDate);
        const now = new Date();
        if (now >= resetDate) {
          const nextReset = new Date(now);
          nextReset.setMonth(nextReset.getMonth() + 1);

          await db
            .update(tenantSubscriptions)
            .set({
              aiDraftsUsedThisMonth: 0,
              aiDraftAddonCredits: 0,
              aiDraftCycleResetDate: nextReset.toISOString().split("T")[0],
            })
            .where(eq(tenantSubscriptions.id, subscription.id));

          usedThisMonth = 0;
          addonCredits = 0;
        }
      }

      const remainingMonthly = Math.max(0, monthlyLimit - usedThisMonth);
      const totalAvailable = isInternal ? 999999 : remainingMonthly + addonCredits;

      return res.status(200).json({
        success: true,
        data: {
          totalAvailable,
          monthlyLimit,
          usedThisMonth,
          addonCredits,
          isInternal,
          planName: subscription?.plan?.name || "Free Trial",
          resetDate: subscription?.aiDraftCycleResetDate || subscription?.nextBillingDate || null,
          ratePerCredit: JUDGMENT_CREDIT_RATE_INR,
          creditsPerReport: CREDITS_PER_JUDGMENT_REPORT,
        },
      });
    } catch (err) {
      console.error("[judgmentAiController.getQuota] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to fetch judgment AI quota"));
    }
  },

  async getCourtFilters(_req: Request, res: Response, next: NextFunction) {
    try {
      const agg = await getCachedJudgmentAggregates();

      const highCourts = OPEN_INDIA_LAW_COURTS.filter((c) => c.courtLevel === "high_court")
        .map((c) => ({
          key: c.key,
          label: c.label,
          count: matchCourtCount(agg.courtCountMap, c.key, c.label),
        }))
        .filter((c) => c.count > 0)
        .sort((a, b) => b.count - a.count);

      return res.status(200).json({
        success: true,
        data: {
          total: agg.total,
          supremeCourtCount: agg.supremeCourtCount,
          highCourtsTotal: agg.highCourtsTotal,
          highCourts,
          years: agg.years,
        },
      });
    } catch (err) {
      console.error("[judgmentAiController.getCourtFilters] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to fetch court filters"));
    }
  },

  async getJudgments(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        q,
        courtLevel,
        court,
        year,
        page = "1",
        limit = "12",
      } = req.query as Record<string, string | undefined>;

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 12));
      const offset = (pageNum - 1) * limitNum;

      const conditions = [];
      const hasSearch = Boolean(q && q.trim());
      const hasCourtLevel = Boolean(courtLevel && courtLevel !== "all");
      const hasCourt = Boolean(court && court.trim() && court !== "all");
      let parsedYear: number | null = null;

      if (hasSearch) {
        const cleanQ = q!.trim();
        const pattern = `%${cleanQ}%`;
        // Use GIN pg_trgm indexed columns (and partial IS NOT NULL predicates so Postgres uses BitmapOr index scan!)
        if (/\d/.test(cleanQ)) {
          conditions.push(
            or(
              ilike(courtJudgments.title, pattern),
              sql`(${courtJudgments.neutralCitation} IS NOT NULL AND ${courtJudgments.neutralCitation} ILIKE ${pattern})`,
              sql`(${courtJudgments.citation} IS NOT NULL AND ${courtJudgments.citation} ILIKE ${pattern})`
            )
          );
        } else {
          conditions.push(ilike(courtJudgments.title, pattern));
        }
      }

      if (hasCourtLevel) {
        conditions.push(eq(courtJudgments.courtLevel, courtLevel!));
      }

      if (hasCourt) {
        const cleanCourtKey = court!.trim().toLowerCase();
        const tokens = COURT_MATCH_ALIASES[cleanCourtKey] || [cleanCourtKey.replace(/-/g, " ")];
        conditions.push(
          or(...tokens.map((tok) => ilike(courtJudgments.court, `%${tok}%`)))
        );
      }

      if (year && year.trim() && year !== "all") {
        const y = parseInt(year.trim(), 10);
        if (!Number.isNaN(y)) {
          parsedYear = y;
          conditions.push(eq(courtJudgments.year, y));
        }
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      // Fast-path count from cached aggregates when no keyword/year filter is active
      const canUseCachedCount = !hasSearch && parsedYear === null;

      const [list, total] = await Promise.all([
        db
          .select()
          .from(courtJudgments)
          .where(whereClause)
          .orderBy(sql`${courtJudgments.year} DESC NULLS LAST`, desc(courtJudgments.createdAt))
          .limit(limitNum)
          .offset(offset),
        canUseCachedCount
          ? getCachedJudgmentAggregates().then((agg) => {
              if (hasCourt) {
                return matchCourtCount(agg.courtCountMap, court!);
              }
              if (hasCourtLevel) {
                if (courtLevel === "supreme_court") return agg.supremeCourtCount;
                if (courtLevel === "high_court") return agg.highCourtsTotal;
                if (courtLevel === "tribunal") return agg.tribunalTotal;
              }
              return agg.total;
            })
          : db
              .select({ count: sql<number>`cast(count(*) as integer)` })
              .from(courtJudgments)
              .where(whereClause)
              .then((r) => r[0]?.count || 0),
      ]);

      const totalPages = Math.ceil(total / limitNum);

      return res.status(200).json({
        success: true,
        data: list,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages,
        },
      });
    } catch (err) {
      console.error("[judgmentAiController.getJudgments] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to fetch court judgments"));
    }
  },

  async getActiveSessions(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized("Authentication required"));
      }

      await ensureJudgmentSessionsTable();

      db.delete(judgmentAiSessions)
        .where(lte(judgmentAiSessions.expiresAt, new Date()))
        .catch(() => {});

      const sessions = await db
        .select()
        .from(judgmentAiSessions)
        .where(
          and(
            eq(judgmentAiSessions.tenantId, tenantId),
            gt(judgmentAiSessions.expiresAt, new Date()),
          ),
        )
        .orderBy(desc(judgmentAiSessions.updatedAt))
        .limit(50);

      const formatted = sessions.map((s) => ({
        id: s.id,
        caseId: s.judgmentKey,
        judgmentKey: s.judgmentKey,
        title: s.title,
        citation: s.citation,
        court: s.court,
        chatHistory: s.messages || [],
        questionsUsed: s.questionsUsed,
        savedAt: new Date(s.savedAt).getTime(),
        expiresAt: new Date(s.expiresAt).getTime(),
      }));

      return res.status(200).json({
        success: true,
        data: formatted,
      });
    } catch (err) {
      console.error("[judgmentAiController.getActiveSessions] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to fetch active AI sessions"));
    }
  },

  async deleteSession(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized("Authentication required"));
      }

      const rawKey = req.params.judgmentKey || "";
      const judgmentKey = decodeURIComponent(rawKey)
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "-")
        .slice(0, 250);

      await ensureJudgmentSessionsTable();

      await db
        .delete(judgmentAiSessions)
        .where(
          and(
            eq(judgmentAiSessions.tenantId, tenantId),
            eq(judgmentAiSessions.judgmentKey, judgmentKey),
          ),
        );

      return res.status(200).json({
        success: true,
        message: "Judgment AI session cleared",
      });
    } catch (err) {
      console.error("[judgmentAiController.deleteSession] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to clear judgment AI session"));
    }
  },

  async streamChat(req: Request, res: Response, next: NextFunction) {
    try {
      const { metadata, judgmentText, history, forceRefresh } = req.body as {
        judgmentId?: string;
        caseId?: string;
        metadata?: JudgmentMetadata & { id?: string; neutralCitation?: string };
        judgmentText?: string;
        history: ChatMessage[];
        forceRefresh?: boolean;
      };

      if (!history || !Array.isArray(history) || history.length === 0) {
        return next(CustomErrorHandler.badRequest("Chat history or query prompt is required."));
      }

      const quota = req.judgmentCreditQuota;
      if (!quota) {
        return next(CustomErrorHandler.forbidden("AI Credit quota check missing."));
      }

      const tenantId = req.user?.tenantId;
      const userId = req.user?.userId;
      const judgmentKey = resolveJudgmentKey(req.body || {});
      const activeSession = !forceRefresh ? req.activeJudgmentSession : null;
      const isFollowUp = history.length > 1;
      const lastUserMsg = history[history.length - 1];

      if (isFollowUp && lastUserMsg?.content && lastUserMsg.content.length > MAX_FOLLOWUP_PROMPT_CHARS) {
        return next(
          CustomErrorHandler.badRequest(
            `Follow-up question is too long (max ${MAX_FOLLOWUP_PROMPT_CHARS} characters).`,
          ),
        );
      }

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      if (
        activeSession &&
        !isFollowUp &&
        Array.isArray(activeSession.messages) &&
        activeSession.messages.length >= 2
      ) {
        const cachedAssistant = activeSession.messages.find((m) => m.role === "assistant");
        if (cachedAssistant?.content) {
          res.write(`data: ${JSON.stringify({ token: cachedAssistant.content, cached: true })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
      }

      const handleCompletion = async (fullText: string) => {
        try {
          const nowTs = Date.now();
          const userEntry: IJudgmentSessionMessage = {
            role: "user",
            content: lastUserMsg?.content || "Generate Executive Briefing",
            timestamp: nowTs - 1000,
          };
          const assistantEntry: IJudgmentSessionMessage = {
            role: "assistant",
            content: fullText,
            timestamp: nowTs,
          };

          if (activeSession && tenantId && judgmentKey) {
            const updatedMessages: IJudgmentSessionMessage[] = [
              ...(Array.isArray(activeSession.messages) ? activeSession.messages : []),
              userEntry,
              assistantEntry,
            ];

            await db
              .update(judgmentAiSessions)
              .set({
                messages: updatedMessages,
                questionsUsed: sql`${judgmentAiSessions.questionsUsed} + 1`,
                updatedAt: new Date(),
              })
              .where(eq(judgmentAiSessions.id, activeSession.id));
          } else {
            await deductJudgmentCredit(
              quota.subscriptionId,
              quota.currentUsed,
              quota.monthlyLimit,
              quota.isInternal,
              CREDITS_PER_JUDGMENT_REPORT,
            );

            if (tenantId && judgmentKey && fullText.trim().length > 0) {
              await db
                .delete(judgmentAiSessions)
                .where(
                  and(
                    eq(judgmentAiSessions.tenantId, tenantId),
                    eq(judgmentAiSessions.judgmentKey, judgmentKey),
                  ),
                );

              const now = new Date();
              const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

              await db.insert(judgmentAiSessions).values({
                tenantId,
                judgmentKey,
                title: (metadata?.title || "Court Judgment").slice(0, 500),
                citation: metadata?.citation ? metadata.citation.slice(0, 255) : null,
                court: metadata?.court ? metadata.court.slice(0, 255) : null,
                messages: [userEntry, assistantEntry],
                questionsUsed: 0,
                createdBy: userId || null,
                savedAt: now,
                expiresAt,
                updatedAt: now,
              });
            }
          }
        } catch (creditErr) {
          console.error("[judgmentAiController] Error persisting session / deducting credit:", creditErr);
        }
      };

      await aiProxyService.streamJudgmentChat({
        metadata,
        judgmentText,
        history,
        res,
        onComplete: handleCompletion,
      });
    } catch (err) {
      console.error("[judgmentAiController.streamChat] Error:", err);
      if (!res.headersSent) {
        return next(CustomErrorHandler.serverError("Failed to start judgment AI stream"));
      }
      res.end();
    }
  },

  async getCreditPacks(req: Request, res: Response, next: NextFunction) {
    try {
      return res.status(200).json(
        ResponseHandler(200, "Credit packs retrieved successfully", {
          ratePerCredit: JUDGMENT_CREDIT_RATE_INR,
          creditsPerReport: CREDITS_PER_JUDGMENT_REPORT,
          gstPercent: JUDGMENT_CREDIT_GST_PERCENT,
          packs: Object.values(JUDGMENT_CREDIT_PACKS),
        })
      );
    } catch (err) {
      console.error("[judgmentAiController.getCreditPacks] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to fetch credit packs"));
    }
  },

  async createCreditOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const userEmail = req.user?.email;

      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized("Tenant ID missing"));
      }

      const { packId, customCredits } = req.body as { packId?: string; customCredits?: number };

      let creditsToBuy = 0;
      let packName = "Custom AI Credit Recharge";
      let basePrice = 0;
      let gstAmount = 0;
      let totalPrice = 0;

      if (packId && JUDGMENT_CREDIT_PACKS[packId]) {
        const pack = JUDGMENT_CREDIT_PACKS[packId];
        creditsToBuy = pack.credits;
        packName = pack.name;
        basePrice = pack.basePrice;
        gstAmount = pack.gstAmount;
        totalPrice = pack.totalPrice;
      } else if (customCredits && typeof customCredits === "number" && customCredits >= CREDITS_PER_JUDGMENT_REPORT) {
        creditsToBuy = Math.floor(customCredits);
        packName = `Custom Pack (${creditsToBuy} Credits / ~${Math.floor(creditsToBuy / CREDITS_PER_JUDGMENT_REPORT)} Reports)`;
        basePrice = Math.round(creditsToBuy * JUDGMENT_CREDIT_RATE_INR * 100) / 100;
        gstAmount = Math.round(basePrice * (JUDGMENT_CREDIT_GST_PERCENT / 100) * 100) / 100;
        totalPrice = Math.round((basePrice + gstAmount) * 100) / 100;
      } else {
        return next(
          CustomErrorHandler.badRequest(
            `Please select a valid pack or enter at least ${CREDITS_PER_JUDGMENT_REPORT} credits.`
          )
        );
      }

      const amountInPaise = Math.round(totalPrice * 100);

      const order = await razorpayService.createOrder({
        amount: amountInPaise,
        currency: "INR",
        receipt: `jai_${Date.now().toString().slice(-8)}`,
        notes: {
          tenantId,
          credits: creditsToBuy.toString(),
          packName,
          rate: JUDGMENT_CREDIT_RATE_INR.toString(),
          basePrice: basePrice.toFixed(2),
          gstRate: `${JUDGMENT_CREDIT_GST_PERCENT}%`,
          gstAmount: gstAmount.toFixed(2),
          totalPrice: totalPrice.toFixed(2),
          userEmail: userEmail || "",
          type: "judgment_ai_credits",
        },
      });

      return res.status(200).send(
        ResponseHandler(200, "Payment order created successfully", {
          orderId: order.id,
          basePrice,
          gstPercent: JUDGMENT_CREDIT_GST_PERCENT,
          gstAmount,
          amount: totalPrice,
          currency: "INR",
          keyId: config.RAZORPAY_KEY_ID,
          credits: creditsToBuy,
          reportsCount: Math.floor(creditsToBuy / CREDITS_PER_JUDGMENT_REPORT),
          packName,
        })
      );
    } catch (err: unknown) {
      console.error("[judgmentAiController.createCreditOrder] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to initiate credit payment"));
    }
  },

  async verifyCreditPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized("Tenant ID missing"));
      }

      const {
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        credits,
        amount,
      } = req.body as {
        razorpay_order_id: string;
        razorpay_payment_id: string;
        razorpay_signature: string;
        credits: number;
        amount: number;
      };

      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !credits) {
        return next(CustomErrorHandler.badRequest("Missing required payment verification fields"));
      }

      const isValid = razorpayService.verifyPayment({
        razorpayOrderId: razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        razorpaySignature: razorpay_signature,
      });

      if (!isValid) {
        return next(CustomErrorHandler.badRequest("Invalid payment signature verification"));
      }

      const alreadyProcessed = await db.query.subscriptionPaymentHistory.findFirst({
        where: eq(subscriptionPaymentHistory.receiptUrl, razorpay_payment_id),
      });
      if (alreadyProcessed) {
        return next(CustomErrorHandler.badRequest("This payment has already been processed"));
      }

      const rzpPayment = await razorpayService.getPayment(razorpay_payment_id);
      if (rzpPayment.order_id && rzpPayment.order_id !== razorpay_order_id) {
        return next(CustomErrorHandler.badRequest("Payment does not belong to this order"));
      }
      if (rzpPayment.status !== "captured" && rzpPayment.status !== "authorized") {
        return next(CustomErrorHandler.badRequest(`Payment is not completed. Current status: ${rzpPayment.status}`));
      }

      const rzpOrder = await razorpayService.getOrder(razorpay_order_id);
      const orderNotes = (rzpOrder?.notes || {}) as Record<string, string>;
      if (orderNotes.tenantId && String(orderNotes.tenantId) !== String(tenantId)) {
        return next(CustomErrorHandler.forbidden("Order tenant mismatch"));
      }

      const verifiedCredits = parseInt(orderNotes.credits || "0", 10);
      const verifiedAmount =
        typeof rzpOrder?.amount === "number" && rzpOrder.amount > 0
          ? Math.round(rzpOrder.amount) / 100
          : 0;

      if (!verifiedCredits || verifiedCredits < CREDITS_PER_JUDGMENT_REPORT) {
        return next(CustomErrorHandler.badRequest("Invalid credit quantity in order"));
      }

      await db
        .update(tenantSubscriptions)
        .set({
          aiDraftAddonCredits: sql`${tenantSubscriptions.aiDraftAddonCredits} + ${verifiedCredits}`,
        })
        .where(eq(tenantSubscriptions.tenantId, tenantId));

      const subtotal = Math.round(verifiedCredits * JUDGMENT_CREDIT_RATE_INR * 100) / 100;
      const gstAmount = Math.round(subtotal * (JUDGMENT_CREDIT_GST_PERCENT / 100) * 100) / 100;
      const finalAmount = verifiedAmount || Math.round((subtotal + gstAmount) * 100) / 100;
      const invoiceNumber = `INV-JAI-${Date.now().toString().slice(-8)}`;

      await db.insert(subscriptionPaymentHistory).values({
        tenantId,
        invoiceNumber,
        planId: null,
        planName: `AI Credits: ${verifiedCredits} Credits (${Math.floor(verifiedCredits / CREDITS_PER_JUDGMENT_REPORT)} Briefings) [+18% GST]`,
        amount: finalAmount.toString(),
        currency: "INR",
        status: "paid",
        paymentMethod: "razorpay",
        receiptUrl: razorpay_payment_id,
        transactionDate: new Date(),
      });

      return res.status(200).send(
        ResponseHandler(200, `Successfully purchased ${verifiedCredits} AI credits!`, {
          creditsAdded: verifiedCredits,
          invoiceNumber,
        })
      );
    } catch (err: unknown) {
      console.error("[judgmentAiController.verifyCreditPayment] Error:", err);
      return next(CustomErrorHandler.serverError("Payment verification failed"));
    }
  },

  async lookupCitation(req: Request, res: Response, next: NextFunction) {
    try {
      const { q } = req.query as { q?: string };
      if (!q || !q.trim()) {
        return res.status(200).json(
          ResponseHandler(200, "Query required", { results: [] })
        );
      }

      const cleanQuery = q.trim();
      // Normalize bracketed neutral citations e.g. "[2014] INSC 463" -> "2014 INSC 463"
      const normalizedSpaces = cleanQuery
        .replace(/^\[(\d{4})\]/, "$1")
        .replace(/[_]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const underscoreVariant = normalizedSpaces.replace(/\s+/g, "_");

      const pattern = `%${cleanQuery}%`;
      const normalizedPattern = `%${normalizedSpaces}%`;
      const exactCnrUpper = underscoreVariant.toUpperCase();

      const results = await db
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
          fullText: courtJudgments.fullText,
          cnr: courtJudgments.cnr,
          url: courtJudgments.url,
          isFeatured: courtJudgments.isFeatured,
        })
        .from(courtJudgments)
        .where(
          or(
            sql`(${courtJudgments.neutralCitation} IS NOT NULL AND ${courtJudgments.neutralCitation} ILIKE ${normalizedPattern})`,
            eq(courtJudgments.cnr, exactCnrUpper),
            sql`(${courtJudgments.citation} IS NOT NULL AND ${courtJudgments.citation} ILIKE ${pattern})`,
            ilike(courtJudgments.title, pattern)
          )
        )
        .orderBy(
          sql`CASE WHEN ${courtJudgments.neutralCitation} IS NOT NULL THEN 0 ELSE 1 END`,
          sql`${courtJudgments.year} DESC NULLS LAST`
        )
        .limit(8);

      return res.status(200).json(
        ResponseHandler(200, "Citation lookup successful", {
          results,
          query: cleanQuery,
        })
      );
    } catch (err) {
      console.error("[judgmentAiController.lookupCitation] Error:", err);
      return next(CustomErrorHandler.serverError("Citation lookup failed"));
    }
  },
};

export default judgmentAiController;
