import express from "express";
import { createStickerRequest } from "../controllers/stickerRequest.controller.js";
import { verifyToken } from "../middleware/authMiddleware.js";

const stickerRequestRouter = express.Router();

/**
 * @swagger
 * tags:
 *   name: StickerRequests
 *   description: Ski-pole sticker shipping requests
 */

/**
 * @swagger
 * /api/sticker-requests:
 *   post:
 *     tags: [StickerRequests]
 *     summary: Create a ski-pole sticker request
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - fullName
 *               - streetAddress
 *               - city
 *               - state
 *               - postalCode
 *               - country
 *             properties:
 *               fullName:
 *                 type: string
 *               streetAddress:
 *                 type: string
 *               aptUnit:
 *                 type: string
 *               city:
 *                 type: string
 *               state:
 *                 type: string
 *               postalCode:
 *                 type: string
 *               country:
 *                 type: string
 *               homeResort:
 *                 type: string
 *               socialHandle:
 *                 type: string
 *               utm_source:
 *                 type: string
 *               utm_medium:
 *                 type: string
 *               utm_campaign:
 *                 type: string
 *               source:
 *                 type: string
 *     responses:
 *       201:
 *         description: Sticker request saved
 *       400:
 *         description: Validation error
 *       401:
 *         description: Missing or malformed token
 *       409:
 *         description: User already has an open sticker request
 */
stickerRequestRouter.post("/", verifyToken, createStickerRequest);

export default stickerRequestRouter;
