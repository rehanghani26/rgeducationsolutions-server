// 6. Services
import { processAiChat } from "./ai.service.js";
import { getFallbackProvider, getProvider, getProviderByName } from "./providers/index.js";
import { checkAiQuota } from "../services/platformUsageService.js";

// 7. Utilities
import { sendBadRequest } from "../utils/responseUtil.js";

/**
 * @file ai.controller.js
 * @description Controller for AI conversational assistant and health diagnostics.
 */

const MAX_MESSAGE_LENGTH = 4000;
const MAX_HISTORY_LENGTH = 40;

/**
 * GET /api/v1/ai/health
 * Returns provider status and health.
 *
 * @param {import('express').Request} req - Express request
 * @param {import('express').Response} res - Express response
 */
export async function healthController(req, res) {
  try {
    const preferred = req.schoolAccess?.aiSettings?.provider;
    let provider;
    try {
      provider = preferred && preferred !== "auto" ? getProviderByName(preferred) : getProvider();
    } catch {
      provider = getProvider();
    }
    const fallback = getFallbackProvider();
    return res.json({
      success: true,
      status: "ready",
      provider: provider.name,
      fallback: fallback ? fallback.name : null,
      aiSettings: req.schoolAccess?.aiSettings || null,
    });
  } catch (error) {
    return res.status(503).json({
      success: false,
      status: "degraded",
      error: error.message,
    });
  }
}

/**
 * POST /api/v1/ai/chat
 * Handles AI chat conversation with tool execution and provider fallback.
 *
 * @param {import('express').Request} req - Express request
 * @param {import('express').Response} res - Express response
 */
export async function chatController(req, res) {
  try {
    const { message, conversationHistory } = req.body;

    // ── Input validation ──────────────────────────────────────────────────────
    if (!message || typeof message !== "string" || !message.trim()) {
      return sendBadRequest(
        res,
        'The "message" field is required and must be a non-empty string.'
      );
    }

    if (message.length > MAX_MESSAGE_LENGTH) {
      return sendBadRequest(
        res,
        `Message is too long. Maximum is ${MAX_MESSAGE_LENGTH} characters.`
      );
    }

    // Validate and cap conversation history
    let history = [];
    if (Array.isArray(conversationHistory)) {
      history = conversationHistory
        .slice(-MAX_HISTORY_LENGTH)
        .filter(
          (m) =>
            m &&
            typeof m === "object" &&
            typeof m.content === "string" &&
            ["user", "assistant", "model"].includes(m.role)
        )
        .map((m) => ({
          role: m.role,
          content: m.content.slice(0, 2000), // cap individual message length
        }));
    }

    const quota = await checkAiQuota(req.schoolId, req.schoolAccess);
    if (!quota.allowed) {
      req.usageBlockedReason = "ai_quota";
      return res.status(429).json({
        success: false,
        code: quota.code,
        message: quota.message,
        reply: quota.message,
      });
    }

    // ── Call AI Service ───────────────────────────────────────────────────────
    const result = await processAiChat({
      userMessage: message.trim(),
      conversationHistory: history,
      user: req.user,
      roleAccess: req.roleAccess,
      schoolId: req.schoolId,
      academicSessionId: req.academicSessionId,
      aiSettings: req.schoolAccess?.aiSettings,
      ip: req.ip,
    });

    // ── Respond ───────────────────────────────────────────────────────────────
    return res.json({
      success: true,
      reply: result.reply,
      toolCalls: result.toolCalls,
    });
  } catch (error) {
    console.error(
      "[AI Controller] ── FULL ERROR ──────────────────────────────"
    );
    console.error("[AI Controller] Message:", error.message);
    console.error("[AI Controller] Status:", error.status);
    console.error("[AI Controller] Stack:", error.stack);
    console.error(
      "[AI Controller] ────────────────────────────────────────────"
    );

    // ── Provider-specific friendly errors ─────────────────────────────────────
    const isDev = process.env.NODE_ENV !== "production";
    let userMessage = isDev
      ? `AI Assistant Notice: ${error.message}`
      : "The AI assistant is temporarily busy or unavailable. Please try again.";

    const msg = error.message || "";

    if (
      msg.includes("API Key not valid") ||
      msg.includes("Invalid API key") ||
      msg.includes("API_KEY_INVALID") ||
      msg.includes("PERMISSION_DENIED") ||
      (msg.includes("API key") && (msg.includes("invalid") || msg.includes("expired")))
    ) {
      userMessage =
        "AI provider API key is invalid or expired. Please update the API key in the server .env file.";
    } else if (
      msg.includes("rate limit") ||
      msg.toLowerCase().includes("quota") ||
      msg.includes("429")
    ) {
      userMessage =
        "AI rate limit reached. Please wait a moment and try again.";
    } else if (
      msg.includes("timeout") ||
      msg.includes("ETIMEDOUT") ||
      msg.includes("ECONNRESET")
    ) {
      userMessage = "The AI request timed out. Please try again.";
    } else if (msg.includes("unavailable") || msg.includes("503") || msg.includes("410")) {
      userMessage =
        msg.length < 300 ? msg : "AI service is temporarily unavailable. Please try again.";
    } else if (msg.includes("is not set")) {
      userMessage = `AI configuration error: ${msg}`;
    }

    // Always respond with HTTP 200 so the chat interface displays the assistant bubble gracefully
    // and never crashes the whole ERP into an offline maintenance screen!
    return res.status(200).json({
      success: false,
      reply: userMessage,
      message: userMessage,
      toolCalls: [],
      isError: true,
    });
  }
}
