// 1. External packages
import nodemailer from "nodemailer";
import { fillEmailTemplate, sanitizeEmailHtml } from "./notifications/emailConfiguration.js";
import { trackSchoolEmail } from "./schoolEmailService.js";
import tenantContext from "../utils/tenantContext.js";
import { activeEmailTemplate, defaultEmailBranding } from "./notifications/emailTypes.js";
import { getTenantNotificationSettings } from "./notifications/tenantSettings.js";
import { resolveEmailLogo } from "./emailLogoService.js";

// File: emailService.js
// Outbound transactional email service using Nodemailer over AWS SES SMTP.

// ─── SMTP Transporter (lazy-initialised so the server boots without SES vars) ─

let _transporter = null;
let _transporterKey = "";

const PLACEHOLDER_VALUE = /^(YOUR_|CHANGE_ME|REPLACE_|<)/i;

const isPlaceholderEmail = (val = "") =>
  !val ||
  /^(YOUR_|CHANGE_ME|REPLACE_)/i.test(val) ||
  /^<[^@>]+>$/.test(val);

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

function sanitizeHexColor(hex, fallback = "#ea580c") {
  return /^#[0-9a-fA-F]{6}$/.test(String(hex || "").trim())
    ? String(hex).trim()
    : fallback;
}

function hexToRgb(hex) {
  const clean = sanitizeHexColor(hex).slice(1);
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function hexTint(hex, alpha = 0.12) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function darkenHex(hex, amount = 0.24) {
  const { r, g, b } = hexToRgb(hex);
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
  const toHex = (n) => clamp(n).toString(16).padStart(2, "0");
  return `#${toHex(r * (1 - amount))}${toHex(g * (1 - amount))}${toHex(b * (1 - amount))}`;
}

function buildInitials(name = "RG") {
  const words = String(name || "RG")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return "RG";
  return words
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");
}

function resolveClientActionUrl(actionUrl = "") {
  const rawOrigins = String(process.env.CLIENT_ORIGIN || "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const clientOrigin =
    rawOrigins.find((o) => o.startsWith("https://")) || rawOrigins[0] || "";
  if (actionUrl && clientOrigin && actionUrl.startsWith("/")) {
    return `${clientOrigin}${actionUrl}`;
  }
  if (actionUrl && actionUrl.startsWith("http")) {
    return actionUrl;
  }
  return "";
}

function applySenderDisplayName(rawSender, senderName = "") {
  let cleanName = String(senderName || "")
    .replace(/[\r\n<>"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const baseSender = typeof rawSender === "string"
    ? rawSender.replace(/^(["']?)RG EduCore(?: ERP)?\1(?=\s*<)/i, "RGES")
    : rawSender;
  if (typeof baseSender !== "string") return baseSender;
  if (!cleanName && !baseSender.includes("<")) {
    cleanName = "RG Education Solutions";
  }
  if (!cleanName) return baseSender;
  const angleMatch = baseSender.match(/<([^<>]+)>/);
  const addr = angleMatch ? angleMatch[1].trim() : baseSender.trim();
  if (!addr) return baseSender;
  return `"${cleanName}" <${addr}>`;
}

function renderBrandMark({ logoSrc, schoolName, accent, accentDark, size = 40, lightBackdrop = false, circle = false }) {
  const safeSchool = escapeHtml(schoolName || "RGES");
  const radius = circle ? "999px" : "10px";
  if (logoSrc) {
    const bgStyle = lightBackdrop ? "background:#ffffff;padding:4px;border:1px solid #e7e5e4;" : "background:#ffffff;padding:3px;border:1px solid rgba(0,0,0,0.08);";
    return `<img src="${escapeHtml(logoSrc)}" alt="${safeSchool}" width="${size}" height="${size}" style="display:block;width:${size}px;height:${size}px;object-fit:contain;border-radius:${radius};${bgStyle}" />`;
  }
  const initials = escapeHtml(buildInitials(schoolName));
  return `<div style="width:${size}px;height:${size}px;line-height:${size}px;text-align:center;border-radius:${radius};background:linear-gradient(135deg,${accent},${accentDark});background-color:${accent};color:#ffffff;font-weight:800;font-size:${Math.round(size * 0.38)}px;letter-spacing:0.5px;">${initials}</div>`;
}

function buildDetailTableHtml({
  details,
  dark = false,
  striped = false,
  compact = false,
  borderColor = "#e7e0d6",
}) {
  const valid = (Array.isArray(details) ? details : []).filter(
    (d) => d && d.label && d.value !== undefined && d.value !== ""
  );
  if (!valid.length) return "";
  const labelColor = dark ? "#a8a29e" : "#57534e";
  const valueColor = dark ? "#fafaf9" : "#1c1917";
  const bg = dark ? "#18181b" : "#faf7f2";
  const altBg = dark ? "#27272a" : "#ffffff";
  if (compact) {
    const items = valid
      .map(
        (d) =>
          `<span style="display:inline-block;margin-right:14px;"><span style="color:${labelColor};font-weight:600;">${escapeHtml(d.label)}:</span> <strong style="color:${valueColor};font-weight:700;">${escapeHtml(d.value)}</strong></span>`
      )
      .join("");
    return `<div style="background:${bg};border:1px solid ${borderColor};border-radius:8px;padding:9px 13px;margin:0 0 18px 0;font-size:12px;line-height:1.6;">${items}</div>`;
  }
  const rows = valid
    .map((d, idx) => {
      const rowBg = striped ? (idx % 2 === 0 ? bg : altBg) : "transparent";
      return `<tr style="background:${rowBg};">
        <td style="padding:10px 14px;border-bottom:1px solid ${borderColor};color:${labelColor};font-size:12px;font-weight:600;width:38%;vertical-align:top;">${escapeHtml(d.label)}</td>
        <td style="padding:10px 14px;border-bottom:1px solid ${borderColor};color:${valueColor};font-size:13px;font-weight:700;vertical-align:top;">${escapeHtml(d.value)}</td>
      </tr>`;
    })
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;table-layout:fixed;border-collapse:collapse;background:${bg};border:1px solid ${borderColor};border-radius:10px;overflow:hidden;margin:0 0 22px 0;">${rows}</table>`;
}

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

// ─── 10 Distinct Structural Layout Renderers ──────────────────────────────────

function renderLayoutShell({
  layoutId,
  safeTitle,
  bodyHtml,
  safeSchool,
  safeMotto,
  safeModule,
  detailTableHtml,
  fullActionLink,
  buttonLabel,
  footerHtml,
  logoSrc,
  showLogo,
  accent,
  accentDark,
  accentSoft,
}) {
  const safeBtn = escapeHtml(buttonLabel || "");
  const safeHref = escapeHtml(fullActionLink || "#");
  const ctaButton = (styleOverride = "") =>
    fullActionLink && buttonLabel
      ? `<div style="margin:22px 0 8px 0;">
          <a href="${safeHref}" style="display:inline-block;background:${accentDark};color:#ffffff;text-decoration:none;font-weight:700;font-size:13px;padding:11px 22px;border-radius:10px;${styleOverride}">${safeBtn}</a>
        </div>`
      : "";

  const brandVisual = (opts = {}) =>
    showLogo
      ? renderBrandMark({
          logoSrc,
          schoolName: safeSchool,
          accent,
          accentDark,
          ...opts,
        })
      : "";

  const headerLogo = brandVisual({ size: 42 });

  switch (String(layoutId || "1")) {
    // 1: Executive Banner — Top accent strip + left school lockup + pill badge + crisp card
    case "1":
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:20px!important}}</style></head>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#faf7f2;margin:0;padding:28px 16px;color:#1c1917;">
          <div style="max-width:580px;margin:0 auto;background:#ffffff;border:1px solid #e7e0d6;border-top:6px solid ${accent};border-radius:16px;overflow:hidden;box-shadow:0 6px 24px rgba(28,25,23,0.06);">
            <div class="card-pad" style="padding:28px 32px;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:22px;">
                <tr>
                  <td style="vertical-align:middle;">
                    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                      ${headerLogo ? `<td style="padding-right:12px;vertical-align:middle;">${headerLogo}</td>` : ""}
                      <td style="vertical-align:middle;">
                        <div style="font-size:14px;font-weight:800;color:#1c1917;line-height:1.25;">${safeSchool}</div>
                        ${safeMotto ? `<div style="font-size:11px;color:#78716c;margin-top:2px;">${safeMotto}</div>` : ""}
                      </td>
                    </tr></table>
                  </td>
                  <td style="text-align:right;vertical-align:middle;">
                    <span style="display:inline-block;background:${accentSoft};color:${accentDark};border:1px solid ${accent};font-weight:700;font-size:11px;padding:4px 10px;border-radius:999px;letter-spacing:0.4px;">${safeModule}</span>
                  </td>
                </tr>
              </table>
              <h1 style="font-size:22px;font-weight:800;color:#1c1917;margin:0 0 12px 0;line-height:1.3;">${safeTitle}</h1>
              <div style="font-size:14px;line-height:1.7;color:#44403c;margin:0 0 20px 0;">${bodyHtml}</div>
              ${detailTableHtml}
              ${ctaButton()}
              ${footerHtml ? `<div style="border-top:1px solid #ede6dc;padding-top:18px;margin-top:24px;font-size:12px;line-height:1.6;color:#78716c;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;

    // 2: Formal Letterhead — Left vertical accent rail + stationery cream tint + serif typography
    case "2":
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:20px!important}}</style></head>
        <body style="font-family:Georgia,'Times New Roman',serif;background-color:#f4efe6;margin:0;padding:28px 16px;color:#1c1917;">
          <div style="max-width:580px;margin:0 auto;background:#fffdf9;border:1px solid #dfd5c5;border-left:6px solid ${accentDark};border-radius:6px;overflow:hidden;">
            <div class="card-pad" style="padding:32px 34px;">
              <div style="border-bottom:2px solid #1c1917;padding-bottom:16px;margin-bottom:22px;">
                <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;">
                  <tr>
                    <td style="vertical-align:middle;">
                      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:10px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:${accentDark};margin-bottom:4px;">OFFICIAL CORRESPONDENCE · ${safeModule}</div>
                      <div style="font-size:18px;font-weight:700;color:#1c1917;">${safeSchool}</div>
                    </td>
                    ${headerLogo ? `<td style="text-align:right;vertical-align:middle;">${brandVisual({ size: 46, circle: true })}</td>` : ""}
                  </tr>
                </table>
              </div>
              <h1 style="font-size:25px;font-weight:700;color:#1c1917;margin:0 0 16px 0;line-height:1.25;">${safeTitle}</h1>
              <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:1.75;color:#3f3a34;margin:0 0 22px 0;padding-left:14px;border-left:2px solid #e7ddd0;">${bodyHtml}</div>
              <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">${detailTableHtml}</div>
              ${ctaButton("border-radius:4px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;")}
              ${footerHtml ? `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;border-top:1px solid #e5dccf;padding-top:16px;margin-top:26px;font-size:12px;line-height:1.6;color:#78716c;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;

    // 3: Spotlight Hero — Centered circular emblem + stacked hero title + shaded message well
    case "3":
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:22px 18px!important}}</style></head>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#faf5ef;margin:0;padding:30px 16px;color:#1c1917;">
          <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #ede3d8;border-radius:22px;overflow:hidden;box-shadow:0 12px 32px rgba(28,25,23,0.07);">
            <div class="card-pad" style="padding:36px 32px;text-align:center;">
              ${showLogo ? `<div style="display:inline-block;padding:6px;border-radius:999px;background:${accentSoft};margin-bottom:14px;">${brandVisual({ size: 54, circle: true })}</div>` : ""}
              <div style="font-size:12px;font-weight:800;letter-spacing:0.9px;text-transform:uppercase;color:${accentDark};margin-bottom:8px;">${safeSchool}</div>
              <span style="display:inline-block;background:#f5f0ea;color:#57534e;font-weight:700;font-size:11px;padding:4px 12px;border-radius:999px;margin-bottom:16px;">${safeModule}</span>
              <h1 style="font-size:24px;font-weight:800;color:#1c1917;margin:0 0 18px 0;line-height:1.25;">${safeTitle}</h1>
              <div style="background:#faf7f2;border:1px solid #eee5da;border-radius:14px;padding:20px 22px;font-size:14px;line-height:1.7;color:#44403c;margin:0 0 22px 0;">${bodyHtml}</div>
              <div style="text-align:left;">${detailTableHtml}</div>
              ${ctaButton("border-radius:999px;padding:12px 28px;")}
              ${footerHtml ? `<div style="border-top:1px solid #efe7dd;padding-top:18px;margin-top:26px;font-size:12px;line-height:1.6;color:#78716c;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;

    // 4: Midnight Executive — High contrast dark slate UI + glowing accent trim + crisp logo badge
    case "4":
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:20px!important}}</style></head>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#0f172a;margin:0;padding:28px 16px;color:#f8fafc;">
          <div style="max-width:580px;margin:0 auto;background:#18181b;border:1px solid #27272a;border-top:5px solid ${accent};border-radius:18px;overflow:hidden;box-shadow:0 20px 40px rgba(0,0,0,0.45);">
            <div class="card-pad" style="padding:30px 32px;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:24px;">
                <tr>
                  <td style="vertical-align:middle;">
                    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                      ${showLogo ? `<td style="padding-right:12px;vertical-align:middle;">${brandVisual({ size: 42, lightBackdrop: true })}</td>` : ""}
                      <td style="vertical-align:middle;">
                        <div style="font-size:14px;font-weight:800;color:#ffffff;">${safeSchool}</div>
                        <div style="font-size:11px;color:#a1a1aa;margin-top:2px;">${safeModule}</div>
                      </td>
                    </tr></table>
                  </td>
                  <td style="text-align:right;vertical-align:middle;">
                    <span style="display:inline-block;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.16);color:#f4f4f5;font-size:11px;font-weight:700;padding:4px 10px;border-radius:8px;">OFFICIAL</span>
                  </td>
                </tr>
              </table>
              <h1 style="font-size:23px;font-weight:800;color:#ffffff;margin:0 0 14px 0;line-height:1.3;">${safeTitle}</h1>
              <div style="background:#27272a;border:1px solid #3f3f46;border-radius:12px;padding:18px 20px;font-size:14px;line-height:1.7;color:#e4e4e7;margin:0 0 20px 0;">${bodyHtml}</div>
              ${detailTableHtml}
              ${ctaButton(`background:${accent};color:#ffffff;`)}
              ${footerHtml ? `<div style="border-top:1px solid #27272a;padding-top:18px;margin-top:24px;font-size:12px;line-height:1.6;color:#a1a1aa;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;

    // 5: Academic Bulletin — Newspaper masthead + double rules + quote callout
    case "5":
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:18px!important}}</style></head>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#efede8;margin:0;padding:24px 16px;color:#1c1917;">
          <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #d6d1c7;">
            <div style="background:#1c1917;color:#ffffff;padding:14px 28px;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;"><tr>
                <td style="vertical-align:middle;">
                  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                    ${showLogo ? `<td style="padding-right:10px;vertical-align:middle;">${brandVisual({ size: 32, lightBackdrop: true })}</td>` : ""}
                    <td style="font-size:13px;font-weight:800;letter-spacing:0.6px;text-transform:uppercase;color:#ffffff;">${safeSchool}</td>
                  </tr></table>
                </td>
                <td style="text-align:right;font-size:11px;font-weight:700;letter-spacing:0.8px;color:#fbbf24;">BULLETIN · ${safeModule}</td>
              </tr></table>
            </div>
            <div class="card-pad" style="padding:26px 28px;">
              <h1 style="font-size:22px;font-weight:800;color:#1c1917;margin:0 0 12px 0;padding-bottom:12px;border-bottom:3px double #d6d1c7;">${safeTitle}</h1>
              <div style="background:#faf8f5;border-left:4px solid ${accent};padding:16px 18px;font-size:14px;line-height:1.7;color:#292524;margin:16px 0 20px 0;">${bodyHtml}</div>
              ${detailTableHtml}
              ${ctaButton("border-radius:4px;")}
              ${footerHtml ? `<div style="border-top:2px solid #e7e2d9;padding-top:14px;margin-top:24px;font-size:11px;line-height:1.6;color:#78716c;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;

    // 6: Split Masthead — Bold colored top hero block with title inside + clean white body sheet
    case "6":
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:20px!important}}</style></head>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#f4f4f5;margin:0;padding:28px 16px;color:#18181b;">
          <div style="max-width:580px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:16px;overflow:hidden;">
            <div class="card-pad" style="background:#18181b;padding:26px 32px;border-bottom:4px solid ${accent};">
              <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:16px;"><tr>
                <td style="vertical-align:middle;">
                  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                    ${showLogo ? `<td style="padding-right:12px;vertical-align:middle;">${brandVisual({ size: 40, lightBackdrop: true })}</td>` : ""}
                    <td style="font-size:13px;font-weight:700;color:#e4e4e7;">${safeSchool}</td>
                  </tr></table>
                </td>
                <td style="text-align:right;"><span style="display:inline-block;background:${accent};color:#ffffff;font-size:10px;font-weight:800;padding:4px 10px;border-radius:6px;letter-spacing:0.6px;">${safeModule}</span></td>
              </tr></table>
              <h1 style="font-size:23px;font-weight:800;color:#ffffff;margin:0;line-height:1.3;">${safeTitle}</h1>
            </div>
            <div class="card-pad" style="padding:28px 32px;">
              <div style="font-size:14px;line-height:1.75;color:#3f3f46;margin:0 0 22px 0;">${bodyHtml}</div>
              ${detailTableHtml}
              ${ctaButton()}
              ${footerHtml ? `<div style="border-top:1px solid #e4e4e7;padding-top:16px;margin-top:24px;font-size:12px;line-height:1.6;color:#71717a;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;

    // 7: Official Slip / Ticket — Dashed perforation divider + zebra detail slip
    case "7":
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:18px!important}}</style></head>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#f5f2ec;margin:0;padding:28px 16px;color:#1c1917;">
          <div style="max-width:560px;margin:0 auto;background:#ffffff;border:2px solid #d6cfc2;border-radius:14px;overflow:hidden;">
            <div class="card-pad" style="padding:22px 28px;background:#faf8f5;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;"><tr>
                <td style="vertical-align:middle;">
                  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                    ${showLogo ? `<td style="padding-right:12px;vertical-align:middle;">${brandVisual({ size: 38 })}</td>` : ""}
                    <td>
                      <div style="font-size:14px;font-weight:800;color:#1c1917;">${safeSchool}</div>
                      <div style="font-size:11px;color:#78716c;">Official Digital Slip</div>
                    </td>
                  </tr></table>
                </td>
                <td style="text-align:right;vertical-align:middle;">
                  <span style="display:inline-block;border:1px solid ${accentDark};color:${accentDark};font-size:10px;font-weight:800;padding:4px 9px;border-radius:6px;">${safeModule}</span>
                </td>
              </tr></table>
            </div>
            <div style="border-top:2px dashed #d6cfc2;margin:0 16px;"></div>
            <div class="card-pad" style="padding:26px 28px;">
              <h1 style="font-size:21px;font-weight:800;color:#1c1917;margin:0 0 14px 0;">${safeTitle}</h1>
              <div style="border:1px solid #e7e0d6;background:#fffcf8;border-radius:10px;padding:16px 18px;font-size:14px;line-height:1.65;color:#44403c;margin:0 0 20px 0;">${bodyHtml}</div>
              ${detailTableHtml}
              ${ctaButton("width:100%;text-align:center;box-sizing:border-box;")}
              ${footerHtml ? `<div style="border-top:1px dashed #d6cfc2;padding-top:16px;margin-top:22px;font-size:11px;line-height:1.6;color:#78716c;text-align:center;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;

    // 8: Minimal Clean — Ultra-clean airy whitespace card with hairline borders
    case "8":
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:20px!important}}</style></head>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#f8fafc;margin:0;padding:32px 16px;color:#0f172a;">
          <div style="max-width:540px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;">
            <div class="card-pad" style="padding:32px 34px;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:24px;"><tr>
                <td style="vertical-align:middle;">
                  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                    ${showLogo ? `<td style="padding-right:10px;vertical-align:middle;">${brandVisual({ size: 30 })}</td>` : ""}
                    <td style="font-size:13px;font-weight:700;color:#475569;">${safeSchool}</td>
                  </tr></table>
                </td>
                <td style="text-align:right;font-size:11px;font-weight:600;color:#64748b;">${safeModule}</td>
              </tr></table>
              <h1 style="font-size:21px;font-weight:700;color:#0f172a;margin:0 0 14px 0;letter-spacing:-0.01em;">${safeTitle}</h1>
              <div style="font-size:14px;line-height:1.75;color:#334155;margin:0 0 22px 0;">${bodyHtml}</div>
              ${detailTableHtml}
              ${ctaButton("background:#0f172a;border-radius:8px;font-size:13px;padding:10px 18px;")}
              ${footerHtml ? `<div style="border-top:1px solid #f1f5f9;padding-top:16px;margin-top:26px;font-size:12px;line-height:1.6;color:#94a3b8;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;

    // 9: Announcement Poster — Vibrant colored header hero + connected crisp white sheet
    case "9":
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:20px!important}}</style></head>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#faf6f0;margin:0;padding:28px 16px;color:#1c1917;">
          <div style="max-width:580px;margin:0 auto;background:#ffffff;border:1px solid #e7e0d6;border-radius:20px;overflow:hidden;box-shadow:0 14px 34px rgba(28,25,23,0.08);">
            <div class="card-pad" style="background:linear-gradient(135deg,${accent} 0%,${accentDark} 100%);background-color:${accentDark};padding:30px 32px;color:#ffffff;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:18px;"><tr>
                <td style="vertical-align:middle;">
                  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                    ${showLogo ? `<td style="padding-right:12px;vertical-align:middle;">${brandVisual({ size: 44, lightBackdrop: true, circle: true })}</td>` : ""}
                    <td style="font-size:14px;font-weight:800;color:#ffffff;">${safeSchool}</td>
                  </tr></table>
                </td>
                <td style="text-align:right;"><span style="display:inline-block;background:rgba(255,255,255,0.2);color:#ffffff;font-size:10px;font-weight:800;padding:4px 10px;border-radius:999px;">${safeModule}</span></td>
              </tr></table>
              <h1 style="font-size:25px;font-weight:800;color:#ffffff;margin:0;line-height:1.25;">${safeTitle}</h1>
            </div>
            <div class="card-pad" style="padding:28px 32px;">
              <div style="font-size:15px;line-height:1.7;color:#44403c;margin:0 0 22px 0;">${bodyHtml}</div>
              ${detailTableHtml}
              ${ctaButton("border-radius:12px;padding:12px 26px;")}
              ${footerHtml ? `<div style="border-top:1px solid #ede6dc;padding-top:16px;margin-top:24px;font-size:12px;line-height:1.6;color:#78716c;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;

    // 10: Timeline Digest — Compact top bar + vertical timeline rail next to message blocks
    case "10":
    default:
      return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>
        <style>@media(max-width:520px){body{padding:10px!important}.card-pad{padding:18px!important}}</style></head>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#f6f4f0;margin:0;padding:28px 16px;color:#1c1917;">
          <div style="max-width:580px;margin:0 auto;background:#ffffff;border:1px solid #e6dfd5;border-radius:16px;overflow:hidden;">
            <div style="padding:16px 28px;border-bottom:1px solid #efe8de;background:#fcfaf7;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;"><tr>
                <td style="vertical-align:middle;">
                  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                    ${showLogo ? `<td style="padding-right:10px;vertical-align:middle;">${brandVisual({ size: 34 })}</td>` : ""}
                    <td style="font-size:13px;font-weight:800;color:#1c1917;">${safeSchool}</td>
                  </tr></table>
                </td>
                <td style="text-align:right;font-size:11px;font-weight:700;color:${accentDark};">${safeModule}</td>
              </tr></table>
            </div>
            <div class="card-pad" style="padding:26px 28px;">
              <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;">
                <tr>
                  <td style="width:20px;vertical-align:top;padding-top:6px;">
                    <div style="width:10px;height:10px;border-radius:999px;background:${accent};"></div>
                    <div style="width:2px;height:80px;background:#e7e0d6;margin:6px auto 0 auto;"></div>
                  </td>
                  <td style="padding-left:12px;vertical-align:top;">
                    <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.7px;color:${accentDark};margin-bottom:4px;">Timeline Activity</div>
                    <h1 style="font-size:21px;font-weight:800;color:#1c1917;margin:0 0 12px 0;line-height:1.3;">${safeTitle}</h1>
                    <div style="background:#faf7f2;border:1px solid #eee6dc;border-radius:12px;padding:16px 18px;font-size:14px;line-height:1.7;color:#44403c;margin:0 0 18px 0;">${bodyHtml}</div>
                  </td>
                </tr>
              </table>
              ${detailTableHtml}
              ${ctaButton()}
              ${footerHtml ? `<div style="border-top:1px solid #efe8de;padding-top:16px;margin-top:22px;font-size:12px;line-height:1.6;color:#78716c;">${footerHtml}</div>` : ""}
            </div>
          </div>
        </body></html>`;
  }
}

export function buildDefaultEditableHtml({
  layoutId = "1",
  branding = defaultEmailBranding,
  hasButton = true,
} = {}) {
  const accent = sanitizeHexColor(branding?.accentColor, defaultEmailBranding.accentColor);
  const accentDark = darkenHex(accent, 0.2);
  const accentSoft = hexTint(accent, 0.12);
  const buttonMarkup = hasButton ? "{{button}}" : "";
  return renderLayoutShell({
    layoutId,
    safeTitle: "{{heading}}",
    bodyHtml: "<p style=\"margin:0 0 14px 0;\">Hello <strong>{{name}}</strong>,</p><p style=\"margin:0;\">{{message}}</p>",
    safeSchool: "{{school}}",
    safeMotto: "{{schoolMotto}}",
    safeModule: "{{module}}",
    detailTableHtml: "",
    fullActionLink: hasButton ? "{{actionUrl}}" : "",
    buttonLabel: buttonMarkup,
    footerHtml: "{{footer}}",
    logoSrc: "{{logoUrl}}",
    showLogo: branding?.showLogo !== false,
    accent,
    accentDark,
    accentSoft,
  }).replace(
    /<img src="\{\{logoUrl\}\}"[^>]*>/g,
    "{{logo}}"
  );
}

// ─── Core Email API ───────────────────────────────────────────────────────────

// Send a transactional email via Nodemailer + AWS SES SMTP.
export async function sendEmail({
  to,
  subject,
  html,
  text,
  from,
  replyTo,
  senderName,
  attachments,
  schoolId,
  event = "notification",
  tracking = {},
}) {
  const sender = cleanEnvValue(from || process.env.EMAIL_FROM);
  if (isPlaceholderEmail(sender)) {
    throw Object.assign(
      new Error("AWS SES sender address missing: set EMAIL_FROM in server/.env"),
      { statusCode: 503 }
    );
  }

  const finalSender = applySenderDisplayName(sender, senderName);
  const cleanReplyTo = cleanEnvValue(replyTo);

  try {
    const submit = (verifiedRecipients) =>
      getTransporter().sendMail({
        from: finalSender,
        to: Array.isArray(verifiedRecipients) && verifiedRecipients.length
          ? verifiedRecipients.join(", ")
          : Array.isArray(to)
            ? to.join(", ")
            : to,
        subject,
        html,
        ...(text ? { text } : {}),
        ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
        ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
      });
    // Registration can precede school provisioning. All tenant mail passes through the quota gate.
    const isPlatformRegistration =
      event === "platform.registration_otp" && !schoolId && !tenantContext.getSchoolId();
    const info = isPlatformRegistration
      ? await submit()
      : await trackSchoolEmail(
          {
            schoolId,
            event,
            to,
            subject,
            sender: finalSender,
            replyTo: cleanReplyTo || undefined,
            sensitiveSubject: event.endsWith("_otp"),
            ...tracking,
          },
          submit
        );

    return { success: true, id: info.messageId };
  } catch (error) {
    console.error("Failed to send email via AWS SES:", error.message);
    throw error;
  }
}

// Sends OTP Verification Email for Super Admin registration.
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

// Sends OTP Verification Email for Student Email Verification.
export async function sendStudentOtpEmail({ to, name = "Student", otp, schoolId, actor = null }) {
  return sendVerificationOtpEmail({ to, name, otp, schoolId, actor, targetType: "student" });
}

// Sends OTP Verification Email for User, Teacher, or Student Email Verification.
export async function sendVerificationOtpEmail({
  to,
  name = "User",
  otp,
  schoolId,
  actor = null,
  targetType = "user",
}) {
  const settings = await getTenantNotificationSettings(schoolId);
  const template = activeEmailTemplate(settings.emailConfiguration, "verification");
  const branding = settings.emailConfiguration?.branding || defaultEmailBranding;
  const cleanType = String(targetType || "user").trim().toLowerCase();
  const label = cleanType === "student" ? "Student" : cleanType === "teacher" ? "Teacher" : "Account";
  const mail = await prepareNotificationEmail({
    template,
    branding,
    schoolName: settings.schoolName,
    schoolLogo: settings.schoolLogo,
    schoolMotto: settings.schoolMotto,
    title: "Verify your email",
    module: `${label} verification`,
    message: `Verify your ${label.toLowerCase()} email address.`,
    values: { name: name || label, otp, minutes: "10" },
  });
  const event =
    cleanType === "student"
      ? "student.verification_otp"
      : cleanType === "teacher"
        ? "teacher.verification_otp"
        : "user.verification_otp";
  const entityType =
    cleanType === "student"
      ? "StudentVerification"
      : cleanType === "teacher"
        ? "TeacherVerification"
        : "UserVerification";
  const effectiveSenderName =
    branding?.senderName ||
    (settings.schoolName ? `${settings.schoolName} · RG Education Solutions` : "RG Education Solutions");
  return sendEmail({
    to,
    ...mail,
    replyTo: branding?.replyTo,
    senderName: effectiveSenderName,
    schoolId,
    event,
    tracking: {
      module: "verification",
      source: "verification",
      templateType: "verification",
      templatePreset: template?.presetId || template?.style,
      templateName: template?.presetName || template?.name,
      layout: template?.layout || template?.style,
      actor,
      entityType,
      entityLabel: name || to,
    },
  });
}

// Sends a branded, mobile-responsive security OTP email for forgot-password, login 2FA, or 2FA settings changes.
export async function sendAuthOtpEmail({
  to,
  name = "User",
  otp,
  schoolId,
  purpose = "forgot_password",
  action = "",
  actor = null,
  expiryMinutes = 10,
}) {
  const settings = await getTenantNotificationSettings(schoolId);
  const branding = {
    ...defaultEmailBranding,
    ...(settings.emailConfiguration?.branding || {}),
  };
  const accent = sanitizeHexColor(branding.accentColor, defaultEmailBranding.accentColor);
  const accentDark = darkenHex(accent, 0.22);
  const accentSoft = hexTint(accent, 0.12);
  const schoolName = settings.schoolName || "RGES";
  const safeSchool = escapeHtml(schoolName);
  const safeMotto = escapeHtml(settings.schoolMotto || "");
  const safeName = escapeHtml(name || "User");
  const safeOtp = escapeHtml(String(otp || "").trim());
  const mins = Number(expiryMinutes) || 10;

  const logoResult =
    branding.showLogo !== false
      ? await resolveEmailLogo({ schoolLogo: settings.schoolLogo, forPreview: false })
      : { src: "", attachment: null, hasLogo: false };

  const copyMap = {
    forgot_password: {
      event: "auth.forgot_password_otp",
      entityType: "PasswordResetOtp",
      badge: "PASSWORD RESET OTP",
      subject: `Password Reset Verification Code · ${schoolName}`,
      heading: "Reset your account password",
      intro: `Hello <strong>${safeName}</strong>, we received a request to reset the password for your <strong>${safeSchool}</strong> account.`,
      instruction:
        "Enter the 6-digit verification code below to verify your identity and set a new password:",
      warning:
        "If you did not request a password reset, ignore this email — your current password will remain unchanged.",
    },
    login_2fa: {
      event: "auth.login_2fa_otp",
      entityType: "LoginTwoFactorOtp",
      badge: "2FA LOGIN VERIFICATION",
      subject: `Two-Factor Login Verification Code · ${schoolName}`,
      heading: "Verify your sign-in",
      intro: `Hello <strong>${safeName}</strong>, a sign-in attempt for your <strong>${safeSchool}</strong> account requires two-factor verification.`,
      instruction: "Use this 6-digit security code to complete signing in:",
      warning:
        "If you did not attempt to sign in, change your password immediately and contact your school administrator.",
    },
    toggle_2fa: {
      event: "auth.two_factor_setup_otp",
      entityType: "TwoFactorSetupOtp",
      badge: action === "disable" ? "DISABLE 2FA OTP" : "ENABLE 2FA OTP",
      subject: `Two-Factor Authentication Verification Code · ${schoolName}`,
      heading:
        action === "disable"
          ? "Confirm disabling Two-Factor Auth"
          : "Confirm enabling Two-Factor Auth",
      intro: `Hello <strong>${safeName}</strong>, you requested to ${action === "disable" ? "disable" : "enable"} email two-factor authentication on your <strong>${safeSchool}</strong> account.`,
      instruction: "Enter this 6-digit verification code in Security Settings to confirm:",
      warning:
        "If you did not make this settings change, secure your account immediately and notify your administrator.",
    },
    change_email: {
      event: "auth.email_change_otp",
      entityType: "SuperAdminEmailChangeOtp",
      badge: "VERIFY NEW EMAIL",
      subject: `Verify Your New Super Admin Email · ${schoolName}`,
      heading: "Confirm your new email address",
      intro: `Hello <strong>${safeName}</strong>, you requested to update the Super Admin email for your <strong>${safeSchool}</strong> account to this address.`,
      instruction:
        "Enter this 6-digit verification code in Two-Factor & Security Settings to complete the email update:",
      warning:
        "If you did not initiate this Super Admin email change, do not share this code and immediately reset your password.",
    },
  };

  const copy = copyMap[purpose] || copyMap.forgot_password;
  const logoHtml =
    branding.showLogo !== false
      ? renderBrandMark({
          logoSrc: logoResult.src,
          schoolName,
          accent,
          accentDark,
          size: 42,
        })
      : "";

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(copy.subject)}</title>
  <style>
    @media (max-width: 520px) {
      body { padding: 12px !important; }
      .card-pad { padding: 22px 18px !important; }
      .otp-digits { font-size: 28px !important; letter-spacing: 6px !important; }
    }
  </style>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#faf7f2;margin:0;padding:28px 16px;color:#1c1917;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e7e0d6;border-top:6px solid ${accent};border-radius:16px;overflow:hidden;box-shadow:0 8px 28px rgba(28,25,23,0.08);">
    <div class="card-pad" style="padding:28px 32px;">
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:22px;">
        <tr>
          <td style="vertical-align:middle;">
            <table role="presentation" cellpadding="0" cellspacing="0"><tr>
              ${logoHtml ? `<td style="padding-right:12px;vertical-align:middle;">${logoHtml}</td>` : ""}
              <td style="vertical-align:middle;">
                <div style="font-size:14px;font-weight:800;color:#1c1917;line-height:1.25;">${safeSchool}</div>
                ${safeMotto ? `<div style="font-size:11px;color:#78716c;margin-top:2px;">${safeMotto}</div>` : ""}
              </td>
            </tr></table>
          </td>
          <td style="text-align:right;vertical-align:middle;">
            <span style="display:inline-block;background:${accentSoft};color:${accentDark};border:1px solid ${accent};font-weight:800;font-size:10px;padding:4px 10px;border-radius:999px;letter-spacing:0.5px;">${escapeHtml(copy.badge)}</span>
          </td>
        </tr>
      </table>

      <h1 style="font-size:21px;font-weight:800;color:#1c1917;margin:0 0 12px 0;line-height:1.3;">${escapeHtml(copy.heading)}</h1>
      <p style="font-size:14px;line-height:1.65;color:#44403c;margin:0 0 10px 0;">${copy.intro}</p>
      <p style="font-size:14px;line-height:1.65;color:#44403c;margin:0 0 20px 0;">${escapeHtml(copy.instruction)}</p>

      <div style="background:#faf7f2;border:1.5px dashed ${accent};border-radius:14px;padding:20px 16px;text-align:center;margin:0 0 22px 0;">
        <div class="otp-digits" style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:34px;font-weight:800;letter-spacing:8px;color:${accentDark};line-height:1.2;">${safeOtp}</div>
        <div style="font-size:12px;font-weight:600;color:#78716c;margin-top:10px;">Expires in ${mins} minutes · Do not share this code with anyone</div>
      </div>

      <div style="background:#fff7ed;border-left:4px solid ${accent};border-radius:8px;padding:12px 14px;font-size:12px;line-height:1.6;color:#57534e;margin:0 0 18px 0;">
        <strong style="color:#1c1917;">Security Notice:</strong> ${escapeHtml(copy.warning)}
      </div>

      <div style="border-top:1px solid #ede6dc;padding-top:16px;margin-top:20px;font-size:11px;line-height:1.6;color:#78716c;">
        ${branding.globalFooter ? `${escapeHtml(branding.globalFooter)}<br>` : ""}Sent securely by ${safeSchool} via RGES Authentication Service.
      </div>
    </div>
  </div>
</body>
</html>`;

  const text = [
    `${schoolName} — ${copy.heading}`,
    "",
    `Hello ${name || "User"},`,
    copy.instruction,
    "",
    `Verification Code: ${String(otp || "").trim()}`,
    `Expires in ${mins} minutes. Never share this code with anyone.`,
    "",
    copy.warning,
  ].join("\n");

  return sendEmail({
    to,
    subject: copy.subject.replace(/[\r\n]+/g, " "),
    html,
    text,
    attachments: logoResult.attachment ? [logoResult.attachment] : [],
    replyTo: branding.replyTo,
    senderName: branding.senderName || schoolName,
    schoolId,
    event: copy.event,
    tracking: {
      module: "security",
      source: "verification",
      templateType: "security",
      actor,
      entityType: copy.entityType,
      entityLabel: name || to,
    },
  });
}

// Sends a security confirmation notice after a user completes a password reset via OTP.
export async function sendPasswordResetCompletedEmail({
  to,
  name = "User",
  schoolId,
  actor = null,
}) {
  if (!to || !isEmailConfigured()) return { success: false, skipped: true };
  const settings = await getTenantNotificationSettings(schoolId);
  const template = activeEmailTemplate(settings.emailConfiguration, "security");
  const branding = settings.emailConfiguration?.branding || defaultEmailBranding;
  return sendNotificationEmail({
    to,
    schoolId,
    schoolLogo: settings.schoolLogo,
    branding,
    template,
    title: "Password Reset Completed",
    module: "security",
    priority: "high",
    actionUrl: "/settings/password-security",
    event: "security.password_changed",
    values: { name },
    message:
      "Your RGES account password was just reset via Email OTP verification. All previous sessions have been signed out. If you did not perform this reset, contact your school administrator immediately.",
    details: [
      { label: "Account", value: name || to },
      { label: "Verification", value: "Email OTP Confirmed" },
      { label: "Time", value: new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) },
    ],
    tracking: {
      module: "security",
      source: "automated",
      actor,
      entityType: "SecurityAlert",
      entityLabel: name || to,
    },
  });
}

export const isEmailConfigured = () => getMissingEmailEnvKeys().length === 0;

function interpolateCustomHtml(rawHtml, tokensMap, escapeKeys) {
  return String(rawHtml || "").replace(/\{\{(\w+)\}\}/g, (_, key) => {
    const value = tokensMap[key];
    if (value === undefined || value === null) return "";
    return escapeKeys.has(key) ? escapeHtml(String(value)) : String(value);
  });
}

// Renders a modular ERP notification email synchronously when `logoSrc` is already resolved.
export function renderNotificationEmail({
  template,
  branding = defaultEmailBranding,
  values = {},
  schoolName = "RGES",
  schoolMotto = "",
  logoSrc = "",
  title,
  message,
  module = "general",
  priority = "normal",
  actionUrl = "",
  details = [],
  detailsLayout = "table",
}) {
  const senderName = schoolName || "RGES";
  const resolvedBranding = { ...defaultEmailBranding, ...branding };
  const mergedTemplate = { ...template };
  if (!mergedTemplate.footer && resolvedBranding.globalFooter) {
    mergedTemplate.footer = resolvedBranding.globalFooter;
  }

  const content = fillEmailTemplate(mergedTemplate, {
    name: "School community",
    ...values,
    school: senderName,
    title,
    message,
    module,
  });

  const safeTitle = escapeHtml(content.heading);
  const safeSchool = escapeHtml(senderName);
  const safeMotto = escapeHtml(schoolMotto || "");
  const safeModule = escapeHtml(String(module || "general").toUpperCase());
  const accent = sanitizeHexColor(resolvedBranding.accentColor, defaultEmailBranding.accentColor);
  const accentDark = darkenHex(accent, 0.2);
  const accentSoft = hexTint(accent, 0.12);
  const showLogo = resolvedBranding.showLogo !== false;

  const fullActionLink = resolveClientActionUrl(actionUrl);

  let safeMessage = escapeHtml(content.body).replace(/\r?\n/g, "<br>");
  const code = String(values.otp || "");
  if (/^\d{6}$/.test(code)) {
    safeMessage = safeMessage
      .split(code)
      .join(
        `<strong style="display:inline-block;letter-spacing:3px;padding:3px 10px;border-radius:6px;background:${accentSoft};color:${accentDark};border:1px solid ${accent};">${code}</strong>`
      );
  }

  const layoutId = String(content.layout || template?.style || "1");
  const isDark = layoutId === "4";
  const isStriped = layoutId === "7";
  const detailTableHtml = buildDetailTableHtml({
    details,
    dark: isDark,
    striped: isStriped,
    compact: detailsLayout === "compact",
    borderColor: isDark ? "#3f3f46" : "#e7e0d6",
  });

  const logoTag = showLogo
    ? renderBrandMark({
        logoSrc,
        schoolName: senderName,
        accent,
        accentDark,
        size: 42,
        lightBackdrop: isDark,
      })
    : "";

  const htmlMode = content.htmlMode || "structured";
  const rawCustomHtml = sanitizeEmailHtml(content.htmlContent || "").trim();

  const tokenValues = {
    school: senderName,
    schoolMotto: schoolMotto || "",
    title: title || content.heading || "",
    heading: content.heading || "",
    message: escapeHtml(String(message || content.body || "")).replace(/\r?\n/g, "<br>"),
    module: String(module || "general"),
    name: values.name || "School community",
    otp: values.otp || "",
    minutes: values.minutes || "10",
    actionUrl: fullActionLink || "#",
    button:
      fullActionLink && content.button
        ? `<a href="${escapeHtml(fullActionLink)}" style="display:inline-block;background:${accentDark};color:#ffffff;text-decoration:none;font-weight:700;font-size:13px;padding:11px 22px;border-radius:10px;">${escapeHtml(content.button)}</a>`
        : "",
    footer: escapeHtml(content.footer || "").replace(/\r?\n/g, "<br>"),
    logo: logoTag,
    logoUrl: showLogo ? escapeHtml(logoSrc || "") : "",
    year: String(new Date().getFullYear()),
  };

  const escapeKeys = new Set([
    "school",
    "schoolMotto",
    "title",
    "heading",
    "module",
    "name",
    "otp",
    "minutes",
    "actionUrl",
  ]);

  let html = "";
  if (htmlMode === "full" && rawCustomHtml) {
    html = interpolateCustomHtml(rawCustomHtml, tokenValues, escapeKeys);
  } else {
    const bodyHtml =
      htmlMode === "body" && rawCustomHtml
        ? interpolateCustomHtml(rawCustomHtml, tokenValues, escapeKeys)
        : safeMessage;
    const footerHtml = content.footer
      ? escapeHtml(content.footer).replace(/\r?\n/g, "<br>")
      : "";
    html = renderLayoutShell({
      layoutId,
      safeTitle,
      bodyHtml,
      safeSchool,
      safeMotto,
      safeModule,
      detailTableHtml,
      fullActionLink,
      buttonLabel: content.button,
      footerHtml,
      logoSrc,
      showLogo,
      accent,
      accentDark,
      accentSoft,
    });
  }

  const detailText = (Array.isArray(details) ? details : [])
    .filter((d) => d?.label && d.value != null && d.value !== "")
    .map((d) => `${d.label}: ${d.value}`)
    .join("\n");
  const plainCustom =
    htmlMode !== "structured" && rawCustomHtml
      ? interpolateCustomHtml(rawCustomHtml, {
          ...tokenValues,
          message: String(message || content.body || ""),
          button: content.button || "",
          footer: content.footer || "",
          logo: "",
          logoUrl: "",
        }, new Set())
          .replace(/<style[\s\S]*?<\/style>/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
      : "";

  const text = [
    content.heading,
    plainCustom || content.body,
    detailText,
    fullActionLink && content.button && `${content.button}: ${fullActionLink}`,
    content.footer,
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    subject: content.subject.replace(/[\r\n]+/g, " "),
    html,
    text,
    previewText: String(plainCustom || content.body || "").slice(0, 220),
  };
}

// Resolves the school's logo (for preview data URI or SMTP CID attachment) and renders the email.
export async function prepareNotificationEmail({
  schoolLogo = "",
  forPreview = false,
  branding = defaultEmailBranding,
  ...options
}) {
  const resolvedBranding = { ...defaultEmailBranding, ...branding };
  const logoResult =
    resolvedBranding.showLogo !== false
      ? await resolveEmailLogo({ schoolLogo, forPreview })
      : { src: "", attachment: null, hasLogo: false };
  const rendered = renderNotificationEmail({
    ...options,
    branding: resolvedBranding,
    logoSrc: logoResult.src,
  });
  return {
    ...rendered,
    hasLogo: logoResult.hasLogo,
    logoPreviewSrc: forPreview ? logoResult.src : "",
    attachments: logoResult.attachment ? [logoResult.attachment] : [],
  };
}

export async function sendNotificationEmail({
  to,
  schoolId,
  schoolName = "",
  event,
  schoolLogo = "",
  branding,
  tracking = {},
  ...notification
}) {
  if (!to || !isEmailConfigured()) return { success: false, skipped: true };
  const mail = await prepareNotificationEmail({
    ...notification,
    schoolName,
    schoolLogo,
    branding,
    forPreview: false,
  });
  const effectiveSenderName =
    branding?.senderName ||
    (schoolName ? `${schoolName} · RG Education Solutions` : "RG Education Solutions");
  return sendEmail({
    to,
    schoolId,
    event,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    attachments: mail.attachments,
    replyTo: branding?.replyTo,
    senderName: effectiveSenderName,
    tracking: {
      ...tracking,
      previewText: mail.previewText,
    },
  });
}
