/**
 * Add the major Japan ski resorts to MongoDB.
 *
 * Dry-run by default. Reads data/japanResorts.json and the resorts
 * collection, then prints insert / update / unchanged counts.
 * Dry-run makes no writes.
 *
 * --write upserts by stable _id, then by resortName + Country "Japan".
 * Existing United States and Canada rows are left untouched.
 *
 *   node scripts/seedJapanResorts.js
 *   node scripts/seedJapanResorts.js --write
 *
 * Production, once approved:
 *   node scripts/seedJapanResorts.js --write
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import {
  formatJapanSeedReport,
  planJapanResortUpserts,
} from "../utils/japanResortSeed.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, "../.env") });

const japanJsonPath = path.join(__dirname, "../data/japanResorts.json");

export function loadJapanResorts(filePath = japanJsonPath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export async function runJapanResortSeed({
  write = false,
  japanResorts,
  existingResorts,
  collection,
} = {}) {
  const plan = planJapanResortUpserts(japanResorts, existingResorts);
  if (plan.errors.length) {
    return { plan, wrote: false };
  }
  if (!write) {
    return { plan, wrote: false };
  }
  if (!collection) {
    throw new Error("Mongo collection is required for --write");
  }

  for (const row of plan.inserts) {
    await collection.updateOne(
      { _id: new mongoose.Types.ObjectId(row._id) },
      {
        $setOnInsert: {
          _id: new mongoose.Types.ObjectId(row._id),
          resortName: row.resortName,
          State: row.State,
          City: row.City,
          Website: row.Website,
          snowStick: row.snowStick,
          Latitude: row.Latitude,
          Longitude: row.Longitude,
          Ikon: row.Ikon,
          Epic: row.Epic,
          "Mountain Collective": row["Mountain Collective"],
          Indy: row.Indy,
          Country: row.Country,
          Image: row.Image,
          ...(row.forecastPoint ? { forecastPoint: row.forecastPoint } : {}),
        },
      },
      { upsert: true }
    );
  }

  for (const row of plan.updates) {
    await collection.updateOne(
      { _id: new mongoose.Types.ObjectId(row.filterId) },
      { $set: row.set }
    );
  }

  return { plan, wrote: true };
}

function parseArgs(argv) {
  return { write: argv.includes("--write") };
}

export async function main(argv = process.argv.slice(2)) {
  const { write } = parseArgs(argv);
  const japanResorts = loadJapanResorts();
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    const plan = planJapanResortUpserts(japanResorts, []);
    console.log(formatJapanSeedReport(plan, { write: false }));
    console.log(
      "MONGODB_URI is not set. Catalog validated locally. No database reads or writes."
    );
    return plan.errors.length ? 1 : 0;
  }

  await mongoose.connect(uri);
  try {
    const collection = mongoose.connection.collection("resorts");
    const existingResorts = await collection.find({}).toArray();
    const { plan } = await runJapanResortSeed({
      write,
      japanResorts,
      existingResorts,
      collection: write ? collection : null,
    });
    console.log(formatJapanSeedReport(plan, { write }));
    if (plan.errors.length) return 1;
    if (!write) {
      console.log("Re-run with --write to upsert these Japan resorts.");
    }
    return 0;
  } finally {
    await mongoose.disconnect();
  }
}

const invoked = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (invoked) {
  main()
    .then((code) => {
      process.exitCode = code || 0;
    })
    .catch((error) => {
      console.error("Japan resort seed failed: %s", error?.message || error);
      process.exitCode = 1;
    });
}
