import mongoose from "mongoose";

const stationSchema = new mongoose.Schema(
  {
    triplet: { type: String, required: true, unique: true },
    name: { type: String, default: null },
    lat: { type: Number, default: null },
    lon: { type: Number, default: null },
    elevFt: { type: Number, default: null },
    network: { type: String, default: null },
  },
  {
    timestamps: true,
    collection: "stations",
  }
);

export const Station = mongoose.model("Station", stationSchema);

export default Station;
