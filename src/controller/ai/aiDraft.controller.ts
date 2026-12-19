import { Request, Response, NextFunction } from "express";
import { and, eq, inArray, sql, desc } from "drizzle-orm";
import db from "../../db/index.js";
import {
  aiDrafts,
  cases,
  caseDocuments,
  casePrecedents,
  courts,
  policeStations,
  underSections,
  tenantSubscriptions,
  subscriptionPaymentHistory,
} from "../../db/schema/index.js";
import { CREDITS_PER_AI_DRAFT } from "../../middleware/aiDraftGuard.js";
import CustomErrorHandler from "../../utils/customErrorHandler.js";
import ResponseHandler from "../../utils/responseHandler.js";
import aiDrafterService, { CasePrecedentDraftContext } from "../../services/aiDrafter.service.js";
import razorpayService from "../../services/razorpay.service.js";
import { AI_CREDIT_PACKS } from "../../constants/aiCreditPacks.js";
import { config } from "../../config/index.js";

const aiDraftController = {
  async generateDraft(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const userId = req.user?.userId;
      const officeId = req.officeId || null;

      if (!tenantId || !userId) {
        return next(CustomErrorHandler.unAuthorized("User authentication details missing"));
      }

      const {
        caseId,
        documentType,
        language = "English",
        facts,
        referenceDocumentIds = [],
        selectedPrecedentIds = [],
        additionalInstructions,
      } = req.body;

      if (!documentType || !documentType.trim()) {
        return next(CustomErrorHandler.badRequest("Document type is required"));
      }

      if (!facts || !facts.trim()) {
        return next(CustomErrorHandler.badRequest("Facts & instructions are required"));
      }

      let caseDetails = null;
      if (caseId) {
        const [caseRecord] = await db
          .select({
            id: cases.id,
            title: cases.title,
            caseNumber: cases.caseNumber,
            courtName: courts.name,
            policeStation: policeStations.name,
            underSectionName: underSections.actName,
            sectionNumber: underSections.section,
          })
          .from(cases)
          .leftJoin(courts, eq(cases.courtId, courts.id))
          .leftJoin(policeStations, eq(cases.policeStationId, policeStations.id))
          .leftJoin(underSections, eq(cases.underSectionId, underSections.id))
          .where(and(eq(cases.id, caseId), eq(cases.tenantId, tenantId)));

        if (caseRecord) {
          caseDetails = {
            caseNumber: caseRecord.caseNumber,
            title: caseRecord.title,
            courtName: caseRecord.courtName,
            policeStation: caseRecord.policeStation,
            underSections: caseRecord.underSectionName
              ? `${caseRecord.underSectionName} (Section ${caseRecord.sectionNumber || "N/A"})`
              : null,
            clientName: null,
            oppositeParty: null,
          };
        }
      }

      let referenceDocumentsText: string[] = [];
      if (Array.isArray(referenceDocumentIds) && referenceDocumentIds.length > 0) {
        const docs = await db
          .select({
            id: caseDocuments.id,
            originalName: caseDocuments.originalName,
            fileName: caseDocuments.fileName,
            ocrText: caseDocuments.ocrText,
          })
          .from(caseDocuments)
          .where(
            and(
              inArray(caseDocuments.id, referenceDocumentIds),
              eq(caseDocuments.tenantId, tenantId),
            ),
          );

        referenceDocumentsText = docs
          .map((d) => {
            const title = d.originalName || d.fileName;
            const text = d.ocrText?.trim();
            if (text) {
              return `[Document: ${title}]\n${text}`;
            }
            return `[Document: ${title}] (No OCR text available)`;
          })
          .filter(Boolean);
      }

      let precedentsList: CasePrecedentDraftContext[] = [];
      if (Array.isArray(selectedPrecedentIds) && selectedPrecedentIds.length > 0) {
        precedentsList = await db
          .select({
            id: casePrecedents.id,
            title: casePrecedents.title,
            citation: casePrecedents.citation,
            neutralCitation: casePrecedents.neutralCitation,
            equivalentCitations: casePrecedents.equivalentCitations,
            court: casePrecedents.court,
            bench: casePrecedents.bench,
            ratioDecidendi: casePrecedents.ratioDecidendi,
            relevanceTag: casePrecedents.relevanceTag,
            notes: casePrecedents.notes,
          })
          .from(casePrecedents)
          .where(
            and(
              inArray(casePrecedents.id, selectedPrecedentIds),
              eq(casePrecedents.tenantId, tenantId),
            ),
          );
      } else if (caseId) {
        precedentsList = await db
          .select({
            id: casePrecedents.id,
            title: casePrecedents.title,
            citation: casePrecedents.citation,
            neutralCitation: casePrecedents.neutralCitation,
            equivalentCitations: casePrecedents.equivalentCitations,
            court: casePrecedents.court,
            bench: casePrecedents.bench,
            ratioDecidendi: casePrecedents.ratioDecidendi,
            relevanceTag: casePrecedents.relevanceTag,
            notes: casePrecedents.notes,
          })
          .from(casePrecedents)
          .where(
            and(
              eq(casePrecedents.caseId, caseId),
              eq(casePrecedents.pinnedInPleadings, true),
              eq(casePrecedents.tenantId, tenantId),
            ),
          );
      }

      const draftResult = await aiDrafterService.generateDraft({
        caseDetails,
        documentType,
        language,
        facts,
        referenceDocumentsText,
        precedents: precedentsList,
        additionalInstructions,
      });

      const DRAFT_CREDIT_COST = 10;
      const quota = req.aiDraftQuota;
      if (quota && !quota.isInternal) {
        const remainingMonthly = Math.max(0, quota.monthlyLimit - quota.currentUsed);
        if (remainingMonthly >= DRAFT_CREDIT_COST) {
          await db
            .update(tenantSubscriptions)
            .set({
              aiDraftsUsedThisMonth: sql`${tenantSubscriptions.aiDraftsUsedThisMonth} + ${DRAFT_CREDIT_COST}`,
            })
            .where(eq(tenantSubscriptions.id, quota.subscriptionId));
        } else if (remainingMonthly > 0) {
          const fromMonthly = remainingMonthly;
          const fromAddon = DRAFT_CREDIT_COST - fromMonthly;
          await db
            .update(tenantSubscriptions)
            .set({
              aiDraftsUsedThisMonth: sql`${tenantSubscriptions.aiDraftsUsedThisMonth} + ${fromMonthly}`,
              aiDraftAddonCredits: sql`GREATEST(0, ${tenantSubscriptions.aiDraftAddonCredits} - ${fromAddon})`,
            })
            .where(eq(tenantSubscriptions.id, quota.subscriptionId));
        } else {
          await db
            .update(tenantSubscriptions)
            .set({
              aiDraftAddonCredits: sql`GREATEST(0, ${tenantSubscriptions.aiDraftAddonCredits} - ${DRAFT_CREDIT_COST})`,
            })
            .where(eq(tenantSubscriptions.id, quota.subscriptionId));
        }
      }

      const [savedDraft] = await db
        .insert(aiDrafts)
        .values({
          tenantId,
          officeId: officeId || null,
          caseId: caseId || null,
          createdBy: userId,
          documentType,
          title: caseDetails?.title ? `${documentType} - ${caseDetails.title}` : documentType,
          language,
          prompt: facts,
          generatedContent: draftResult.content,
        })
        .returning();

      return res.status(200).send(
        ResponseHandler(200, "Draft generated successfully", {
          id: savedDraft?.id,
          content: draftResult.content,
          documentType,
          language,
          modelUsed: draftResult.modelUsed,
          isAiGenerated: draftResult.isAiGenerated,
          createdAt: savedDraft?.createdAt,
        }),
      );
    } catch (err: unknown) {
      console.error("[aiDraftController.generateDraft] Error:", err);
      const message = err instanceof Error ? err.message : "Failed to generate draft";
      return next(CustomErrorHandler.serverError(message));
    }
  },

  async getQuota(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized("Tenant ID missing"));
      }

      const subscription = await db.query.tenantSubscriptions.findFirst({
        where: and(
          eq(tenantSubscriptions.tenantId, tenantId),
          inArray(tenantSubscriptions.status, ["active", "trial"]),
        ),
        with: {
          plan: true,
        },
      });

      const isInternal = subscription?.plan?.code === "internal";
      const monthlyLimit = isInternal
        ? 999999
        : (subscription?.plan?.monthlyAiDrafts ?? 0) * CREDITS_PER_AI_DRAFT;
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
      const totalRemaining = isInternal ? 999999 : remainingMonthly + addonCredits;

      return res.status(200).send(
        ResponseHandler(200, "AI draft quota retrieved successfully", {
          planCode: subscription?.plan?.code || "none",
          planName: subscription?.plan?.name || "No Plan",
          monthlyLimit,
          usedThisMonth,
          remainingMonthly,
          addonCredits,
          totalRemaining,
          isInternal,
          resetDate: subscription?.aiDraftCycleResetDate || subscription?.nextBillingDate || null,
          creditPacks: Object.values(AI_CREDIT_PACKS),
        }),
      );
    } catch (err) {
      console.error("[aiDraftController.getQuota] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to fetch AI draft quota"));
    }
  },

  async createCreditOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const userEmail = req.user?.email;

      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized("Tenant ID missing"));
      }

      const { packId } = req.body;
      const legacyPackMap: Record<string, string> = {
        pack_15: "pack_150",
        pack_60: "pack_300",
        pack_180: "pack_750",
        pack_600: "pack_1500",
      };
      const resolvedPackId = legacyPackMap[packId] || packId;
      const pack = AI_CREDIT_PACKS[resolvedPackId];
      if (!pack) {
        return next(
          CustomErrorHandler.badRequest(
            "Invalid pack selected. Valid options: pack_75, pack_150, pack_300, pack_750, pack_1500",
          ),
        );
      }

      const amountInPaise = Math.round(pack.totalPrice * 100);

      const order = await razorpayService.createOrder({
        amount: amountInPaise,
        currency: "INR",
        receipt: `ai_cr_${Date.now().toString().slice(-8)}`,
        notes: {
          tenantId,
          packId: pack.id,
          credits: pack.credits.toString(),
          drafts: pack.drafts.toString(),
          userEmail: userEmail || "",
          type: "ai_draft_addon",
        },
      });

      return res.status(200).send(
        ResponseHandler(200, "Payment order created successfully", {
          orderId: order.id,
          amount: pack.totalPrice,
          currency: "INR",
          keyId: config.RAZORPAY_KEY_ID,
          pack,
        }),
      );
    } catch (err: unknown) {
      console.error("[aiDraftController.createCreditOrder] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to initiate credit payment"));
    }
  },

  async verifyCreditPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized("Tenant ID missing"));
      }

      const { razorpay_order_id, razorpay_payment_id, razorpay_signature, packId } = req.body;

      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !packId) {
        return next(CustomErrorHandler.badRequest("Missing required payment verification fields"));
      }

      const legacyPackMap: Record<string, string> = {
        pack_15: "pack_150",
        pack_60: "pack_300",
        pack_180: "pack_750",
        pack_600: "pack_1500",
      };
      const resolvedPackId = legacyPackMap[packId] || packId;
      let pack = AI_CREDIT_PACKS[resolvedPackId];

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
      if (orderNotes.packId && AI_CREDIT_PACKS[orderNotes.packId]) {
        pack = AI_CREDIT_PACKS[orderNotes.packId];
      } else {
        return next(CustomErrorHandler.badRequest("Invalid AI credit pack in order"));
      }

      if (!pack) {
        return next(CustomErrorHandler.badRequest("Invalid credit pack ID"));
      }

      await db
        .update(tenantSubscriptions)
        .set({
          aiDraftAddonCredits: sql`${tenantSubscriptions.aiDraftAddonCredits} + ${pack.credits}`,
        })
        .where(eq(tenantSubscriptions.tenantId, tenantId));

      const invoiceNumber = `INV-AI-${Date.now().toString().slice(-8)}`;
      await db.insert(subscriptionPaymentHistory).values({
        tenantId,
        invoiceNumber,
        planId: null,
        planName: `AI Credits: ${pack.name} (${pack.credits} Credits / ~${pack.drafts} Drafts) [+18% GST]`,
        amount: pack.totalPrice.toString(),
        currency: "INR",
        status: "paid",
        paymentMethod: "razorpay",
        receiptUrl: razorpay_payment_id,
        transactionDate: new Date(),
      });

      return res.status(200).send(
        ResponseHandler(
          200,
          `Successfully added ${pack.credits} AI credits (~${pack.drafts} Legal Drafts)!`,
          {
            creditsAdded: pack.credits,
            draftsEquivalent: pack.drafts,
            invoiceNumber,
          },
        ),
      );
    } catch (err: unknown) {
      console.error("[aiDraftController.verifyCreditPayment] Error:", err);
      return next(CustomErrorHandler.serverError("Payment verification failed"));
    }
  },

  async getDraftHistory(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.unAuthorized("Tenant ID missing"));
      }

      const history = await db
        .select({
          id: aiDrafts.id,
          title: aiDrafts.title,
          documentType: aiDrafts.documentType,
          language: aiDrafts.language,
          createdAt: aiDrafts.createdAt,
          generatedContent: aiDrafts.generatedContent,
          caseId: aiDrafts.caseId,
        })
        .from(aiDrafts)
        .where(eq(aiDrafts.tenantId, tenantId))
        .orderBy(desc(aiDrafts.createdAt))
        .limit(20);

      return res.status(200).send(
        ResponseHandler(200, "Draft history retrieved successfully", history),
      );
    } catch (err) {
      console.error("[aiDraftController.getDraftHistory] Error:", err);
      return next(CustomErrorHandler.serverError("Failed to fetch draft history"));
    }
  },
};

export default aiDraftController;
