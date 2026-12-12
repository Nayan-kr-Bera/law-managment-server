import express from "express";

import auth from "../middleware/auth.js";
import adminAuth from "../middleware/adminAuth.js";
import SystemAlertController from "../controller/systemAleart.controller.js";

const router = express.Router();

// Get active global system alerts
router.get("/", auth, SystemAlertController.getSystemAlerts);

// Create global system alert (Admin only)
router.post("/", adminAuth, SystemAlertController.createSystemAlert);

// Update global system alert (Admin only)
router.patch("/:id", adminAuth, SystemAlertController.updateSystemAlert);

export default router;
