import mongoose from "mongoose";

const { Schema, model } = mongoose;

/**
 * Append-only forecast vintages. One document per source, resort, issue day,
 * and target date. The run-day unique index is what makes a second ingest on
 * the same mountain day a no-op. issuedAt stays the first run's timestamp.
 */
const forecastSnapshotSchema = new Schema(
  {
    source: { type: String, required: true },
    resortId: {
      type: Schema.Types.ObjectId,
      ref: "Resort",
      required: true,
    },
    issuedAt: { type: Date, required: true },
    runDateMT: { type: String, required: true },
    targetDate: { type: String, required: true },
    leadDays: { type: Number, required: true },
    units: { type: String, required: true },
    snowCm: { type: Number, default: null },
    precipMm: { type: Number, default: null },
    precipProb: { type: Number, default: null },
    precipType: { type: [String], default: [] },
    tMaxC: { type: Number, default: null },
    tMinC: { type: Number, default: null },
    tAvgC: { type: Number, default: null },
    windKph: { type: Number, default: null },
    gustKph: { type: Number, default: null },
    windDir: { type: Number, default: null },
    humidity: { type: Number, default: null },
    conditions: { type: String, default: null },
    point: {
      lat: { type: Number, default: null },
      lon: { type: Number, default: null },
      elevM: { type: Number, default: null },
    },
    ingestRunId: {
      type: Schema.Types.ObjectId,
      ref: "ForecastIngestRun",
      default: null,
    },
  },
  {
    collection: "forecastSnapshots",
    minimize: false,
  }
);

forecastSnapshotSchema.index(
  { source: 1, resortId: 1, issuedAt: 1, targetDate: 1 },
  { unique: true, name: "uniq_source_resort_issued_target" }
);

forecastSnapshotSchema.index(
  { source: 1, resortId: 1, runDateMT: 1, targetDate: 1 },
  { unique: true, name: "uniq_source_resort_run_day_target" }
);

forecastSnapshotSchema.index(
  { source: 1, resortId: 1, targetDate: 1 },
  { name: "source_resort_target" }
);

export const ForecastSnapshot = model(
  "ForecastSnapshot",
  forecastSnapshotSchema
);

export default ForecastSnapshot;
