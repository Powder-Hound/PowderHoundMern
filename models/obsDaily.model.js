import mongoose from "mongoose";

const { Schema } = mongoose;

const obsDailySchema = new Schema(
  {
    resortId: { type: Schema.Types.ObjectId, ref: "Resort", required: true },
    source: { type: String, required: true },
    triplet: { type: String, required: true },
    date: { type: String, required: true },
    snwdIn: { type: Number, default: null },
    wteqIn: { type: Number, default: null },
    newSnowIn: { type: Number, default: null, min: 0 },
    method: {
      type: String,
      enum: ["snwd_delta", "swe_x10"],
      required: true,
    },
    match: {
      type: String,
      enum: ["good", "moderate", "weak"],
      required: true,
    },
    flags: { type: [String], default: [] },
    fetchedAt: { type: Date, required: true },
  },
  {
    timestamps: true,
    collection: "obsDaily",
  }
);

obsDailySchema.index({ resortId: 1, source: 1, date: 1 }, { unique: true });

export const ObsDaily = mongoose.model("ObsDaily", obsDailySchema);

export default ObsDaily;
