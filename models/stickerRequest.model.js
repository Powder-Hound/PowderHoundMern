import mongoose from "mongoose";

const stickerRequestSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    fullName: {
      type: String,
      required: true,
      trim: true,
    },
    streetAddress: {
      type: String,
      required: true,
      trim: true,
    },
    aptUnit: {
      type: String,
      required: false,
      default: "",
      trim: true,
    },
    city: {
      type: String,
      required: true,
      trim: true,
    },
    state: {
      type: String,
      required: true,
      trim: true,
    },
    postalCode: {
      type: String,
      required: true,
      trim: true,
    },
    country: {
      type: String,
      required: true,
      trim: true,
    },
    homeResort: {
      type: String,
      required: false,
      default: "",
      trim: true,
    },
    socialHandle: {
      type: String,
      required: false,
      default: "",
      trim: true,
    },
    utm_source: {
      type: String,
      required: false,
      default: "",
      trim: true,
    },
    utm_medium: {
      type: String,
      required: false,
      default: "",
      trim: true,
    },
    utm_campaign: {
      type: String,
      required: false,
      default: "",
      trim: true,
    },
    source: {
      type: String,
      required: false,
      default: "pole_sticker",
      trim: true,
    },
    status: {
      type: String,
      enum: ["received", "shipped", "canceled"],
      default: "received",
    },
  },
  {
    timestamps: true,
  }
);

// One open request per signed-in user. Shipped or canceled rows do not block a later request.
stickerRequestSchema.index(
  { userId: 1 },
  {
    unique: true,
    name: "one_open_sticker_request_per_user",
    partialFilterExpression: { status: "received" },
  }
);

export const StickerRequest = mongoose.model(
  "StickerRequest",
  stickerRequestSchema,
  "stickerRequests"
);
