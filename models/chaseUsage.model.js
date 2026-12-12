import mongoose from 'mongoose';
import { TransactionsUnsupported } from '../services/trips/chase/budget.js';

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

async function probeTransactions(connection) {
  if (connection.readyState !== 1) return false;
  const admin = connection.db.admin();
  let hello;
  try {
    hello = await admin.command({ hello: 1, maxTimeMS: 1000 });
  } catch (error) {
    if (error.code !== 59) throw error;
    hello = await admin.command({ isMaster: 1, maxTimeMS: 1000 });
  }
  if (!Number.isFinite(hello.logicalSessionTimeoutMinutes) || hello.logicalSessionTimeoutMinutes <= 0) return false;
  return hello.msg === 'isdbgrid' ? hello.maxWireVersion >= 8 :
    Boolean(hello.setName) && (hello.isWritablePrimary ?? hello.ismaster) === true && hello.maxWireVersion >= 7;
}

export function createMongoUsageStore(model = ChaseUsage, {
  probe = probeTransactions, now = Date.now, probeTtlMs = 60_000,
} = {}) {
  let supported = false;
  let expiresAt = -Infinity;
  let pending;
  async function supportsTransactions() {
    if (now() < expiresAt) return supported;
    pending ??= Promise.resolve().then(() => probe(model.db)).then(
      (result) => { supported = result === true; },
      () => { supported = false; },
    ).then(() => {
      expiresAt = now() + probeTtlMs;
      pending = undefined;
      return supported;
    });
    return pending;
  }

  return {
    async atomic(operation) {
      if (!await supportsTransactions()) throw new TransactionsUnsupported();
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
