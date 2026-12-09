import bcrypt from "bcrypt";
import { and, eq, sql } from "drizzle-orm";
import { NextFunction, Request, Response } from "express";
import db from "../../db/index.js";
import { clients, clientEmailOtp } from "../../db/schema/index.js";
import sendClientPasswordResetOtp from "../../services/clientPasswordResetOtp.service.js";

const clientForgotPasswordController = {
  /**
   * Step 1: Send 6-digit password reset OTP to the client's registered email.
   * POST /api/client-portal/auth/forgot-password/send-otp
   */
  async sendOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const { email } = req.body;

      if (!email || typeof email !== "string" || !email.trim()) {
        return res.status(400).json({
          success: false,
          message: "Email address is required.",
        });
      }

      const cleanEmail = email.trim().toLowerCase();

      const client = await db.query.clients.findFirst({
        where: sql`LOWER(${clients.email}) = ${cleanEmail}`,
      });

      if (!client || !client.email) {
        return res.status(404).json({
          success: false,
          message: "No client portal account found for this email address.",
        });
      }

      if (client.status !== "active") {
        return res.status(403).json({
          success: false,
          message: "This client account is currently inactive. Please contact your law firm.",
        });
      }

      const fullName = [client.firstName, client.lastName].filter(Boolean).join(" ").trim();
      const result = await sendClientPasswordResetOtp({
        clientId: client.id,
        email: client.email,
        clientName: fullName || undefined,
      });

      if (!result.success) {
        return res.status(500).json({
          success: false,
          message: result.message,
        });
      }

      return res.status(200).json({
        success: true,
        message: "A 6-digit verification OTP has been sent to your email address.",
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Step 2: Verify the 6-digit OTP before allowing password entry.
   * POST /api/client-portal/auth/forgot-password/verify-otp
   */
  async verifyOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, otp } = req.body;

      if (!email || !otp) {
        return res.status(400).json({
          success: false,
          message: "Email address and OTP are required.",
        });
      }

      const cleanEmail = String(email).trim().toLowerCase();
      const cleanOtp = String(otp).trim();

      if (!/^\d{6}$/.test(cleanOtp)) {
        return res.status(400).json({
          success: false,
          message: "Please enter a valid 6-digit OTP.",
        });
      }

      const client = await db.query.clients.findFirst({
        where: sql`LOWER(${clients.email}) = ${cleanEmail}`,
      });

      if (!client) {
        return res.status(404).json({
          success: false,
          message: "No client portal account found for this email address.",
        });
      }

      const otpEntry = await db.query.clientEmailOtp.findFirst({
        where: eq(clientEmailOtp.clientId, client.id),
      });

      if (!otpEntry) {
        return res.status(400).json({
          success: false,
          message: "No active OTP found. Please request a new verification code.",
        });
      }

      if (Number(otpEntry.expiresAt) < Date.now()) {
        await db.delete(clientEmailOtp).where(eq(clientEmailOtp.clientId, client.id));
        return res.status(400).json({
          success: false,
          message: "Verification OTP has expired. Please request a new code.",
        });
      }

      if (otpEntry.otp !== cleanOtp) {
        return res.status(400).json({
          success: false,
          message: "Invalid verification OTP. Please check the code and try again.",
        });
      }

      return res.status(200).json({
        success: true,
        message: "OTP verified successfully. You may now set a new password.",
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Step 3: Reset password after re-verifying the OTP and consuming it atomically.
   * POST /api/client-portal/auth/forgot-password/reset-password
   */
  async resetPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, otp, newPassword } = req.body;

      if (!email || !otp || !newPassword) {
        return res.status(400).json({
          success: false,
          message: "Email, OTP, and new password are required.",
        });
      }

      const cleanEmail = String(email).trim().toLowerCase();
      const cleanOtp = String(otp).trim();
      const passwordStr = String(newPassword);

      if (!/^\d{6}$/.test(cleanOtp)) {
        return res.status(400).json({
          success: false,
          message: "Please enter a valid 6-digit OTP.",
        });
      }

      if (passwordStr.length < 6) {
        return res.status(400).json({
          success: false,
          message: "New password must be at least 6 characters long.",
        });
      }

      const client = await db.query.clients.findFirst({
        where: sql`LOWER(${clients.email}) = ${cleanEmail}`,
      });

      if (!client) {
        return res.status(404).json({
          success: false,
          message: "No client portal account found for this email address.",
        });
      }

      const otpEntry = await db.query.clientEmailOtp.findFirst({
        where: and(
          eq(clientEmailOtp.clientId, client.id),
          eq(clientEmailOtp.otp, cleanOtp),
        ),
      });

      if (!otpEntry) {
        return res.status(400).json({
          success: false,
          message: "Invalid or expired verification OTP. Please request a new code.",
        });
      }

      if (Number(otpEntry.expiresAt) < Date.now()) {
        await db.delete(clientEmailOtp).where(eq(clientEmailOtp.clientId, client.id));
        return res.status(400).json({
          success: false,
          message: "Verification OTP has expired. Please request a new code.",
        });
      }

      const newHash = await bcrypt.hash(passwordStr, 10);

      await db.transaction(async (tx) => {
        await tx
          .update(clients)
          .set({ passwordHash: newHash })
          .where(eq(clients.id, client.id));

        await tx
          .delete(clientEmailOtp)
          .where(eq(clientEmailOtp.clientId, client.id));
      });

      return res.status(200).json({
        success: true,
        message: "Password reset successfully. You can now sign in with your new password.",
      });
    } catch (err) {
      next(err);
    }
  },
};

export default clientForgotPasswordController;
