import mongoose from "mongoose";

// One active block per canonical destination, independent of account lifetime.
const schema = new mongoose.Schema({
  _id: String,
  smsOptedOutAt: Date,
  smsOptOutSource: String,
  smsOptOutKeyword: String,
  smsOptOutErrorCode: Number,
});

export const SmsSuppression = mongoose.model("SmsSuppression", schema, "smsSuppressions");
