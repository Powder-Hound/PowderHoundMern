import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  resortSlug: { type: String, required: true, unique: true },
  brand: { type: String, required: true, default: 'Expedia' },
  url: { type: String, default: null, select: false },
  status: { type: String, enum: ['pending-remint', 'approved', 'retired'], default: 'pending-remint' },
  approvedAt: Date,
  approvedBy: String,
}, { timestamps: true, autoCreate: false, autoIndex: false });

export const TripLodgingLink = mongoose.model('TripLodgingLink', schema, 'tripLodgingLinks');

export async function readLodgingRows(live) {
  if (mongoose.connection.readyState !== 1) return [];
  const projection = live ? 'resortSlug status +url -_id' : 'resortSlug status -_id';
  return TripLodgingLink.find().select(projection).maxTimeMS(2000).lean();
}
