/**
 * One-time preservation of the old 12" stick for existing users.
 *
 * New users default to 6". Rows that never stored a numeric
 * alertThreshold.preferredResorts would otherwise fall through to 6"
 * and could get extra alerts. This backfill writes 12 only on those
 * rows. A stored finite number, including 0, 6, or 12, is left alone.
 *
 * Reads the raw users collection so Mongoose schema defaults cannot
 * hide a missing stick as 6. Safe to run more than once.
 */

import mongoose from "mongoose";

export const BACKFILL_STICK_INCHES = 12;
export const USERS_COLLECTION = "users";

export function hasNumericStick(value) {
  return typeof value === "number" && Number.isFinite(value);
}

export function needsStickBackfill(user = {}) {
  return !hasNumericStick(user?.alertThreshold?.preferredResorts);
}

export const STICK_BACKFILL_UPDATE = {
  $set: { "alertThreshold.preferredResorts": BACKFILL_STICK_INCHES },
};

function usersCollection(collection) {
  if (collection) return collection;
  const db = mongoose.connection?.db;
  if (!db) {
    throw new Error("Stick backfill needs an open MongoDB connection");
  }
  return db.collection(USERS_COLLECTION);
}

async function* iterateUsers(collection) {
  const cursor = collection.find(
    {},
    { projection: { alertThreshold: 1 } }
  );
  if (cursor && typeof cursor[Symbol.asyncIterator] === "function") {
    yield* cursor;
    return;
  }
  if (cursor && typeof cursor.toArray === "function") {
    yield* await cursor.toArray();
    return;
  }
  throw new Error("Stick backfill could not read the users collection");
}

export async function backfillMissingSticks({
  collection,
  log = console.log,
} = {}) {
  const users = usersCollection(collection);
  let scanned = 0;
  let updated = 0;

  for await (const doc of iterateUsers(users)) {
    scanned += 1;
    if (!needsStickBackfill(doc)) continue;

    // Re-read so a stick saved after the scan is not overwritten.
    const latest = await users.findOne(
      { _id: doc._id },
      { projection: { alertThreshold: 1 } }
    );
    if (!needsStickBackfill(latest)) continue;

    const result = await users.updateOne({ _id: doc._id }, STICK_BACKFILL_UPDATE);
    if ((result.modifiedCount ?? 0) > 0) updated += 1;
  }

  log(
    `Stick backfill: updated ${updated} users with a missing stick to ${BACKFILL_STICK_INCHES}"` +
      ` (scanned ${scanned})`
  );
  return { scanned, updated };
}
