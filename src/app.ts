import cors from "cors";
import express, { Request, Response } from "express";
import { getRabbitMQHealth } from "./lib/rabbitmq.js";
import autoAuditMiddleware from "./middleware/auditMiddleware.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { notFound } from "./middleware/notFound.js";
import {
  adminRoutes,
  advocateRoutes,
  aiDraftRoutes,
  appointmentRoutes,
  auditLogRoutes,
  authRoutes,
  bareActRoutes,
  caseActionRoutes,
  casePrecedentRoutes,
  caseRoutes,
  caseTypesRoutes,
  clientPortalRoutes,
  clientRoutes,
  companiesRoutes,
  contactUsRoutes,
  courtsRoute,
  custmFieldsRoutes,
  documentsFolderRoutes,
  documentsRoutes,
  empanelmentsRoutes,
  hearingRoutes,
  invoicesRoutes,
  judgmentAiRoutes,
  mobileAuthRoutes,
  notificationRoutes,
  officeRoutes,
  otpRoutes,
  passwordRoutes,
  permissionRoutes,
  policementStationRoutes,
  reminderRoutes,
  roleRoutes,
  subscriptionPaymentRoutes,
  subscriptionPlanRoutes,
  supportTicketRoutes,
  systemAlartsRoutes,
  tagRoutes,
  taskCommentRoutes,
  taskRoutes,
  tenantRoutes,
  tenantsubscriptionRoutes,
  undersectionRoutes,
  userRoutes,
} from "./routes/index.js";

import db from "./db/index.js";
import { sql } from "drizzle-orm";
import {
  createRateLimiter,
  isAllowedOrigin,
  securityHeaders,
} from "./middleware/security.js";

const app = express();
app.disable("x-powered-by");

/* ---------- Global Middlewares ---------- */
app.use(securityHeaders);
app.use(express.json({ limit: "2mb" }));

const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: "Too many authentication attempts. Please try again in 15 minutes.",
});

const aiRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: "AI request rate limit exceeded. Please try again shortly.",
});

app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
  }),
);

/* ---------- Health Check ---------- */
app.get(["/", "/api/health"], async (_req: Request, res: Response) => {
  const rabbitMQ = getRabbitMQHealth();
  let databaseStatus: "connected" | "disconnected" = "connected";
  try {
    await db.execute(sql`SELECT 1`);
  } catch {
    databaseStatus = "disconnected";
  }
  const isHealthy = databaseStatus === "connected";
  res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? "ok" : "degraded",
    message: "MI Law Management API Server is running",
    timestamp: new Date().toISOString(),
    services: {
      apiServer: "healthy",
      database: databaseStatus,
      rabbitmq: rabbitMQ,
    },
  });
});

/* ---------- Global Audit Middleware ---------- */
app.use("/api", autoAuditMiddleware);

/* ---------- Routes ---------- */

app.use("/api/auth", authRateLimiter, authRoutes);
app.use("/api/mobile/auth", authRateLimiter, mobileAuthRoutes);
app.use("/api/password", authRateLimiter, passwordRoutes);
app.use("/api/otp", authRateLimiter, otpRoutes);
app.use("/api/role", roleRoutes);
app.use("/api/permission", permissionRoutes);
app.use("/api/casetypes", caseTypesRoutes);
app.use("/api/case-types", caseTypesRoutes);
app.use("/api/companies", companiesRoutes);
app.use("/api/courts", courtsRoute);
app.use("/api/custom-fields", custmFieldsRoutes);
app.use("/api/empanelments", empanelmentsRoutes);
app.use("/api/police-stations", policementStationRoutes);
app.use("/api/tags", tagRoutes);
app.use("/api/under-sections", undersectionRoutes);
app.use("/api/offices", officeRoutes);
app.use("/api/clients", clientRoutes);
app.use("/api/advocates", advocateRoutes);
app.use("/api/cases", caseRoutes);
app.use("/api/hearings", hearingRoutes);
app.use("/api/tenant", tenantRoutes);
app.use("/api/user", userRoutes);
app.use("/api/task", taskRoutes);
app.use("/api/task-comments", taskCommentRoutes);
app.use("/api/appointments", appointmentRoutes);
app.use("/api/case-actions", caseActionRoutes);
app.use("/api/system", systemAlartsRoutes);
app.use("/api/subscriptionPayment", subscriptionPaymentRoutes);
app.use("/api/subscription-payments", subscriptionPaymentRoutes);
app.use("/api/subscriptions", subscriptionPlanRoutes);
app.use("/api/tenantsubscription", tenantsubscriptionRoutes);
app.use("/api/tenant-subscription", tenantsubscriptionRoutes);
app.use("/api/document", documentsRoutes);
app.use("/api/documentFolder", documentsFolderRoutes);
app.use("/api/document-folder", documentsFolderRoutes);
app.use("/api/document-folders", documentsFolderRoutes);
app.use("/api/reminders", reminderRoutes);
app.use("/api/client-portal", clientPortalRoutes);
app.use("/api/support-tickets", supportTicketRoutes);
app.use("/api/invoices", invoicesRoutes);
app.use("/api/contact-us", contactUsRoutes);
app.use("/api/ai", aiRateLimiter, aiDraftRoutes);
app.use("/api/audit-logs", auditLogRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/bare-acts", bareActRoutes);
app.use("/api/judgment-ai", aiRateLimiter, judgmentAiRoutes);
app.use("/api/case-precedents", casePrecedentRoutes);

/* ---------- Admin Portal Routes ---------- */

app.use("/api/admin", adminRoutes);
app.use("/api/system-stats", adminRoutes);

/* ---------- 404 ---------- */
app.use(notFound);

/* ---------- Error Handler ---------- */
app.use(errorHandler);

export default app;
