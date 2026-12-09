/**
 * Print the same user-count JSON as GET /api/internal/stats/users.
 *
 * Uses MONGODB_URI only. Does not read STATS_READ_TOKEN, so a Render
 * shell can run it once without that env var.
 *
 *   npm run stats:users
 *   node scripts/user-stats.js
 *
 * Read-only. Connects, countDocuments, disconnects. No writes.
 */

import dotenv from "dotenv";
import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import { User } from "../models/users.model.js";
import { collectUserStats } from "../utils/userStats.js";

dotenv.config();

export async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(
      "[stats] MONGODB_URI is not set. No database to read. This process does not have prod DB access."
    );
    return 1;
  }

  await mongoose.connect(uri);
  try {
    const stats = await collectUserStats({ model: User, now: new Date() });
    process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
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
      console.error("[stats] user stats failed: %s", error?.message || error);
      process.exitCode = 1;
    });
}
