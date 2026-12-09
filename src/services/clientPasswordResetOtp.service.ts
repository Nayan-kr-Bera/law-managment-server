import { eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import { config } from "../config/index.js";
import db from "../db/index.js";
import clientEmailOtp from "../db/schema/clients/clientEmailOtp.js";
import generateRandomDigit from "../utils/generateRamdomDigit.js";
import {
  buildMiLawEmailHtml,
  escapeHtml,
  getMiLawLogoAttachments,
} from "./emailBrandLayout.js";

const port = Number(process.env.SMTP_PORT) || 2525;
const isSecure = port === 465 || process.env.SMTP_SRC === "true";

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "mail.smtp2go.com",
  port,
  secure: isSecure,
  ...(isSecure ? {} : { requireTLS: true }),
  auth: {
    user: process.env.SMTP_USER || process.env.SMTP_MAIL,
    pass: process.env.SMTP_PASSWORD || process.env.SMTP_PASS,
  },
});

export interface ClientPasswordResetOtpParams {
  clientId: string;
  email: string;
  clientName?: string;
}

const OTP_VALIDITY_MINUTES = 15;
const OTP_VALIDITY_MS = OTP_VALIDITY_MINUTES * 60 * 1000;

export const sendClientPasswordResetOtp = async ({
  clientId,
  email,
  clientName,
}: ClientPasswordResetOtpParams): Promise<{ success: boolean; message: string }> => {
  try {
    const otpCode = String(generateRandomDigit(100000, 900000));

    const badgeHtml = `<span style="display:inline-block;background-color:#eef2ff;color:#4f46e5;font-size:11px;font-weight:700;padding:4px 12px;border-radius:20px;text-transform:uppercase;letter-spacing:0.6px;border:1px solid #c7d2fe;">Client Portal Password Reset</span>`;

    const bodyHtml = `
      <p style="margin:0 0 12px;color:#0f172a;font-size:15px;">
        Hello${clientName ? ` <strong>${escapeHtml(clientName)}</strong>` : ""},
      </p>
      <p style="margin:0 0 24px;color:#475569;font-size:14px;line-height:1.6;">
        We received a request to reset the password for your <strong>MI Law Client Portal</strong> account associated with <strong>${escapeHtml(email)}</strong>. Use the One-Time Verification Code (OTP) below to continue:
      </p>

      <!-- OTP Display Box -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:2px dashed #cbd5e1;border-radius:12px;margin-bottom:24px;">
        <tr>
          <td align="center" style="padding:28px 20px;">
            <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:#64748b;margin-bottom:10px;">
              Password Reset Code
            </div>
            <div style="font-size:36px;font-weight:800;letter-spacing:10px;color:#0f172a;font-family:'Courier New',monospace;background:#ffffff;display:inline-block;padding:12px 28px;border-radius:8px;border:1px solid #e2e8f0;">
              ${escapeHtml(otpCode)}
            </div>
            <div style="margin-top:12px;font-size:12px;color:#4f46e5;font-weight:600;">
              Valid for ${OTP_VALIDITY_MINUTES} minutes
            </div>
          </td>
        </tr>
      </table>

      <!-- Security Warning -->
      <div style="background:#fffbeb;border-left:4px solid #f59e0b;padding:12px 16px;border-radius:6px;">
        <p style="margin:0;color:#92400e;font-size:12px;line-height:1.5;">
          <strong>Security Alert:</strong> Never share this verification code with anyone. If you did not request a password reset, you can safely ignore this email — your password will remain unchanged.
        </p>
      </div>
    `;

    const html = buildMiLawEmailHtml({
      documentTitle: `${otpCode} is your MI Law Client Portal reset code`,
      brandSubtitle: "Client Portal Security",
      badgeHtml,
      heading: "Reset Your Portal Password",
      subheading: `Enter this 6-digit code to verify ${escapeHtml(email)}`,
      bodyHtml,
      footerReason: "Automated Password Reset Request from MI Law Client Portal",
    });

    const sentEmail = {
      from: `"${config.APP_NAME || "MI Law Security"}" <${config.SMTP_MAIL}>`,
      to: email,
      subject: `${otpCode} is your MI Law Client Portal password reset code`,
      html,
      attachments: getMiLawLogoAttachments(),
    };

    const now = Date.now();
    await db.transaction(async (tx) => {
      await tx.delete(clientEmailOtp).where(eq(clientEmailOtp.clientId, clientId));
      await tx.insert(clientEmailOtp).values({
        clientId,
        otp: otpCode,
        generatedAt: String(now),
        expiresAt: String(now + OTP_VALIDITY_MS),
      });
    });

    try {
      console.log(`📨 [SMTP] Sending client password reset OTP to: ${email}...`);
      const info = await transporter.sendMail(sentEmail);
      console.log(
        `✅ [SMTP] Client reset OTP email sent to ${email}. Response: ${info.response}`,
      );
    } catch (emailError: unknown) {
      console.error(
        `❌ [SMTP] Failed to send client reset OTP email to ${email}:`,
        emailError instanceof Error ? emailError.message : emailError,
      );
      return {
        success: false,
        message: "Failed to send verification email. Please try again shortly.",
      };
    }

    return {
      success: true,
      message: "Verification OTP sent to your email address.",
    };
  } catch (err: unknown) {
    console.error("Client Password Reset OTP Service Error:", err);
    return {
      success: false,
      message: "Unable to generate verification OTP. Please try again.",
    };
  }
};

export default sendClientPasswordResetOtp;
