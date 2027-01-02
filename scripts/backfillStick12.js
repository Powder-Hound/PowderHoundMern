/**
 * Set alertThreshold.preferredResorts to 12 on existing users whose
 * stored stick is missing, null, or non-numeric. Numeric sticks stay.
 *
 * Idempotent. Safe to run more than once. The API also runs this at
 * startup before alert crons are scheduled.
 *
 *   npm run backfill:stick12
 *   node scripts/backfillStick12.js
 */

import dotenv from "dotenv";
import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import { backfillMissingSticks } from "../utils/stickBackfill.js";

dotenv.config();

export async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(
      "[stick12] MONGODB_URI is not set. No database to write. This process does not have prod DB access."
    );
    return 1;
  }

  await mongoose.connect(uri);
  try {
    await backfillMissingSticks();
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
      console.error("[stick12] backfill failed: %s", error?.message || error);
      process.exitCode = 1;
    });
}
