import { Router } from "express";

import tenantSubscriptionController from "../controller/subscription/tenantSubscription.controller.js";
import auth from "../middleware/auth.js";

const router = Router();

// CURRENT SUBSCRIPTION

router.get("/", auth,tenantSubscriptionController.getSubscription);

// SUBSCRIPTION STATUS

router.get(
  "/:tenantId/status",
  auth,
  tenantSubscriptionController.getSubscriptionStatus,
);

// INITIAL SUBSCRIPTION PAYMENT

router.post(
  "/:tenantId/payment-order",
  auth,
  tenantSubscriptionController.createPaymentOrder,
);

router.post(
  "/:tenantId/verify-payment",
  auth,
  tenantSubscriptionController.verifyPayment,
);

// CHANGE PLAN PREVIEW & PRORATION
router.post(
  "/:tenantId/preview-transition",
  auth,
  tenantSubscriptionController.previewTransition,
);

// CHANGE PLAN
// Upgrade / Downgrade
// Effective NEXT billing cycle

router.post("/:tenantId/change-plan", auth, tenantSubscriptionController.changePlan);

// CANCEL SCHEDULED PLAN CHANGE

router.delete(
  "/:tenantId/pending-plan",
  auth,
  tenantSubscriptionController.cancelPendingPlan,
);

// AUTO RENEW

router.patch(
  "/:tenantId/auto-renew",
  auth,
  tenantSubscriptionController.updateAutoRenew,
);

// REACTIVATE

router.post(
  "/:tenantId/reactivate",
  auth,
  tenantSubscriptionController.reactivateSubscription,
);

export default router;
