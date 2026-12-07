import mongoose from "mongoose";

const kitSyncJobSchema = new mongoose.Schema(
  {
    userId: { type: String, default: "" },
    action: { type: String, required: true },
    email: { type: String, default: "" },
    previousEmail: { type: String, default: "" },
    deleted: { type: Boolean, default: false },
    attempts: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ["pending", "done", "dead"],
      default: "pending",
    },
    lastError: { type: String, default: "" },
    nextAttemptAt: { type: Date, default: () => new Date() },
  },
  { timestamps: true, collection: "kitSyncJobs" }
);

kitSyncJobSchema.index({ status: 1, nextAttemptAt: 1 });

const kitBackfillCursorSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    lastUserId: { type: String, default: "" },
    updatedAt: { type: Date },
  },
  { collection: "kitBackfillCursors" }
);

export const KitSyncJob =
  mongoose.models.KitSyncJob || mongoose.model("KitSyncJob", kitSyncJobSchema);

export const KitBackfillCursor =
  mongoose.models.KitBackfillCursor ||
  mongoose.model("KitBackfillCursor", kitBackfillCursorSchema);
