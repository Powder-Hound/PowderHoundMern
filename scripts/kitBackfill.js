/**
 * PowAlert → Kit backfill.
 *
 * Dry-run by default. Reads users with an email and prints counts.
 * Dry-run makes no Kit calls.
 * Counts include home_airport set, japan_interest true, and want-deals.
 * want-deals counts only users with a valid email.
 *
 * --write performs the upserts. They are rate-limited, idempotent, and
 * resumable via the kitBackfillCursors collection.
 *
 * --write needs Colin's yes.
 *
 *   node scripts/kitBackfill.js
 *   node scripts/kitBackfill.js --write
 *   node scripts/kitBackfill.js --write --from-start
 */

import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import { User } from "../models/users.model.js";
import { KitBackfillCursor } from "../models/kitSyncJob.model.js";
import { isValidEmail, normalizeEmail } from "../utils/email.js";
import {
  formatBackfillReport,
  summarizeKitBackfill,
} from "../utils/kitProfile.js";
import { createKitClient } from "../services/kitClient.js";
import { syncUserToKit } from "../services/kitSync.js";

const CURSOR_KEY = "backfill";

export async function runKitBackfill({
  write = false,
  users = [],
  sync = syncUserToKit,
  onUserDone,
} = {}) {
  const summary = summarizeKitBackfill(users);
  if (!write) return { summary, kitCalls: 0 };

  let kitCalls = 0;
  for (const user of users) {
    const email = normalizeEmail(user?.email);
    if (!isValidEmail(email)) continue;
    kitCalls += 1;
    await sync({
      user,
      previousEmail: "",
      userId: user?._id ? String(user._id) : "",
    });
    if (onUserDone) await onUserDone(user);
  }
  return { summary, kitCalls };
}

function parseArgs(argv) {
  return {
    write: argv.includes("--write"),
    fromStart: argv.includes("--from-start"),
  };
}

async function loadCursor() {
  const row = await KitBackfillCursor.findOne({ key: CURSOR_KEY }).lean();
  return row?.lastUserId || "";
}

async function saveCursor(lastUserId) {
  await KitBackfillCursor.findOneAndUpdate(
    { key: CURSOR_KEY },
    { key: CURSOR_KEY, lastUserId: String(lastUserId), updatedAt: new Date() },
    { upsert: true }
  );
}

function emailFilter(afterId) {
  const filter = { email: { $exists: true, $nin: [null, ""] } };
  if (afterId && mongoose.Types.ObjectId.isValid(afterId)) {
    filter._id = { $gt: new mongoose.Types.ObjectId(afterId) };
  }
  return filter;
}

export async function main(argv = process.argv.slice(2)) {
  const { write, fromStart } = parseArgs(argv);
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error(
      "[kit] MONGODB_URI is not set. No database to read. This process does not have prod DB access."
    );
    return 1;
  }
  if (write && !String(process.env.KIT_API_KEY || "").trim()) {
    console.error("[kit] KIT_API_KEY unset; --write aborted");
    return 1;
  }

  await mongoose.connect(uri);
  try {
    const users = await User.find(emailFilter("")).sort({ _id: 1 }).lean();
    if (!write) {
      const { summary } = await runKitBackfill({ write: false, users });
      console.log(formatBackfillReport(summary, { write: false }));
      console.log("dry-run: no Kit calls");
      return 0;
    }

    const afterId = fromStart ? "" : await loadCursor();
    const pending = afterId
      ? users.filter((user) => String(user._id) > String(afterId))
      : users;
    const intervalMs = Number(process.env.KIT_BACKFILL_INTERVAL_MS || 250);
    const client = createKitClient({ minIntervalMs: intervalMs });
    console.log(
      `[kit] --write needs Colin's yes. upserting ${pending.length} users with an email` +
        (afterId ? ` after ${afterId}` : "")
    );
    const { summary } = await runKitBackfill({
      write: true,
      users: pending,
      sync: (event) => syncUserToKit(event, { client, loadUser: async () => null }),
      onUserDone: async (user) => {
        if (user?._id) await saveCursor(user._id);
      },
    });
    console.log(formatBackfillReport(summary, { write: true }));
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
      console.error("[kit] backfill failed: %s", error?.message || error);
      process.exitCode = 1;
    });
}
