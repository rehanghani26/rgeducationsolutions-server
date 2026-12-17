// 1. External packages
import nodemailer from "nodemailer";
import { fillEmailTemplate } from "./notifications/emailConfiguration.js";
import { trackSchoolEmail } from "./schoolEmailService.js";
import tenantContext from "../utils/tenantContext.js";
import { activeEmailTemplate } from "./notifications/emailTypes.js";
import { getTenantNotificationSettings } from "./notifications/tenantSettings.js";

/**
 * @file emailService.js
 * @description Outbound transactional email service using Nodemailer over AWS SES SMTP.
 */

// ─── SMTP Transporter (lazy-initialised so the server boots without SES vars) ─

let _transporter = null;
let _transporterKey = "";

const PLACEHOLDER_VALUE = /^(YOUR_|CHANGE_ME|REPLACE_|<)/i;

const isPlaceholderEmail = (val = "") =>
  !val ||
  /^(YOUR_|CHANGE_ME|REPLACE_)/i.test(val) ||
  (/^<[^@>]+>$/.test(val));

const cleanEnvValue = (value = "") => {
  let s = String(value ?? "").trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
};

export const cleanSmtpHost = (rawHost = process.env.SES_SMTP_HOST) => {
  let host = cleanEnvValue(rawHost)
    .replace(/^(?:smtps?|https?):\/\//i, "")
    .split("/")[0]
    .trim();
  if (host.includes(":") && !host.startsWith("[")) {
    host = host.split(":")[0].trim();
  }
  return host;
};

const getSmtpSettings = () => {
  const host = cleanSmtpHost(process.env.SES_SMTP_HOST);
  const port = Number(cleanEnvValue(process.env.SES_SMTP_PORT) || 587) || 587;
  const user = cleanEnvValue(process.env.SES_SMTP_USER);
  const pass = cleanEnvValue(process.env.SES_SMTP_PASS);
  const from = cleanEnvValue(process.env.EMAIL_FROM);
  return { host, port, user, pass, from };
};

const isUsableEnv = (val) => Boolean(val) && !PLACEHOLDER_VALUE.test(val);

export const getMissingEmailEnvKeys = () => {
  const { host, user, pass, from } = getSmtpSettings();
  return [
    !isUsableEnv(host) && "SES_SMTP_HOST",
    !isUsableEnv(user) && "SES_SMTP_USER",
    !isUsableEnv(pass) && "SES_SMTP_PASS",
    isPlaceholderEmail(from) && "EMAIL_FROM",
  ].filter(Boolean);
};

const validateEnv = () => {
  const { host, user, pass } = getSmtpSettings();
  const missing = [
    !isUsableEnv(host) && "SES_SMTP_HOST",
    !isUsableEnv(user) && "SES_SMTP_USER",
    !isUsableEnv(pass) && "SES_SMTP_PASS",
  ].filter(Boolean);
  if (missing.length) {
    throw Object.assign(
      new Error(`AWS SES SMTP configuration missing or placeholder: ${missing.join(", ")}`),
      { statusCode: 503 }
    );
  }
};

const getTransporter = () => {
  validateEnv();
  const { host, port, user, pass } = getSmtpSettings();
  const nextKey = `${host}:${port}:${user}:${pass.length}`;
  if (!_transporter || _transporterKey !== nextKey) {
    _transporterKey = nextKey;
    _transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: { user, pass },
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
export async function sendEmail({ to, subject, html, text, from, schoolId, event = "notification" }) {
  const sender = cleanEnvValue(from || process.env.EMAIL_FROM);
  if (isPlaceholderEmail(sender)) {
    throw Object.assign(
      new Error("AWS SES sender address missing: set EMAIL_FROM in server/.env"),
      { statusCode: 503 }
    );
  }
  // Older deployments may still have the former display name in their SMTP config.
  const senderWithCurrentBrand = typeof sender === "string"
    ? sender.replace(/^(["']?)RG EduCore(?: ERP)?\1(?=\s*<)/i, "RGES")
    : sender;

  try {
    const submit = () => getTransporter().sendMail({
      from: senderWithCurrentBrand,
      to: Array.isArray(to) ? to.join(", ") : to,
      subject,
      html,
      ...(text ? { text } : {}),
    });
    // Registration can precede school provisioning. All tenant mail passes through the quota gate.
    const isPlatformRegistration = event === "platform.registration_otp" && !schoolId && !tenantContext.getSchoolId();
    const info = isPlatformRegistration ? await submit() : await trackSchoolEmail({
      schoolId, event, to, subject, sender: senderWithCurrentBrand, sensitiveSubject: event.endsWith("_otp"),
    }, submit);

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

  return await sendEmail({ to, subject, html, event: "platform.registration_otp" });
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
export async function sendStudentOtpEmail({ to, name = "Student", otp, schoolId }) {
  const settings = await getTenantNotificationSettings(schoolId);
  const mail = renderNotificationEmail({
    template: activeEmailTemplate(settings.emailConfiguration, 'verification'), schoolName: settings.schoolName,
    title: 'Verify your email', module: 'Student verification', message: 'Verify your student email address.',
    values: { name: name || 'Student', otp, minutes: '10' },
  });
  return sendEmail({ to, ...mail, schoolId, event: "student.verification_otp" });
}

export const isEmailConfigured = () => getMissingEmailEnvKeys().length === 0;

/**
 * Sends a modular ERP notification email via AWS SES SMTP.
 */
export function renderNotificationEmail({
  template,
  values = {},
  schoolName = "RGES",
  title,
  message,
  module = "general",
  priority = "normal",
  actionUrl = "",
  details = [],
}) {
  const senderName = schoolName || "RGES";
  const content = fillEmailTemplate(template, { name: 'School community', ...values, school: senderName, title, message, module });
  const safeTitle = escapeHtml(content.heading);
  let safeMessage = escapeHtml(content.body).replace(/\r?\n/g, '<br>');
  const code = String(values.otp || '');
  if (/^\d{6}$/.test(code)) {
    safeMessage = safeMessage.split(code).join(`<strong style="display:inline-block;letter-spacing:3px;padding:2px 8px;border-radius:4px;background:#ffedd5;color:#7c2d12;">${code}</strong>`);
  }
  const safeSchool = escapeHtml(senderName);
  const safeModule = escapeHtml(String(module || "general").toUpperCase());
  const dark = template?.style === '4';
  const ink = dark ? '#faf7f2' : '#292524';
  const muted = dark ? '#e7e5e4' : '#57534e';
  const letter = template?.style === '2';
  const centered = template?.style === '3';
  const ruled = template?.style === '5';
  const card = dark ? '#292524' : letter ? '#fffaf1' : '#ffffff';
  const band = ({ '2': '#1c1917', '3': '#f59e0b', '4': '#fb923c', '5': '#a8a29e' })[template?.style] || '#f97316';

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
              <td style="padding:8px 12px;border-bottom:1px solid #e7e0d6;color:${muted};font-size:13px;width:36%;">${escapeHtml(d.label)}</td>
              <td style="padding:8px 12px;border-bottom:1px solid #e7e0d6;color:${ink};font-size:13px;font-weight:600;">${escapeHtml(d.value)}</td>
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
    <style>@media(max-width:480px){body{padding:8px!important}.email-card{padding:16px!important}}</style>
  </head>
  <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#faf7f2;margin:0;padding:24px;color:${ink};">
    <div class="email-card" style="max-width:560px;margin:0 auto;background:${card};border:1px solid #e7e0d6;${letter ? 'border-left' : 'border-top'}:5px solid ${band};border-radius:${ruled || letter ? 4 : 16}px;padding:32px;overflow-wrap:anywhere;word-wrap:break-word;text-align:${centered ? 'center' : 'left'};">
      <div style="margin-bottom:20px;${ruled ? 'border-bottom:1px solid #d6cdc0;padding-bottom:16px;' : ''}">
        <span style="display:inline-block;background:#c2410c;color:#ffffff;font-weight:800;font-size:12px;letter-spacing:0.8px;padding:5px 12px;border-radius:8px;">${safeSchool}</span>
        <span style="display:inline-block;background:#fff7ed;color:#9a3412;border:1px solid #fed7aa;font-weight:700;font-size:11px;padding:4px 10px;border-radius:999px;">${safeModule}</span>
      </div>
      <h1 style="font-size:${letter ? 26 : 22}px;${letter ? 'font-family:Georgia,serif;' : ''}font-weight:700;color:${ink};margin:0 0 12px 0;">${safeTitle}</h1>
      <p style="font-size:14px;line-height:1.65;color:${muted};margin:0 0 20px 0;">${safeMessage}</p>
      ${
        detailRows
          ? `<table style="width:100%;table-layout:fixed;border-collapse:collapse;background:${dark ? '#1c1917' : '#faf7f2'};border:1px solid #1e293b;border-radius:12px;overflow:hidden;margin:0 0 22px 0;">${detailRows}</table>`
          : ""
      }
      ${
        fullActionLink && content.button
          ? `<div style="margin:24px 0 8px 0;">
              <a href="${escapeHtml(fullActionLink)}" style="display:inline-block;background:#c2410c;color:#ffffff;text-decoration:none;font-weight:700;font-size:13px;padding:11px 20px;border-radius:10px;">${escapeHtml(content.button)}</a>
            </div>`
          : ""
      }
      ${content.footer ? `<div style="border-top:1px solid #e7e0d6;padding-top:18px;margin-top:24px;font-size:12px;color:${muted};">${escapeHtml(content.footer).replace(/\r?\n/g, '<br>')}</div>` : ''}
    </div>
  </body>
  </html>`;

  const detailText = (Array.isArray(details) ? details : []).filter(d => d?.label && d.value != null && d.value !== '')
    .map(d => `${d.label}: ${d.value}`).join('\n');
  const text = [content.heading, content.body, detailText, fullActionLink && content.button && `${content.button}: ${fullActionLink}`, content.footer]
    .filter(Boolean).join('\n\n');
  return { subject: content.subject.replace(/[\r\n]+/g, ' '), html, text };
}

export async function sendNotificationEmail({ to, schoolId, event, ...notification }) {
  if (!to || !isEmailConfigured()) return { success: false, skipped: true };
  return sendEmail({ to, schoolId, event, ...renderNotificationEmail(notification) });
}
