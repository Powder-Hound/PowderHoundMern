import mongoose from 'mongoose';

export const chaseApprovalSchema = new mongoose.Schema({
  offerId: { type: String, required: true },
  scope: { type: String, enum: ['chase'], required: true },
  kind: { type: String, enum: ['lodging', 'gear', 'referral'], required: true },
  source: { type: String, enum: ['approved', 'fixture', 'seed'], required: true },
  status: { type: String, enum: ['pending', 'approved', 'retired', 'revoked'], required: true },
  partner: String,
  network: String,
  placement: String,
  market: String,
  environment: String,
  revision: Number,
  evidence: String,
  approvedAt: Date,
  approvedBy: String,
  expiresAt: Date,
  revokedAt: Date,
  redirectAllowed: Boolean,
  url: String,
  allowedHosts: [String],
  subIdMode: { type: String, enum: ['aggregate', 'query'] },
  subIdField: String,
  retentionDays: Number,
}, { _id: false });

const schema = new mongoose.Schema({
  resortSlug: { type: String, required: true, unique: true },
  brand: { type: String, required: true, default: 'Expedia' },
  url: { type: String, default: null, select: false },
  status: { type: String, enum: ['pending-remint', 'approved', 'retired'], default: 'pending-remint' },
  approvedAt: Date,
  approvedBy: String,
  chase: { type: chaseApprovalSchema, select: false },
}, { timestamps: true, autoCreate: false, autoIndex: false });

schema.index({ 'chase.offerId': 1 }, { unique: true, sparse: true });

export const TripLodgingLink = mongoose.model('TripLodgingLink', schema, 'tripLodgingLinks');

export async function readLodgingRows(live) {
  if (mongoose.connection.readyState !== 1) return [];
  const projection = live ? 'resortSlug status +url -_id' : 'resortSlug status -_id';
  return TripLodgingLink.find().select(projection).maxTimeMS(2000).lean();
}
