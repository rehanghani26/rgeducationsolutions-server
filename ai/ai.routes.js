import { requireRoleAccess } from "../middleware/rbac.js";
// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";

// 8. Other internal modules (Controllers)
import { chatController, healthController } from "./ai.controller.js";

// File: ai.routes.js
// Express router for AI endpoints. Protected by JWT auth middleware.

const router = express.Router();

// GET /api/v1/ai/health
// AI health check & active provider status.
router.get("/health", protect, requireRoleAccess("ai-mode"), healthController);

// POST /api/v1/ai/chat
// Main AI chat endpoint with function calling.
router.post("/chat", protect, requireRoleAccess("ai-mode"), chatController);

export default router;
