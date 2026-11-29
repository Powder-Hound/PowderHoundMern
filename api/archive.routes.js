import express from "express";
import { getForecastArchive } from "../controllers/archive.controller.js";
import { requireAdminCrm } from "../middleware/adminMiddleware.js";
import { verifyToken } from "../middleware/authMiddleware.js";

const archiveRouter = express.Router();

/**
 * @swagger
 * /api/archive/forecast:
 *   get:
 *     tags: [Weather]
 *     summary: Admin-only forecast vintages for one resort and target-date range
 *     parameters:
 *       - name: resortId
 *         in: query
 *         required: true
 *         schema:
 *           type: string
 *       - name: from
 *         in: query
 *         required: true
 *         schema:
 *           type: string
 *           example: "2026-11-01"
 *       - name: to
 *         in: query
 *         required: true
 *         schema:
 *           type: string
 *           example: "2026-11-30"
 *     responses:
 *       200:
 *         description: Append-only snapshots in the range
 *       401:
 *         description: Missing token
 *       403:
 *         description: Not an allow-listed admin
 */
archiveRouter.get(
  "/forecast",
  verifyToken,
  requireAdminCrm,
  getForecastArchive
);

export default archiveRouter;
