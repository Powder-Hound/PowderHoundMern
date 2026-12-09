import crypto from "node:crypto";
import mongoose from "mongoose";

/** Route stays disabled unless the env value is at least this long. */
export const STATS_READ_TOKEN_MIN_LENGTH = 32;

export const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * Rolling windows measured backward from the unix second of `generatedAt`.
 * 1 / 7 / 30 days are exact multiples of 86400 seconds, not calendar months.
 */
export const NEW_USER_WINDOWS = [
  ["last1d", 1],
  ["last7d", 7],
  ["last30d", 30],
];

/**
 * Same candidate query as fetchVisualCrossingAlerts in
 * services/weatherAlertService.js ("users to check for alerts").
 */
export const ACTIVE_ALERT_USERS_FILTER = {
  $or: [
    { "notificationsActive.phone": true },
    { "notificationsActive.email": true },
    { "notificationsActive.pushNotification": true },
  ],
};

/**
 * resorts is an array of Resort ObjectIds, so index 0 exists only when
 * the user follows at least one resort. Empty and missing arrays do not match.
 */
export const FOLLOWED_RESORT_FILTER = {
  "resortPreference.resorts.0": { $exists: true },
};

export const ACTIVE_ALERT_USERS_WITH_RESORTS_FILTER = {
  $and: [ACTIVE_ALERT_USERS_FILTER, FOLLOWED_RESORT_FILTER],
};

export const TOTAL_USERS_FILTER = {};

const WRITE_STAGES = new Set(["$out", "$merge"]);

/**
 * timestamps:true (createdAt) was added to the User schema on 2025-01-08.
 * Rows saved before that may omit createdAt. There is no signupDate field.
 * ObjectId's first 4 bytes are the construction time Mongoose assigns at signup.
 */
export const CREATED_AT_WINDOW_REASON =
  "Signup time is the ObjectId timestamp (ObjectId.createFromTime / _id >= that id), not createdAt. The User schema has timestamps:true, which adds createdAt and updatedAt, but that option was added on 2025-01-08 so earlier documents in the users collection may omit createdAt. There is no signupDate field. ObjectId time is whole seconds.";

function assertReadOnlyFilter(value) {
  if (value == null || typeof value !== "object") return;
  if (value._bsontype === "ObjectId" || Buffer.isBuffer(value)) return;
  if (ArrayBuffer.isView(value)) return;
  if (Array.isArray(value)) {
    for (const entry of value) assertReadOnlyFilter(entry);
    return;
  }
  for (const key of Object.keys(value)) {
    if (WRITE_STAGES.has(key)) {
      throw new Error("user stats refuses write stages");
    }
    assertReadOnlyFilter(value[key]);
  }
}

export function statsTokenEnabled(env = process.env) {
  const token = env?.STATS_READ_TOKEN;
  return typeof token === "string" && token.length >= STATS_READ_TOKEN_MIN_LENGTH;
}

/** Bearer token only. A missing or non-Bearer header presents as empty. */
export function presentedBearer(header) {
  if (typeof header !== "string") return "";
  const match = /^Bearer\s+(\S+)\s*$/.exec(header);
  return match ? match[1] : "";
}

/**
 * SHA-256 both sides so timingSafeEqual always sees equal lengths.
 * A raw timingSafeEqual throws when the buffers differ in length.
 */
