import mongoose from 'mongoose';
import { User } from './users.model.js';

const sessionSchema = new mongoose.Schema({
  _id: String,
  expiresAt: { type: Date, required: true },
  airport: String,
}, { versionKey: false });
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const ChaseSession = mongoose.model('ChaseSession', sessionSchema, 'chaseSessions');

export const chaseVisitorStore = {
  async createSession(digest, expiresAt) {
    await ChaseSession.create({ _id: digest, expiresAt });
  },
  findSession(digest, now) {
    return ChaseSession.findOne({ _id: digest, expiresAt: { $gt: now } })
      .select('airport expiresAt -_id').maxTimeMS(1000).lean();
  },
  async updateSession(digest, now, airport) {
    const result = await ChaseSession.updateOne({ _id: digest, expiresAt: { $gt: now } },
      { $set: { airport } }, { maxTimeMS: 1000 });
    return result.matchedCount === 1;
  },
  async findPreferences(userId) {
    const user = await User.findById(userId).select('tripPreferences -_id').maxTimeMS(1000).lean();
    return user ? user.tripPreferences ?? {} : null;
  },
  async updatePreferences(userId, preferences) {
    const result = await User.updateOne({ _id: userId }, { $set: { tripPreferences: preferences } },
      { maxTimeMS: 1000, runValidators: true });
    return result.matchedCount === 1;
  },
};
