import { gunzipSync } from "node:zlib";
import { ForecastSnapshot } from "../models/forecastSnapshot.model.js";
import { sanitizeForecastError } from "../utils/forecastIngestSummary.js";
import { mountainDayKey } from "../utils/forecastFreshness.js";
import { putS3Object } from "../utils/s3SigV4.js";
import {
  FORECAST_SNAPSHOT_SOURCE,
  SNAPSHOT_EXPORT_PREFIX,
  archivePayloadsFromSettled,
  buildForecastSnapshotDocs,
  gzipNdjson,
  retentionDaysFromEnv,
} from "../utils/forecastSnapshotDocs.js";
import { finalizeForecastIngest } from "./forecastMonitor.js";

const loggedSkips = new Set();

export function resetForecastArchiveLogs() {
  loggedSkips.clear();
}

function logOnce(key, log, message) {
  if (loggedSkips.has(key)) return false;
  loggedSkips.add(key);
  log(message);
  return true;
}

function duplicateKeyOnly(err) {
  const errors = err?.writeErrors || err?.result?.result?.writeErrors || [];
  if (!errors.length) return err?.code === 11000;
  return errors.every((item) => item?.code === 11000 || item?.err?.code === 11000);
}

export async function appendForecastSnapshots(docs, { model = ForecastSnapshot } = {}) {
  if (!docs?.length) return { inserted: 0, matched: 0 };

  const ops = docs.map((doc) => ({
    updateOne: {
      filter: {
        source: doc.source,
        resortId: doc.resortId,
        runDateMT: doc.runDateMT,
        targetDate: doc.targetDate,
      },
      update: { $setOnInsert: doc },
      upsert: true,
    },
  }));

  try {
    const result = await model.bulkWrite(ops, { ordered: false });
    return {
      inserted: result.upsertedCount || 0,
      matched: result.matchedCount || 0,
    };
  } catch (err) {
    if (!duplicateKeyOnly(err)) throw err;
    const result = err.result || {};
    const dupes = (err.writeErrors || []).length;
    return {
      inserted: result.upsertedCount || result.nUpserted || 0,
      matched: (result.matchedCount || result.nMatched || 0) + dupes,
    };
  }
}

export async function archiveIngestBatch({
  issuedAt,
  settledResults,
  source = FORECAST_SNAPSHOT_SOURCE,
  ingestRunId = null,
  model = ForecastSnapshot,
} = {}) {
  const docs = buildForecastSnapshotDocs({
    issuedAt,
    payloads: archivePayloadsFromSettled(settledResults),
    source,
    ingestRunId,
  });
  const written = await appendForecastSnapshots(docs, { model });
  return { ...written, docs: docs.length };
}

export async function stampSnapshotIngestRun({
  issuedAt,
  ingestRunId,
  runDateMT,
  source = FORECAST_SNAPSHOT_SOURCE,
  model = ForecastSnapshot,
} = {}) {
  if (!ingestRunId || !issuedAt) return { matched: 0 };
  const filter = {
    source,
    issuedAt,
    ingestRunId: null,
  };
  if (runDateMT) filter.runDateMT = runDateMT;
  const result = await model.updateMany(filter, { $set: { ingestRunId } });
  return { matched: result.modifiedCount ?? result.nModified ?? 0 };
}

export async function listForecastSnapshots({
  resortId,
  from,
  to,
  source = FORECAST_SNAPSHOT_SOURCE,
  model = ForecastSnapshot,
} = {}) {
  return model
    .find({
      source,
      resortId,
      targetDate: { $gte: from, $lte: to },
    })
    .sort({ targetDate: 1, issuedAt: 1 })
    .limit(20000)
    .lean();
}

export function exportObjectKey(runDateMT, env = process.env) {
  const prefix = String(env.ARCHIVE_EXPORT_PREFIX || SNAPSHOT_EXPORT_PREFIX)
    .replace(/^\/+|\/+$/g, "");
  return `${prefix}/${FORECAST_SNAPSHOT_SOURCE}/${runDateMT}.ndjson.gz`;
}

