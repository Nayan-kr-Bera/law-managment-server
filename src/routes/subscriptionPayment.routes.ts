import { Router } from "express";
import subscriptionPaymentController from "../controller/subscription/subscriptionPayment.controller.js";
import auth from "../middleware/auth.js";

const router = Router();

router.get(
  "/:tenantId",
  auth,
  subscriptionPaymentController.getPayments,
);

router.get(
  "/:tenantId/:id",
  auth,
  subscriptionPaymentController.getPaymentById,
);

export default router;