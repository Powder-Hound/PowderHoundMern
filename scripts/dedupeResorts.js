/**
 * Dedupe the resort catalog.
 *
 * Dry-run is the default. Nothing is written unless --write is present.
 * A JSON backup of the affected documents is written before any --write.
 *
 *   node scripts/dedupeResorts.js
 *   node scripts/dedupeResorts.js --write
 *   node scripts/dedupeResorts.js --verify
 *
 * RESORT_DEDUPE_HIDE=true, and any delete of the dropped resort documents,
 * MUST NOT run before this --write migration has completed. --verify is
 * read-only. Run it after --write and before setting that flag. It exits
 * non-zero if any of the 9 dropped ids remain on users or notifications.
 *
 * With MONGODB_URI set, the dry-run reads production (followers, snapshots,
 * weather, Expedia links, notifications, storm state, obs, ingest failures,
 * audit filters) and does not write. Without MONGODB_URI, the dry-run uses
 * the committed catalog and prints follower counts as unknown.
 *
 * --write refuses to run when the live keeper choice disagrees with
 * docs/resort-dedupe-merge-list.md unless --accept-live-keepers is set.
 * REVIEW pairs are never written. This script does not change alert copy,
 * cron flags, or Render config.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import {
  buildDedupeOperations,
  catalogPlan,
  classifyResorts,
  collectExternalIds,
  formatFollowers,
  formatReferenceSummary,
  idKey,
  keeperDrift,
} from "../utils/resortDedupe.js";

dotenv.config();

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RESORT_ID_COLLECTIONS = [
  "forecastSnapshots",
  "resortWeatherData",
  "expediaLinks",
  "notifications",
  "stormAlertStates",
  "obsDaily",
];
const KNOWN_COLLECTIONS = new Set([
  "resorts",
  "users",
  "forecastIngestRuns",
  "admin_audit",
  ...RESORT_ID_COLLECTIONS,
]);

function wantsWrite(argv) {
  return argv.includes("--write");
}

function wantsVerify(argv) {
  return argv.includes("--verify");
}

function wantsAcceptLive(argv) {
  return argv.includes("--accept-live-keepers");
}

function safeError(error) {
  return String(error?.message || error).replace(
    /mongodb(\+srv)?:\/\/\S+/gi,
    "mongodb://***"
  );
}

function fromMongoResort(doc) {
  return {
    ...doc,
    id: String(doc._id),
    externalIds: collectExternalIds(doc),
  };
}

async function countByResort(db, collection) {
  const rows = await db
    .collection(collection)
    .aggregate([
      { $group: { _id: "$resortId", n: { $sum: 1 } } },
    ])
    .toArray();
  const map = new Map();
  for (const row of rows) map.set(String(row._id), row.n);
  return map;
}

async function countFollowers(db) {
  const rows = await db
    .collection("users")
    .aggregate([
      { $unwind: "$resortPreference.resorts" },
      { $group: { _id: "$resortPreference.resorts", n: { $sum: 1 } } },
    ])
    .toArray();
  const map = new Map();
  for (const row of rows) map.set(String(row._id), row.n);
  return map;
}

function plain(value) {
  return JSON.parse(
    JSON.stringify(value, (_key, item) => {
      if (item && item._bsontype === "ObjectId") return String(item);
      if (item instanceof Date) return item.toISOString();
      return item;
    })
  );
}

async function loadDataset(db, dropToKept) {
  const ids = [...new Set([...dropToKept.keys(), ...dropToKept.values()])];
  const objectIds = ids
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  const droppedIds = [...dropToKept.keys()];
  const droppedObjectIds = droppedIds.map((id) => new mongoose.Types.ObjectId(id));

  const resorts = plain(
    await db.collection("resorts").find({ _id: { $in: objectIds } }).toArray()
  ).map((resort) => ({ ...resort, id: String(resort._id) }));

  const users = [];
  const userCursor = db.collection("users").find({});
  for await (const user of userCursor) {
    if (documentMentions(user, droppedIds)) users.push(plain(user));
  }

  const dataset = {
    resorts,
    users,
    forecastIngestRuns: plain(
      await db
        .collection("forecastIngestRuns")
        .find({ failedIds: { $in: droppedIds } })
        .toArray()
    ),
    admin_audit: [],
  };

  const auditCursor = db.collection("admin_audit").find({});
  for await (const row of auditCursor) {
    if (documentMentions(row, droppedIds)) dataset.admin_audit.push(plain(row));
  }

  for (const name of RESORT_ID_COLLECTIONS) {
    dataset[name] = plain(
      await db
        .collection(name)
        .find({ resortId: { $in: [...objectIds, ...droppedIds] } })
        .toArray()
    );
  }

  dataset.extraByResortId = {};
  const collections = await db.listCollections().toArray();
  for (const info of collections) {
    if (KNOWN_COLLECTIONS.has(info.name) || info.name.startsWith("system.")) continue;
    const rows = await db
      .collection(info.name)
      .find({
        $or: [
          { resortId: { $in: droppedObjectIds } },
          { resortId: { $in: droppedIds } },
        ],
      })
      .toArray();
    if (rows.length) dataset.extraByResortId[info.name] = plain(rows);
  }

  return dataset;
}

function documentMentions(value, droppedIds) {
  const dropped = new Set(droppedIds.map((id) => id.toLowerCase()));
  const stack = [value];
  while (stack.length) {
    const current = stack.pop();
    if (current == null) continue;
    const asId = idKey(current);
    if (asId && dropped.has(asId)) return true;
    if (typeof current === "string") continue;
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    if (typeof current === "object") {
      if (current._bsontype === "ObjectId") continue;
      stack.push(...Object.values(current));
    }
  }
  return false;
}

function castSet(set) {
  const next = { ...set };
  if (typeof next.resortId === "string" && mongoose.Types.ObjectId.isValid(next.resortId)) {
    next.resortId = new mongoose.Types.ObjectId(next.resortId);
  }
  if (Array.isArray(next["resortPreference.resorts"])) {
    next["resortPreference.resorts"] = next["resortPreference.resorts"].map(
      (id) => new mongoose.Types.ObjectId(String(id))
    );
  }
  return next;
}

async function applyOps(db, ops) {
  for (const op of ops) {
    const collection = db.collection(op.collection);
    const _id = new mongoose.Types.ObjectId(op.id);
    if (op.type === "delete") {
      await collection.deleteOne({ _id });
      continue;
    }
    try {
      await collection.updateOne({ _id }, { $set: castSet(op.set) });
    } catch (error) {
      if (error?.code === 11000 && op.set?.resortId) {
        await collection.deleteOne({ _id });
        console.log(
          `Deleted ${op.collection} ${op.id} because remapping resortId hit a unique index.`
        );
        continue;
      }
      throw error;
    }
  }
}

function backupPayload(dataset, plan) {
  return {
    createdAt: new Date().toISOString(),
    note: "Pre-write backup for scripts/dedupeResorts.js. Contains user documents. Do not commit.",
    certain: (plan.certain || []).map((group) => ({
      group: group.group,
      kept: group.kept,
      dropped: group.dropped,
      displayName: group.displayName,
      passes: group.passes,
    })),
    documents: dataset,
  };
}

function membersById(plan) {
  const map = new Map();
  for (const group of plan?.groups || []) {
    for (const member of [group.kept, ...group.dropped]) map.set(member.id, member);
  }
  return map;
}

export function dryRunRewriteLines({ plan, built }) {
  const lines = ["Dropped-id followers:"];
  const members = membersById(plan);
  const droppedIds = built?.dropToKept
    ? [...built.dropToKept.keys()].sort()
    : (plan?.certain || []).flatMap((group) => group.dropped.map((dropped) => dropped.id));
  for (const droppedId of droppedIds) {
    const member = members.get(droppedId);
    const count = plan?.followersKnown ? String(member?.followers ?? 0) : "unknown";
    const name = member?.name || droppedId;
    lines.push(`  ${droppedId} ${name}: ${count} followers`);
  }
  const userOps = (built?.ops || []).filter(
    (op) => op.collection === "users" && op.type === "update"
  );
  const noteOps = (built?.ops || []).filter((op) => op.collection === "notifications");
  if (!built) {
    lines.push("User docs that would be rewritten: not queried");
    lines.push("Notification docs that would be rewritten: not queried");
    return lines;
  }
  lines.push(`User docs that would be rewritten: ${userOps.length}`);
  for (const op of userOps) {
    const fields = Object.keys(op.set || {}).sort().join(", ") || "(none)";
    lines.push(`  ${op.id} fields: ${fields}`);
  }
  lines.push(`Notification docs that would be rewritten: ${noteOps.length}`);
  for (const op of noteOps) {
    const next = op.set?.resortId ? `resortId -> ${op.set.resortId}` : op.type;
    lines.push(`  ${op.id} ${next}`);
  }
  return lines;
}

export function printSummary({ plan, built, source, drift, mode = "dry-run" }) {
  const lines = [
    `Source: ${source}`,
    `Resorts scanned: ${plan.resortCount}`,
    `CERTAIN groups: ${plan.certain.length} (these are written with --write)`,
    `REVIEW groups: ${plan.review.length} (not written)`,
    plan.followersKnown
      ? "Follower counts: production read (read-only)."
      : "Follower counts: unknown. No production read in this environment. Real counts need a prod dry-run by Colin.",
  ];
  if (drift?.length) {
    lines.push("Keeper differences versus docs/resort-dedupe-merge-list.md:");
    for (const line of drift) lines.push(`  ${line}`);
  }
  for (const group of plan.groups) {
    lines.push("");
    lines.push(`#${group.group} ${group.confidence}${group.applied ? "" : " (not written)"}`);
    lines.push(`  keep ${group.kept.id} ${group.kept.name}`);
    for (const dropped of group.dropped) {
      lines.push(`  drop ${dropped.id} ${dropped.name}`);
    }
    lines.push(`  display name: ${group.displayName}`);
    lines.push(`  followers: ${formatFollowers(group)}`);
    lines.push(`  ${group.reason}`);
    lines.push(`  ${group.keeperReason}`);
  }
  lines.push("");
  if (built) {
    lines.push(`Follower memberships remapped: ${built.followersRemapped}`);
    lines.push(`Other references: ${formatReferenceSummary(built.summary)}`);
    if (built.errors.length) {
      lines.push("Errors:");
      for (const error of built.errors) lines.push(`  ${error}`);
    }
  } else {
    lines.push(
      "Other references: not queried — prod dry-run required (users.resortPreference.resorts, users.alertThreshold, forecastSnapshots.resortId, resortWeatherData.resortId, expediaLinks.resortId, notifications.resortId, stormAlertStates.resortId, obsDaily.resortId, forecastIngestRuns.failedIds, admin_audit.filters)."
    );
  }
  lines.push(...dryRunRewriteLines({ plan, built }));
  lines.push(mode === "write" ? "Mode: --write" : "Mode: dry-run (no writes)");
  for (const line of lines) console.log(line);
  return lines;
}

export async function analyzeDatabase(db, { acceptLive = false } = {}) {
  const committed = catalogPlan();
  const liveDocs = await db.collection("resorts").find({}).toArray();
  const resorts = liveDocs.map(fromMongoResort);
  const [followers, snapshots, expedia] = await Promise.all([
    countFollowers(db),
    countByResort(db, "forecastSnapshots"),
    countByResort(db, "expediaLinks"),
  ]);
  const live = classifyResorts(resorts, {
    followers,
    snapshots,
    expedia,
    followersKnown: true,
  });
  const drift = keeperDrift(committed, live);
  const chosen = acceptLive ? live : committed;
  const liveIds = new Set(resorts.map((resort) => resort.id));
  const dropToKept = new Map();
  const certain = [];
  for (const group of chosen.certain) {
    if (!liveIds.has(group.kept.id)) continue;
    certain.push(group);
    for (const dropped of group.dropped) dropToKept.set(dropped.id, group.kept.id);
  }
  const dataset = await loadDataset(db, dropToKept);
  const built = buildDedupeOperations(dataset, { certain, dropToKept });
  return { committed, live, drift, certain, dropToKept, dataset, built };
}

function walkIds(value, dropped, found) {
  if (value == null) return;
  const asId = idKey(value);
  if (asId) {
    if (dropped.has(asId)) found.add(asId);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walkIds(item, dropped, found);
    return;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (/^[a-f0-9]{24}$/i.test(key) && dropped.has(key.toLowerCase())) {
        found.add(key.toLowerCase());
      }
      walkIds(child, dropped, found);
    }
  }
}

export function committedDroppedIds() {
  return catalogPlan().certain.flatMap((group) =>
    group.dropped.map((dropped) => ({ id: dropped.id, name: dropped.name }))
  );
}

/** Read-only. Counts the 9 dropped ids still stored on users or notifications. */
export function verifyResortIdRefs({ users = [], notifications = [], dropped = [] } = {}) {
  const droppedSet = new Set(dropped.map((row) => row.id.toLowerCase()));
  const counts = new Map(
    dropped.map((row) => [
      row.id.toLowerCase(),
      { id: row.id, name: row.name, resorts: 0, alertThreshold: 0, notifications: 0 },
    ])
  );
  let userResortDocs = 0;
  let userThresholdDocs = 0;
  let notificationDocs = 0;

  for (const user of users) {
    const resortHits = new Set();
    const thresholdHits = new Set();
    walkIds(user?.resortPreference?.resorts, droppedSet, resortHits);
    walkIds(user?.alertThreshold, droppedSet, thresholdHits);
    if (resortHits.size) userResortDocs += 1;
    if (thresholdHits.size) userThresholdDocs += 1;
    for (const id of resortHits) counts.get(id).resorts += 1;
    for (const id of thresholdHits) counts.get(id).alertThreshold += 1;
  }

  for (const note of notifications) {
    const id = idKey(note?.resortId) || String(note?.resortId || "").toLowerCase();
    if (!droppedSet.has(id)) continue;
    notificationDocs += 1;
    counts.get(id).notifications += 1;
  }

  return {
    ok: userResortDocs + userThresholdDocs + notificationDocs === 0,
    userResortDocs,
    userThresholdDocs,
    notificationDocs,
    rows: [...counts.values()],
  };
}

