import mongoose from 'mongoose';

const { Schema } = mongoose;
const usageSchema = new Schema({
  _id: String,
  scope: { type: String, required: true },
  total: Number,
  job: Schema.Types.Mixed,
}, { collection: 'chaseUsage', versionKey: false });

usageSchema.index({ scope: 1, 'job.status': 1 }, {
  partialFilterExpression: { job: { $exists: true } },
});

export const ChaseUsage = mongoose.model('ChaseUsage', usageSchema);

export function createMongoUsageStore(model = ChaseUsage) {
  return {
    async atomic(operation) {
      return model.db.transaction(async (session) => operation({
        async getJob(id) {
          return (await model.findById(id).session(session).lean())?.job;
        },
        async putJob(id, scope, job, previousStatus) {
          if (previousStatus === undefined) {
            await model.create([{ _id: id, scope, job }], { session });
            return true;
          }

          return Boolean(await model.findOneAndUpdate(
            { _id: id, 'job.status': previousStatus },
            { $set: { job } },
            { session },
          ));
        },
        async total(id) {
          return (await model.findById(id).session(session).lean())?.total ?? 0;
        },
        async increment(id, scope, delta, limit) {
          // Initialize inside the transaction so a denied admission rolls back every write.
          await model.updateOne({ _id: id }, { $setOnInsert: { scope, total: 0 } },
            { session, upsert: true });
          return Boolean(await model.findOneAndUpdate(
            { _id: id, total: { $gte: Math.max(0, -delta), $lte: Math.min(Number.MAX_SAFE_INTEGER, limit - delta) } },
            { $inc: { total: delta } },
            { session },
          ));
        },
      }), { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    },
    async listJobs(scope) {
      const rows = await model.find({ scope, job: { $exists: true } }).lean();
      return rows.map(({ job }) => job);
    },
  };
}
