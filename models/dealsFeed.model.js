import mongoose from "mongoose";

const dealsFeedSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: "current" },
    feed: { type: mongoose.Schema.Types.Mixed, required: true },
    storedAt: { type: Date, required: true },
  },
  { collection: "dealsFeeds" }
);

export const DealsFeed =
  mongoose.models.DealsFeed || mongoose.model("DealsFeed", dealsFeedSchema);

export async function readDealsFeed() {
  return DealsFeed.findOne({ key: "current" }).lean();
}

export async function replaceDealsFeed(feed, storedAt = new Date()) {
  return DealsFeed.findOneAndUpdate(
    { key: "current" },
    { key: "current", feed, storedAt },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
}
