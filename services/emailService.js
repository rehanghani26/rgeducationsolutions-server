// 1. External packages
import nodemailer from "nodemailer";

/**
 * @file emailService.js
 * @description Outbound transactional email service using Nodemailer over AWS SES SMTP.
 */

// ─── SMTP Transporter (lazy-initialised so the server boots without SES vars) ─

let _transporter = null;

const validateEnv = () => {
  const required = ["SES_SMTP_HOST", "SES_SMTP_USER", "SES_SMTP_PASS"];
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length) {
    throw new Error(`AWS SES SMTP configuration missing: ${missing.join(", ")}`);
  }
};

const getTransporter = () => {
  if (!_transporter) {
    validateEnv();
    const port = Number(process.env.SES_SMTP_PORT || 587);
    _transporter = nodemailer.createTransport({
      host: process.env.SES_SMTP_HOST,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: {
        user: process.env.SES_SMTP_USER,
        pass: process.env.SES_SMTP_PASS,
      },
    });
  }
  return _transporter;
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const escapeHtml = (value = "") =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const renderOtpEmailHtml = ({
  title,
  heading,
  bodyParagraphs,
  otp,
  otpNote,
  outro,
}) => `
  <!DOCTYPE html>
  <html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title)}</title>
    <style>
      body {
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
        background-color: #0b0f19;
        margin: 0;
        padding: 24px;
        color: #f1f5f9;
      }
      .container {
        max-width: 520px;
        margin: 0 auto;
        background: #111827;
        border: 1px solid #1f2937;
        border-radius: 16px;
        padding: 36px 32px;
        box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5);
      }
      .logo-badge {
        display: inline-block;
        background: #4f46e5;
        color: #ffffff;
        font-weight: 800;
        font-size: 14px;
        letter-spacing: 1px;
        padding: 6px 14px;
        border-radius: 8px;
        margin-bottom: 20px;
      }
      h1 {
        font-size: 22px;
        font-weight: 700;
        color: #ffffff;
        margin: 0 0 12px 0;
      }
      p {
        font-size: 14px;
        line-height: 1.6;
        color: #94a3b8;
        margin: 0 0 20px 0;
      }
      .otp-box {
        background: #1e1b4b;
        border: 1px solid #4338ca;
        border-radius: 12px;
        padding: 20px;
        text-align: center;
        margin: 28px 0;
      }
      .otp-code {
        font-family: monospace;
        font-size: 36px;
        font-weight: 800;
        letter-spacing: 8px;
        color: #818cf8;
        display: block;
      }
      .otp-note {
        font-size: 12px;
        color: #a5b4fc;
        margin-top: 8px;
      }
      .footer {
        border-top: 1px solid #1f2937;
        padding-top: 20px;
        margin-top: 24px;
        font-size: 12px;
        color: #64748b;
        text-align: center;
      }
    </style>
  </head>
  <body>
    <div class="container">
      <div class="logo-badge">RGES</div>
      <h1>${heading}</h1>
      ${bodyParagraphs.map((paragraph) => `<p>${paragraph}</p>`).join("\n      ")}

      <div class="otp-box">
        <span class="otp-code">${escapeHtml(otp)}</span>
        <div class="otp-note">${escapeHtml(otpNote)}</div>
      </div>

      <p>${escapeHtml(outro)}</p>

      <div class="footer">
        &copy; ${new Date().getFullYear()} rgeducationSolutions. All rights reserved.
      </div>
    </div>
  </body>
  </html>
`;

// ─── Core Email API ───────────────────────────────────────────────────────────

/**
 * Send a transactional email via Nodemailer + AWS SES SMTP.
 *
 * @param {Object} params
 * @param {string|Array<string>} params.to - Recipient email(s)
 * @param {string} params.subject - Email subject line
 * @param {string} params.html - HTML body
 * @param {string} [params.text] - Optional plain-text body
 * @param {string} [params.from] - Sender address override
 * @returns {Promise<{ success: boolean, id: string }>}
 */
export async function sendEmail({ to, subject, html, text, from }) {
  const sender = from || process.env.EMAIL_FROM;
  if (!sender) {
    throw new Error("AWS SES sender address missing: set EMAIL_FROM in .env");
  }
  // Older deployments may still have the former display name in their SMTP config.
  const senderWithCurrentBrand = typeof sender === "string"
    ? sender.replace(/^(["']?)RG EduCore(?: ERP)?\1(?=\s*<)/i, "RGES")
    : sender;

  try {
    const transporter = getTransporter();
    const info = await transporter.sendMail({
      from: senderWithCurrentBrand,
      to: Array.isArray(to) ? to.join(", ") : to,
      subject,
      html,
      ...(text ? { text } : {}),
    });

    return { success: true, id: info.messageId };
  } catch (error) {
    console.error("Failed to send email via AWS SES:", error.message);
    throw error;
  }
}

/**
 * Sends OTP Verification Email for Super Admin registration.
 *
 * @param {Object} params
 * @param {string} params.to - Recipient email
 * @param {string} params.name - Super admin name
 * @param {string} params.otp - 6-digit OTP code
 * @returns {Promise<{ success: boolean, id: string }>}
 */
export async function sendOtpEmail({ to, name, otp }) {
  const safeName = escapeHtml(name);
  const subject = `🔐 ${otp} is your RGES Super Admin Setup OTP`;

  const html = renderOtpEmailHtml({
    title: "RGES Verification Code",
    heading: `Welcome, ${safeName}!`,
    bodyParagraphs: [
      "You are setting up the <strong>Super Administrator</strong> account for your school campus. Please use the one-time verification code below to verify your email address:",
    ],
    otp,
    otpNote: "Code expires in 10 minutes",
    outro: "If you did not initiate this setup request, you can safely ignore this email.",
  });

  return await sendEmail({ to, subject, html });
}

/**
 * Sends OTP Verification Email for Student Email Verification.
 *
 * @param {Object} params
 * @param {string} params.to - Recipient student email
 * @param {string} [params.name='Student'] - Student name
 * @param {string} params.otp - 6-digit OTP code
 * @returns {Promise<{ success: boolean, id: string }>}
 */
export async function sendStudentOtpEmail({ to, name = "Student", otp }) {
  const safeName = escapeHtml(name);
  const subject = `🔐 ${otp} is your RGES Student Email Verification Code`;

  const html = renderOtpEmailHtml({
    title: "RGES Student Verification",
    heading: "Verify Student Email",
    bodyParagraphs: [
      `Hello${safeName ? ` <strong>${safeName}</strong>` : ""},`,
      "A request was made to verify this email address for student registration/profile update. Please use the 6-digit verification code below to complete email verification:",
    ],
    otp,
    otpNote: "Valid for 10 minutes",
    outro: "If you did not request this verification code, please ignore this email.",
  });

  return await sendEmail({ to, subject, html });
}

export const isEmailConfigured = () =>
  Boolean(
    process.env.SES_SMTP_HOST &&
      process.env.SES_SMTP_USER &&
      process.env.SES_SMTP_PASS &&
      process.env.EMAIL_FROM
  );

/**
 * Sends a modular ERP notification email via AWS SES SMTP.
 */
export async function sendNotificationEmail({
  to,
  schoolName = "RGES",
  title,
  message,
  module = "general",
  priority = "normal",
  actionUrl = "",
  details = [],
}) {
  if (!to || !isEmailConfigured()) {
    return { success: false, skipped: true };
  }

  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const senderName = schoolName || "RGES";
  const safeSchool = escapeHtml(senderName);
  const safeModule = escapeHtml(String(module || "general").toUpperCase());
  const priorityColor =
    priority === "urgent"
      ? "#ef4444"
      : priority === "high"
        ? "#f97316"
        : "#4f46e5";

  const rawOrigins = String(process.env.CLIENT_ORIGIN || "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const clientOrigin =
    rawOrigins.find((o) => o.startsWith("https://")) || rawOrigins[0] || "";
  const fullActionLink =
    actionUrl && clientOrigin && actionUrl.startsWith("/")
      ? `${clientOrigin}${actionUrl}`
      : actionUrl && actionUrl.startsWith("http")
        ? actionUrl
        : "";

  const detailRows = Array.isArray(details)
    ? details
        .filter((d) => d && d.label && d.value !== undefined && d.value !== "")
        .map(
          (d) =>
            `<tr>
              <td style="padding:8px 12px;border-bottom:1px solid #1f2937;color:#94a3b8;font-size:13px;width:36%;">${escapeHtml(d.label)}</td>
              <td style="padding:8px 12px;border-bottom:1px solid #1f2937;color:#f8fafc;font-size:13px;font-weight:600;">${escapeHtml(d.value)}</td>
            </tr>`
        )
        .join("")
    : "";

  const html = `
  <!DOCTYPE html>
  <html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${safeTitle}</title>
  </head>
  <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#0b0f19;margin:0;padding:24px;color:#f1f5f9;">
    <div style="max-width:560px;margin:0 auto;background:#111827;border:1px solid #1f2937;border-radius:16px;padding:32px;box-shadow:0 20px 25px -5px rgba(0,0,0,0.45);">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px;">
        <span style="display:inline-block;background:#f97316;color:#ffffff;font-weight:800;font-size:12px;letter-spacing:0.8px;padding:5px 12px;border-radius:8px;">${safeSchool}</span>
        <span style="display:inline-block;background:${priorityColor}22;color:${priorityColor};border:1px solid ${priorityColor}55;font-weight:700;font-size:11px;padding:4px 10px;border-radius:999px;">${safeModule}</span>
      </div>
      <h1 style="font-size:20px;font-weight:700;color:#ffffff;margin:0 0 12px 0;">${safeTitle}</h1>
      <p style="font-size:14px;line-height:1.65;color:#cbd5e1;margin:0 0 20px 0;">${safeMessage}</p>
      ${
        detailRows
          ? `<table style="width:100%;border-collapse:collapse;background:#0f172a;border:1px solid #1e293b;border-radius:12px;overflow:hidden;margin:0 0 22px 0;">${detailRows}</table>`
          : ""
      }
      ${
        fullActionLink
          ? `<div style="margin:24px 0 8px 0;">
              <a href="${escapeHtml(fullActionLink)}" style="display:inline-block;background:#f97316;color:#ffffff;text-decoration:none;font-weight:700;font-size:13px;padding:11px 20px;border-radius:10px;">Open in Portal</a>
            </div>`
          : ""
      }
      <div style="border-top:1px solid #1f2937;padding-top:18px;margin-top:24px;font-size:12px;color:#64748b;">
        This automated alert was delivered through RGES by rgeducationSolutions. You can manage notification channels in System Settings.
      </div>
    </div>
  </body>
  </html>`;

  const text = `${title}\n\n${message}${
    fullActionLink ? `\n\nView details: ${fullActionLink}` : ""
  }`;

  return await sendEmail({
    to,
    subject: `[${senderName}] ${title}`,
    html,
    text,
  });
}
