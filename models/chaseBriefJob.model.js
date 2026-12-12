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

// The journal outlives the cache TTL so unresolved charges and first use remain reconcilable.
const batchSchema = new Schema({
  _id: String,
  scope: { type: String, required: true },
  state: { type: String, required: true },
  deadline: Number,
  lines: [Schema.Types.Mixed],
  submitted: [String],
  outcomes: { type: Map, of: Schema.Types.Mixed },
  used: [String],
  orphans: [String],
}, { collection: 'chaseBriefBatches', writeConcern: { w: 'majority' } });

batchSchema.index({ scope: 1, state: 1 });
const ChaseBriefBatch = mongoose.model('ChaseBriefBatch', batchSchema);

Object.assign(chaseBriefJobStore, {
  async createBatch(row) {
    await ChaseBriefBatch.create({ ...row, _id: row.id });
  },
  listBatches(scope) {
    return ChaseBriefBatch.find({ scope, state: { $ne: 'done' } }).maxTimeMS(1000).lean()
      .then((rows) => rows.map((row) => ({ ...row, id: row._id })));
  },
  async transitionBatch(id, state, patch) {
    const write = await ChaseBriefBatch.updateOne({ _id: id, state }, { $set: patch }, { maxTimeMS: 1000 });
    return write.matchedCount === 1;
  },
  async markBatchUsed(id, key) {
    const write = await ChaseBriefBatch.updateOne({
      _id: id, state: 'done', [`outcomes.${key}.status`]: 'available',
    }, { $addToSet: { used: key } }, { maxTimeMS: 1000 });
    return write.matchedCount === 1;
  },
});

chaseBriefJobStore.publishBatchResult = async (key, row) => {
  try {
    const write = await ChaseBriefJob.updateOne({ _id: key, owner: row.owner },
      { $setOnInsert: row }, { upsert: true, maxTimeMS: 1000 });
    return write.matchedCount + write.upsertedCount === 1;
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
};