export function timingSafeEqualString(left, right) {
  const a = crypto.createHash("sha256").update(String(left), "utf8").digest();
  const b = crypto.createHash("sha256").update(String(right), "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

export function bearerMatches(header, expected) {
  return timingSafeEqualString(presentedBearer(header), String(expected ?? ""));
}

export function asDate(now) {
  const at = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(at.getTime())) {
    throw new Error("user stats requires a valid date");
  }
  return at;
}

/** Unix second of `now`, minus `days` * 86400. */
export function cutoffSeconds(now, days) {
  const wholeDays = Number(days);
  if (!Number.isInteger(wholeDays) || wholeDays < 0) {
    throw new Error("user stats window must be a non-negative integer day count");
  }
  return Math.floor(asDate(now).getTime() / 1000) - wholeDays * SECONDS_PER_DAY;
}

export function newUsersFilter(now, days) {
  const seconds = cutoffSeconds(now, days);
  return {
    _id: { $gte: mongoose.Types.ObjectId.createFromTime(seconds) },
  };
}

function populationSentence() {
  return 'Population is every document in collection "users" (Mongoose model User). The schema has no test, seed, or mock flag — permissions is only "user" or "admin", and admin is an operator — so these counts are not split into raw and excluded.';
}

function readSentence() {
  return "Produced by countDocuments with readPreference secondaryPreferred. The filter is a read query only (no $out, no $merge, no writes).";
}

export function buildDefinitions(now) {
  const at = asDate(now);
  const definitions = {
    "totals.users": `${populationSentence()} Filter: {}. ${readSentence()}`,
    activeAlertUsers: `${populationSentence()} Filter: ${JSON.stringify(ACTIVE_ALERT_USERS_FILTER)}. This is the user query in services/weatherAlertService.js fetchVisualCrossingAlerts, which treats a match as a user with active notifications. A user is counted when at least one of notificationsActive.phone, notificationsActive.email, or notificationsActive.pushNotification is true. Missing or false flags do not match. A newly constructed user defaults phone to true and email and push to false. The filter does not require resortPreference.resorts to be non-empty; the sender later skips a user when that array is missing, and that skip is not part of this count. alertThreshold is a snowfall preference, not an on/off switch. Sent alerts are documents in notifications, per-storm memory is stormAlertStates, and bundled copies are aggregated notifications. None of those collections are queried. There is no Alert subscription collection. ${readSentence()}`,
    activeAlertUsersWithResorts: `${populationSentence()} Filter: ${JSON.stringify(ACTIVE_ALERT_USERS_WITH_RESORTS_FILTER)}. resortPreference.resorts is an array of Resort ObjectIds, not subdocuments. "resortPreference.resorts.0" exists only when that array holds at least one id; an empty or missing array does not match. This ANDs the activeAlertUsers $or with that check. notificationsActive.phone defaults to true, so activeAlertUsers is close to the total and this stricter number is the better proxy for users who chose alerts. ${readSentence()}`,
  };

  for (const [key, days] of NEW_USER_WINDOWS) {
    const seconds = cutoffSeconds(at, days);
    const bound = mongoose.Types.ObjectId.createFromTime(seconds);
    const cutoff = new Date(seconds * 1000).toISOString();
    definitions[`newUsers.${key}`] =
      `${populationSentence()} ${CREATED_AT_WINDOW_REASON} Rolling window of ${days * SECONDS_PER_DAY} seconds ending at the unix second of generatedAt (${at.toISOString()}). Cutoff ${cutoff}. Filter: {"_id":{"$gte":ObjectId.createFromTime(${seconds})}} which is {"_id":{"$gte":ObjectId("${String(bound)}")}}. ${readSentence()}`;
  }

  return definitions;
}

/**
 * Build a countDocuments query and pin it to secondaryPreferred.
 * Does not execute. Callers await the query to run it.
 */
export function countQuery(model, filter) {
  assertReadOnlyFilter(filter);
  if (!model || typeof model.countDocuments !== "function") {
    throw new Error("user stats requires a mongoose model");
  }
  const query = model.countDocuments(filter);
  if (query && typeof query.read === "function") {
    return query.read("secondaryPreferred");
  }
  return query;
}

export async function countDocumentsRead(model, filter) {
  return countQuery(model, filter);
}

/**
 * Counts only. Same object the HTTP route returns and the shell script prints.
 * `model` is the User model (or a test double with countDocuments).
 */
export async function collectUserStats({ model, now = new Date() } = {}) {
  const at = asDate(now);
  const filters = {
    users: TOTAL_USERS_FILTER,
    active: ACTIVE_ALERT_USERS_FILTER,
    activeWithResorts: ACTIVE_ALERT_USERS_WITH_RESORTS_FILTER,
  };
  for (const [key, days] of NEW_USER_WINDOWS) {
    filters[key] = newUsersFilter(at, days);
  }

  const [users, last1d, last7d, last30d, activeAlertUsers, activeAlertUsersWithResorts] =
    await Promise.all([
      countDocumentsRead(model, filters.users),
      countDocumentsRead(model, filters.last1d),
      countDocumentsRead(model, filters.last7d),
      countDocumentsRead(model, filters.last30d),
      countDocumentsRead(model, filters.active),
      countDocumentsRead(model, filters.activeWithResorts),
    ]);

  return {
    generatedAt: at.toISOString(),
    totals: { users },
    newUsers: { last1d, last7d, last30d },
    activeAlertUsers,
    activeAlertUsersWithResorts,
    definitions: buildDefinitions(at),
  };
}
