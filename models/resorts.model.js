import mongoose from "mongoose";

const Schema = mongoose.Schema;

const resortSchema = new Schema({
  resortName: { type: String, required: true },
  State: { type: String, required: true },
  City: { type: String, required: true },
  Website: { type: String },
  snowStick: { type: String },
  Latitude: { type: Number, required: true },
  Longitude: { type: Number, required: true },
  Ikon: { type: Boolean },
  Epic: { type: Boolean },
  Indy: { type: Boolean },
  "Mountain Collective": { type: Boolean },
  Country: { type: String },
  Image: { type: String },
  travelInfo: {
    airport: String,
    lodging: String,
  },
  season: {
    start: { type: Date },
    end: { type: Date },
  },
});

// Populate every Expedia link document for the resort. Responses collapse this
// to one object (or null) in sanitizeResortPayload so a duplicate cannot
// double-render and a bare slug is not returned.
resortSchema.virtual("expediaLink", {
  ref: "ExpediaLink",
  localField: "_id",
  foreignField: "resortId",
  justOne: false,
});

// Ensure virtual fields are included when converting documents to objects/JSON
resortSchema.set("toObject", { virtuals: true });
resortSchema.set("toJSON", { virtuals: true });

export const Resort = mongoose.model("Resort", resortSchema, "resorts");
