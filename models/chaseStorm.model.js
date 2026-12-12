import mongoose from 'mongoose';

const { Schema } = mongoose;

const chaseStormSchema = new Schema({
  schemaVersion: { type: Number, required: true, enum: [1] },
  stormKey: { type: String, required: true },
  stormRevision: { type: String, required: true },
  resortSlug: { type: String, required: true },
  targetDates: {
    start: { type: String, required: true },
    end: { type: String, required: true },
    peak: { type: String, default: null },
  },
  timezone: { type: String, required: true },
  forecastIssuedAt: { type: String, default: null },
  forecastCheckedAt: { type: String, default: null },
  evidence: {
    peakInches: { type: Number, required: true },
    totalInches: { type: Number, required: true },
    stormRole: { type: String, enum: ['new', 'checkpoint', 'upgrade', 'monitoring', null], default: null },
  },
  dailyWind: {
    type: [{
      _id: false,
      date: String,
      windKph: Number,
      gustKph: Number,
      windDir: Number,
      point: { lat: Number, lon: Number, elevM: Number },
    }],
    default: undefined,
  },
  refDigest: { type: String, required: true, select: false },
  expiresAt: { type: Date, required: true },
  observedAt: { type: Date, required: true },
}, { collection: 'chaseStorms' });

chaseStormSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
chaseStormSchema.index({ stormKey: 1, stormRevision: 1 }, { unique: true });
chaseStormSchema.index({ refDigest: 1 }, { unique: true });
chaseStormSchema.index({ stormKey: 1, observedAt: -1, _id: -1 });
chaseStormSchema.index({ resortSlug: 1, stormKey: 1, observedAt: -1, _id: -1 });

export const ChaseStorm = mongoose.model('ChaseStorm', chaseStormSchema);
const newest = { observedAt: -1, _id: -1 };

export const chaseStormStore = {
  async upsert(row) {
    const key = { stormKey: row.stormKey, stormRevision: row.stormRevision };
    try {
      const result = await ChaseStorm.updateOne(key, { $setOnInsert: row }, { upsert: true });
      if (result.upsertedCount === 1) return true;
    } catch (error) {
      // Concurrent upserts for the same storm and revision share one winner.
      if (error.code !== 11000 || !error.keyPattern?.stormRevision) throw error;
    }
    if (row.forecastIssuedAt || row.forecastCheckedAt) {
      const { observedAt, forecastIssuedAt, forecastCheckedAt } = row;
      await ChaseStorm.updateOne({ ...key, observedAt: { $lt: observedAt } },
        { $set: { observedAt, forecastIssuedAt, forecastCheckedAt } });
      if (forecastCheckedAt) {
        await ChaseStorm.updateOne({ ...key, observedAt, forecastCheckedAt: { $lt: forecastCheckedAt } },
          { $set: { forecastCheckedAt } });
      }
    }
    return false;
  },

  findByDigest(refDigest) {
    return ChaseStorm.findOne({ refDigest }).select('+refDigest').maxTimeMS(1000).lean();
  },

  findLatest(stormKey) {
    return ChaseStorm.findOne({ stormKey }).sort(newest).maxTimeMS(1000).lean();
  },

  findByResort(resortSlug, now, today, limit) {
    return ChaseStorm.aggregate([
      { $match: { resortSlug } },
      { $sort: { stormKey: 1, ...newest } },
      { $group: { _id: '$stormKey', row: { $first: '$$ROOT' } } },
      { $replaceWith: '$row' },
      { $match: { expiresAt: { $gt: now }, 'targetDates.end': { $gte: today } } },
      { $sort: { 'targetDates.start': 1, stormKey: 1 } },
      { $limit: limit },
      { $unset: 'refDigest' },
    ]).option({ maxTimeMS: 1000 });
  },
};
