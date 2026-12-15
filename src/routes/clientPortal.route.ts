import { Router } from "express";
import clientAuthController from "../controller/auth/clientLogin.controller.js";
import clientForgotPasswordController from "../controller/auth/clientForgotPassword.controller.js";
import clientPortalController from "../controller/clientPortal/clientPortal.controller.js";
import clientConsentController from "../controller/client/clientConsent.controller.js";
import clientAuth from "../middleware/clientAuth.js";
import {
  rateLimitClientConsent,
  verifyClientPortalCaseAccess,
} from "../middleware/tenantResourceGuard.js";
import { upload } from "../middleware/upload.js";
import caseDocumentController from "../controller/documents/documents.controller.js";

const router = Router();

// ─── Public Client Auth ────────────────────────────────────────────────────────

/** Step 1: Login with email + password */
router.post("/auth/login", clientAuthController.login);

/**
 * Step 2 (only when multiple firm profiles):
 * Client picks a firm → receives a full scoped token.
 */
router.post("/auth/select-profile", clientAuthController.selectProfile);

/** Switch active firm / office profile */
router.post("/auth/switch-profile", clientAuth, clientAuthController.switchProfile);

/** Get all available profiles & offices for the client */
router.get("/profiles", clientAuth, clientAuthController.getProfiles);

/** Refresh portal token */
router.post("/auth/refresh-token", clientPortalController.refreshToken);

/** Forgot Password (Isolated Email OTP Verification Flow) */
router.post("/auth/forgot-password/send-otp", clientForgotPasswordController.sendOtp);
router.post("/auth/forgot-password/verify-otp", clientForgotPasswordController.verifyOtp);
router.post("/auth/forgot-password/reset-password", clientForgotPasswordController.resetPassword);

/** Public Client Firm-Link Consent (Rate-limited, one-time 48h token) */
router.get("/consent/:token", rateLimitClientConsent, clientConsentController.getConsentDetails);
router.post("/consent/:token/accept", rateLimitClientConsent, clientConsentController.acceptConsent);
router.post("/consent/:token/decline", rateLimitClientConsent, clientConsentController.declineConsent);

// NOTE: self-registration is intentionally not supported.
// Clients are always added by a law firm first (via admin panel).

// ─── Protected Client Portal Routes ──────────────────────────────────────────

router.get("/cases", clientAuth, clientPortalController.getCases);
router.get("/cases/:caseId", clientAuth, clientPortalController.getCaseById);
router.get("/cases/:caseId/remarks", clientAuth, clientPortalController.getCaseRemarks);
router.post("/cases/:caseId/remarks", clientAuth, clientPortalController.addCaseRemark);

router.get("/documents", clientAuth, clientPortalController.getDocuments);
router.post(
  "/documents",
  clientAuth,
  upload.single("file"),
  caseDocumentController.uploadDocument,
);

router.get("/billing/invoices", clientAuth, clientPortalController.getInvoices);
router.get("/billing/ledger", clientAuth, clientPortalController.getClientLedger);
router.post("/billing/invoices/:invoiceId/create-order", clientAuth, clientPortalController.createInvoiceRazorpayOrder);
router.post("/billing/invoices/:invoiceId/pay", clientAuth, clientPortalController.payInvoice);

router.get("/support/tickets", clientAuth, clientPortalController.getSupportTickets);
router.post("/support/tickets", clientAuth, clientPortalController.createSupportTicket);
router.post("/support/tickets/:ticketId/reply", clientAuth, clientPortalController.replySupportTicket);
router.post("/support/tickets/:ticketId/csat", clientAuth, clientPortalController.submitSupportTicketCsat);

router.get("/profile", clientAuth, clientPortalController.getProfile);
router.put("/profile", clientAuth, clientPortalController.updateProfile);
router.post("/profile/avatar", clientAuth, upload.single("avatar"), clientPortalController.uploadAvatar);
router.delete("/profile/avatar", clientAuth, clientPortalController.removeAvatar);
router.post("/change-password", clientAuth, clientPortalController.changePassword);

router.get("/appointments", clientAuth, clientPortalController.getAppointments);
router.post("/appointments", clientAuth, verifyClientPortalCaseAccess, clientPortalController.createAppointment);
router.patch("/appointments/:id/cancel", clientAuth, clientPortalController.cancelAppointment);

router.get("/notifications/stream", clientAuth, clientPortalController.streamNotifications);
router.get("/notifications", clientAuth, clientPortalController.getNotifications);
router.post("/notifications/push-token", clientAuth, clientPortalController.registerPushToken);
router.patch("/notifications/mark-all-read", clientAuth, clientPortalController.markAllNotificationsRead);
router.patch("/notifications/:id/read", clientAuth, clientPortalController.markNotificationRead);
router.delete("/notifications/clear-read", clientAuth, clientPortalController.clearReadNotifications);
router.delete("/notifications/:id", clientAuth, clientPortalController.deleteNotification);

export default router;
