import mongoose from "mongoose";
import { StickerRequest } from "../models/stickerRequest.model.js";
import {
  OPEN_STICKER_REQUEST_MESSAGE,
  parseStickerRequestBody,
} from "../utils/stickerRequest.js";

function isDuplicateKey(error) {
  return error?.code === 11000;
}

export function buildCreateStickerRequest(StickerRequestModel = StickerRequest) {
  return async function createStickerRequest(req, res) {
    const userId = req.userID;
    if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const parsed = parseStickerRequestBody(req.body || {});
    if (!parsed.ok) {
      return res.status(400).json({
        success: false,
        message: parsed.message,
      });
    }

    try {
      const openRequest = await StickerRequestModel.findOne({
        userId,
        status: "received",
      });
      if (openRequest) {
        return res.status(409).json({
          success: false,
          message: OPEN_STICKER_REQUEST_MESSAGE,
        });
      }

      const saved = await StickerRequestModel.create({
        userId,
        ...parsed.fields,
        status: "received",
      });

      return res.status(201).json({
        success: true,
        data: {
          _id: String(saved._id),
          status: saved.status,
        },
      });
    } catch (error) {
      if (isDuplicateKey(error)) {
        return res.status(409).json({
          success: false,
          message: OPEN_STICKER_REQUEST_MESSAGE,
        });
      }
      if (error?.name === "ValidationError") {
        return res.status(400).json({
          success: false,
          message: error.message,
        });
      }
      console.error("Sticker request error:", error);
      return res.status(500).json({
        success: false,
        message: "Error saving sticker request",
      });
    }
  };
}

export const createStickerRequest = buildCreateStickerRequest();
