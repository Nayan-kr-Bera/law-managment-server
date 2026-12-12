import { Router } from "express";
import contactUsController from "../controller/contactUs.controller.js";
import adminAuth from "../middleware/adminAuth.js";
import clientAuth from "../middleware/clientAuth.js";
import { adminPermissionGuard } from "../middleware/permission.js";

const router = Router();

// Public submission endpoint
router.post("/", contactUsController.submitContact);

// Client Portal authenticated endpoint (returns only the logged-in client's own inquiries)
router.get("/mine", clientAuth, contactUsController.getMyMessages);

// Admin endpoints
router.get("/", adminAuth, adminPermissionGuard("admin.support.read"), contactUsController.getAllMessages);
router.get("/:id", adminAuth, adminPermissionGuard("admin.support.read"), contactUsController.getMessageById);
router.patch("/:id/status", adminAuth, adminPermissionGuard("admin.support.update"), contactUsController.updateStatus);

export default router;