export async function exportForecastSnapshotDay({
  runDateMT,
  env = process.env,
  model = ForecastSnapshot,
  putObject = putS3Object,
  log = console.error,
  now = new Date(),
} = {}) {
  const bucket = env?.ARCHIVE_EXPORT_BUCKET?.trim();
  if (!bucket) {
    logOnce(
      "export-unset",
      log,
      "Forecast snapshot export skipped: ARCHIVE_EXPORT_BUCKET is unset"
    );
    return { skipped: true, reason: "ARCHIVE_EXPORT_BUCKET unset" };
  }

  const accessKeyId = env.ARCHIVE_EXPORT_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.ARCHIVE_EXPORT_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) {
    logOnce(
      "export-creds",
      log,
      "Forecast snapshot export skipped: ARCHIVE_EXPORT_BUCKET is set but S3 credentials are unset"
    );
    return { skipped: true, reason: "credentials unset" };
  }

  const docs = await model
    .find({ source: FORECAST_SNAPSHOT_SOURCE, runDateMT })
    .sort({ resortId: 1, targetDate: 1 })
    .lean();
  const body = gzipNdjson(docs);
  const key = exportObjectKey(runDateMT, env);
  await putObject({
    bucket,
    key,
    body,
    region: env.ARCHIVE_EXPORT_REGION?.trim() || "us-east-1",
    endpoint: env.ARCHIVE_EXPORT_ENDPOINT?.trim() || "",
    accessKeyId,
    secretAccessKey,
    now,
  });
  console.log(
    `Forecast snapshot export wrote ${key} (${docs.length} rows, ${body.length} bytes)`
  );
  return { skipped: false, key, rows: docs.length, bytes: body.length };
}

export async function pruneForecastSnapshots({
  now = new Date(),
  env = process.env,
  model = ForecastSnapshot,
  log = console.error,
} = {}) {
  const days = retentionDaysFromEnv(env);
  if (days == null) {
    logOnce(
      "retention-off",
      log,
      "Forecast snapshot retention prune skipped: FORECAST_SNAPSHOT_RETENTION_DAYS is unset"
    );
    return { skipped: true, deleted: 0 };
  }

  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const result = await model.deleteMany({ issuedAt: { $lt: cutoff } });
  const deleted = result.deletedCount ?? result.n ?? 0;
  console.log(
    `Forecast snapshot prune deleted ${deleted} docs with issuedAt before ${cutoff.toISOString()} (${days} day retention)`
  );
  return { skipped: false, deleted, cutoff, days };
}

/**
 * Append today's vintages, log the run, link the rows, then export.
 * Archive, link, and export failures are logged and do not drop the run log.
 */
export async function recordVisualCrossingIngest({
  startedAt,
  settledResults,
  now = new Date(),
  deps,
} = {}) {
  const issuedAt = startedAt instanceof Date ? startedAt : new Date(startedAt);
  const runDateMT = mountainDayKey(issuedAt);

  try {
    await archiveIngestBatch({ issuedAt, settledResults });
  } catch (err) {
    console.error(
      "ALERT forecast snapshot archive failed:",
      sanitizeForecastError(err)
    );
  }

  const summary = await finalizeForecastIngest({
    startedAt: issuedAt,
    settledResults,
    now,
    deps,
  });

  try {
    await stampSnapshotIngestRun({
      issuedAt,
      ingestRunId: summary.ingestRunId,
      runDateMT,
    });
  } catch (err) {
    console.error(
      "ALERT forecast snapshot run link failed:",
      sanitizeForecastError(err)
    );
  }

  try {
    await exportForecastSnapshotDay({ runDateMT, now: issuedAt });
  } catch (err) {
    console.error(
      "ALERT forecast snapshot export failed:",
      sanitizeForecastError(err)
    );
  }

  return summary;
}

export async function readGzipNdjson(body) {
  const text = gunzipSync(body).toString("utf8");
  if (!text) return [];
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}
