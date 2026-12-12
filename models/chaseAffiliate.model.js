import mongoose from 'mongoose';
import { chaseApprovalSchema, TripLodgingLink } from './tripLodgingLink.model.js';

const { Schema } = mongoose;

const offerSchema = new Schema({
  approval: { type: chaseApprovalSchema, required: true, select: false },
}, { timestamps: true, autoCreate: false, autoIndex: false });
offerSchema.index({ 'approval.offerId': 1 }, { unique: true });
export const ChaseAffiliateOffer = mongoose.model('ChaseAffiliateOffer', offerSchema, 'chaseAffiliateOffers');

const clickSchema = new Schema({
  _id: String,
  offerId: String,
  placement: String,
  partner: String,
  network: String,
  clickedAt: Date,
  expiresAt: Date,
  reconciliation: { type: String, enum: ['joinable', 'aggregate'] },
}, { autoCreate: false, autoIndex: false });
clickSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const ChaseAffiliateClick = mongoose.model('ChaseAffiliateClick', clickSchema, 'chaseAffiliateClicks');

const commissionSchema = new Schema({
  _id: String,
  partner: String,
  network: String,
  currency: String,
  status: String,
  amountMinor: Number,
  clickId: String,
  attribution: { type: String, enum: ['attributed', 'missing_sub_id', 'unmatched_sub_id'] },
  fingerprint: String,
}, { autoCreate: false, autoIndex: false });
export const ChaseCommission = mongoose.model('ChaseCommission', commissionSchema, 'chaseCommissions');

export const chaseAffiliateStore = {
  async findLodgingApproval(resortSlug) {
    if (mongoose.connection.readyState !== 1) return null;
    const row = await TripLodgingLink.findOne({ resortSlug, status: { $ne: 'retired' } })
      .select('+chase').maxTimeMS(1000).lean();
    return row?.chase;
  },

  async findApproval(offerId, lodging) {
    if (mongoose.connection.readyState !== 1) return null;
    if (lodging) {
      const row = await TripLodgingLink.findOne({ 'chase.offerId': offerId, status: { $ne: 'retired' } })
        .select('+chase').maxTimeMS(1000).lean();
      return row?.chase;
    }
    const row = await ChaseAffiliateOffer.findOne({ 'approval.offerId': offerId })
      .select('+approval').maxTimeMS(1000).lean();
    return row?.approval;
  },

  recordClick({ clickId, ...row }) {
    return new ChaseAffiliateClick({ _id: clickId, ...row }).save({ wtimeout: 1000 });
  },

  findClick(clickId, partner, network, now) {
    return ChaseAffiliateClick.exists({
      _id: clickId, partner, network, reconciliation: 'joinable', expiresAt: { $gt: new Date(now) },
    }).maxTimeMS(1000);
  },

  async recordCommission({ id, ...row }) {
    try {
      const result = await ChaseCommission.updateOne({ _id: id, fingerprint: row.fingerprint },
        { $setOnInsert: row }, { upsert: true, maxTimeMS: 2000 });
      return result.upsertedCount === 1;
    } catch (error) {
      if (error.code !== 11000) throw error;
      if (await ChaseCommission.exists({ _id: id, fingerprint: row.fingerprint }).maxTimeMS(1000)) return false;
      throw new Error('Commission event conflicts with an existing report row.');
    }
  },
};
