import { Router } from "express";
import subscriptionPlanController from "../controller/subscription/subscriptionPlans.controller.js";
import adminAuth from "../middleware/adminAuth.js";
import { adminPermissionGuard } from "../middleware/permission.js";

const router = Router();

router.get("/", subscriptionPlanController.getPlans);

router.get("/:id", subscriptionPlanController.getPlanById);

router.post("/", adminAuth, adminPermissionGuard("admin.plans.create"), subscriptionPlanController.createPlan);

router.put("/:id", adminAuth, adminPermissionGuard("admin.plans.update"), subscriptionPlanController.updatePlan);

router.delete("/:id", adminAuth, adminPermissionGuard("admin.plans.delete"), subscriptionPlanController.deletePlan);

export default router;
