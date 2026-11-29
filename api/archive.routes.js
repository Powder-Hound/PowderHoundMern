import express from "express";
import { getObsArchive } from "../controllers/archive.controller.js";
import { requireAdminCrm } from "../middleware/adminMiddleware.js";
import { verifyToken } from "../middleware/authMiddleware.js";

const archiveRouter = express.Router();

/**
 * @swagger
 * /api/archive/obs:
 *   get:
 *     tags: [Weather]
 *     summary: Admin-only daily SNOTEL/SCAN observations for one resort
 *     parameters:
 *       - name: resortId
 *         in: query
 *         required: true
 *         schema:
 *           type: string
 *       - name: from
 *         in: query
 *         schema:
 *           type: string
 *           example: "2026-11-05"
 *       - name: to
 *         in: query
 *         schema:
 *           type: string
 *           example: "2026-11-28"
 */
archiveRouter.get("/obs", verifyToken, requireAdminCrm, getObsArchive);

export default archiveRouter;
