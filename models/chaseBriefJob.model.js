import mongoose from 'mongoose';

const { Schema } = mongoose;
const schema = new Schema({
  _id: String,
  owner: { type: String, required: true },
  leaseUntil: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  result: {
    _id: false,
    reason: String,
    choices: {
      type: [{ _id: false, factId: String, phraseId: String, text: String }],
      default: undefined,
    },
  },
}, { collection: 'chaseBriefJobs' });

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const ChaseBriefJob = mongoose.model('ChaseBriefJob', schema);

export const chaseBriefJobStore = {
  read(key, now) {
    return ChaseBriefJob.findOne({ _id: key, expiresAt: { $gt: now } }).maxTimeMS(1000).lean();
  },
  async claim(key, row, now) {
    try {
      await ChaseBriefJob.updateOne({
        _id: key,
        $or: [{ expiresAt: { $lte: now } }, { result: { $exists: false }, leaseUntil: { $lte: now } }],
      }, { $set: row, $unset: { result: 1 } }, { upsert: true, maxTimeMS: 1000 });
      return true;
    } catch (error) {
      if (error.code === 11000) return false;
      throw error;
    }
  },
  async finish(key, owner, result, now) {
    const write = await ChaseBriefJob.updateOne({
      _id: key, owner, leaseUntil: { $gt: now }, expiresAt: { $gt: now },
    }, { $set: { result } }, { maxTimeMS: 1000 });
    return write.modifiedCount === 1;
  },
};