export function formatVerifyReport(report) {
  const lines = [
    `users.resortPreference.resorts docs: ${report.userResortDocs}`,
    `users.alertThreshold docs: ${report.userThresholdDocs}`,
    `notifications.resortId docs: ${report.notificationDocs}`,
  ];
  for (const row of report.rows) {
    if (!row.resorts && !row.alertThreshold && !row.notifications) continue;
    lines.push(
      `  ${row.id} ${row.name}: resorts ${row.resorts}, alertThreshold ${row.alertThreshold}, notifications ${row.notifications}`
    );
  }
  lines.push(
    report.ok
      ? "Verify: no dropped ids remain in users or notifications."
      : "Verify failed: dropped ids remain. Do not set RESORT_DEDUPE_HIDE and do not delete the dropped resort docs."
  );
  return lines;
}

export async function verifyDatabase(db, dropped = committedDroppedIds()) {
  const users = [];
  for await (const user of db.collection("users").find({})) users.push(user);
  const ids = dropped.map((row) => row.id);
  const objectIds = ids
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  const notifications = await db
    .collection("notifications")
    .find({ resortId: { $in: [...objectIds, ...ids] } })
    .toArray();
  return verifyResortIdRefs({ users, notifications, dropped });
}

async function run(argv = process.argv) {
  const write = wantsWrite(argv);
  const verify = wantsVerify(argv);
  const acceptLive = wantsAcceptLive(argv);

  if (verify && write) {
    console.error("--verify is read-only and cannot be combined with --write. Nothing was written.");
    return 1;
  }

  if (!process.env.MONGODB_URI) {
    if (verify) {
      console.error("Refusing --verify without MONGODB_URI. Nothing was written.");
      return 1;
    }
    printSummary({
      plan: catalogPlan(),
      built: null,
      source: "catalog file",
      drift: [],
    });
    if (write) {
      console.error("Refusing --write without MONGODB_URI. Nothing was written.");
      return 1;
    }
    return 0;
  }

  await mongoose.connect(process.env.MONGODB_URI);
  try {
    const db = mongoose.connection.db;
    if (verify) {
      const report = await verifyDatabase(db);
      for (const line of formatVerifyReport(report)) console.log(line);
      return report.ok ? 0 : 1;
    }
    const { live, drift, certain, dataset, built } = await analyzeDatabase(db, {
      acceptLive,
    });
    printSummary({
      plan: live,
      built,
      source: `MongoDB database ${db.databaseName} (read-only until --write)`,
      drift,
      mode: write ? "write" : "dry-run",
    });

    if (!write) {
      console.log("Dry-run only. Re-run with --write to apply CERTAIN groups.");
      return 0;
    }
    if (drift.length && !acceptLive) {
      console.error(
        "Refusing --write because the live keeper choice does not match the committed merge list. Nothing was written. Re-run the dry-run, then use --write --accept-live-keepers only if that live choice is intended."
      );
      return 2;
    }
    if (built.errors.length) {
      console.error("Refusing --write because a kept resort is missing. Nothing was written.");
      return 1;
    }
    if (!built.ops.length) {
      console.log("Nothing to write. The catalog is already deduped.");
      return 0;
    }

    const backupDir = join(ROOT, "backups");
    mkdirSync(backupDir, { recursive: true });
    const backupPath = join(
      backupDir,
      `resort-dedupe-${new Date().toISOString().replace(/[:.]/g, "-")}.json`
    );
    writeFileSync(backupPath, `${JSON.stringify(backupPayload(dataset, { certain }), null, 2)}\n`);
    console.log(`Backup written: ${backupPath}`);
    await applyOps(db, built.ops);
    console.log(`Wrote ${built.ops.length} operations.`);
    return 0;
  } finally {
    await mongoose.disconnect();
  }
}

const isDirect =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirect) {
  run()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(safeError(error));
      process.exitCode = 1;
    });
}
