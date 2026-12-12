import mongoose from 'mongoose';
import { CREW_CREDENTIAL, CREW_OPTION, CREW_VOTES, MAX_CREW_VOTES } from '../services/trips/chase/crew.js';

const { Schema } = mongoose;
const requiredString = (maxlength) => ({ type: String, required: true, maxlength });
const digestField = { type: String, required: true, match: /^[a-f0-9]{64}$/ };
const voteSchema = new Schema({
  responseDigest: digestField,
  optionId: { type: String, enum: [CREW_OPTION], required: true },
  vote: { type: String, enum: CREW_VOTES, required: true },
  expiresAt: { type: Date, required: true },
}, { _id: false });

const schema = new Schema({
  shareId: { type: String, required: true, match: CREW_CREDENTIAL },
  tokenDigest: { ...digestField, select: false },
  ownerDigest: { ...digestField, select: false },
  sourceRevision: digestField,
  expiresAt: { type: Date, required: true },
  optionId: { type: String, enum: [CREW_OPTION], required: true },
  snapshot: {
    schemaVersion: { type: Number, enum: [1], required: true },
    resort: { slug: requiredString(64), name: requiredString(100) },
    dates: { start: requiredString(10), end: requiredString(10), skiDays: [requiredString(10)] },
    timezone: requiredString(64),
    generatedAt: requiredString(24),
    forecastIssuedAt: { type: String, maxlength: 24 },
    forecastCheckedAt: { type: String, maxlength: 24 },
    freshness: { type: String, enum: ['fresh', 'stale', 'unknown'], required: true },
  },
  counts: { in: Number, maybe: Number, out: Number },
  votes: { type: [voteSchema], select: false },
}, { collection: 'chaseCrews' });

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schema.index({ shareId: 1 }, { unique: true });
schema.index({ tokenDigest: 1 }, { unique: true });

export const ChaseCrew = mongoose.model('ChaseCrew', schema);

const active = (now) => ({
  expiresAt: { $gt: new Date(now()) },
  // Evaluate expiry on the database clock as well, including writes queued after lookup.
  $expr: { $gt: ['$expiresAt', '$$NOW'] },
});

export const chaseCrewStore = {
  async create(row) {
    await ChaseCrew.create(row);
  },

  findByDigest(tokenDigest, now) {
    return ChaseCrew.findOne({ tokenDigest, ...active(now) }).select('+tokenDigest').maxTimeMS(1000).lean();
  },

  findById(shareId, now) {
    return ChaseCrew.findOne({ shareId, ...active(now) }).select('+ownerDigest').maxTimeMS(1000).lean();
  },

  vote(row, response, now) {
    const filter = {
      _id: row._id, tokenDigest: row.tokenDigest, optionId: response.optionId, ...active(now),
      $or: [
        { 'votes.responseDigest': response.responseDigest },
        { [`votes.${MAX_CREW_VOTES - 1}`]: { $exists: false } },
      ],
    };
    // Replace the browser's vote and recompute counts in one atomic document update.
    const votes = (condition) => ({ $filter: { input: '$votes', as: 'response', cond: condition } });
    const counts = Object.fromEntries(CREW_VOTES.map((vote) => [
      vote, { $size: votes({ $eq: ['$$response.vote', vote] }) },
    ]));
    return ChaseCrew.findOneAndUpdate(filter, [
      { $set: { votes: { $concatArrays: [
        votes({ $ne: ['$$response.responseDigest', response.responseDigest] }), [response],
      ] } } },
      { $set: { counts } },
    ], { new: true, maxTimeMS: 1000 }).lean();
  },

  async revoke(row, now) {
    const result = await ChaseCrew.deleteOne({ _id: row._id, ownerDigest: row.ownerDigest, ...active(now) })
      .maxTimeMS(1000);
    return result.deletedCount === 1;
  },
};
