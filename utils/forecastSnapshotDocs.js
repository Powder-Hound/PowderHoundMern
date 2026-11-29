import { gzipSync } from "node:zlib";
import mongoose from "mongoose";
import { mountainDayKey } from "./forecastFreshness.js";

export const FORECAST_SNAPSHOT_SOURCE = "visualCrossing";

export const SNAPSHOT_EXPORT_PREFIX = "forecast-snapshots";

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(value) {
  if (typeof value !== "string") return false;
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function leadDaysBetween(runDateMT, targetDate) {
  const run = Date.parse(`${runDateMT}T00:00:00Z`);
  const target = Date.parse(`${targetDate}T00:00:00Z`);
  return Math.round((target - run) / 86400000);
}

function asObjectId(value) {
  if (value == null || value === "") return null;
  if (value instanceof mongoose.Types.ObjectId) return value;
  const text = String(value);
  if (!mongoose.Types.ObjectId.isValid(text)) return null;
  return new mongoose.Types.ObjectId(text);
}

export function retentionDaysFromEnv(env = process.env) {
  const raw = env?.FORECAST_SNAPSHOT_RETENTION_DAYS;
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

export function buildForecastSnapshotDocs({
  issuedAt,
  payloads,
  source = FORECAST_SNAPSHOT_SOURCE,
  ingestRunId = null,
}) {
  const issued = issuedAt instanceof Date ? issuedAt : new Date(issuedAt);
  const runDateMT = mountainDayKey(issued);
  const runId = asObjectId(ingestRunId);
  const byKey = new Map();

  for (const payload of payloads || []) {
    const resortId = asObjectId(payload?.resortId);
    if (!resortId || !Array.isArray(payload?.days)) continue;
    const point = {
      lat: payload.point?.lat ?? null,
      lon: payload.point?.lon ?? null,
      elevM: payload.point?.elevM ?? null,
    };
    const units = payload.units || "metric";

    for (const day of payload.days) {
      if (!day?.targetDate || !isIsoDate(day.targetDate)) continue;
      const doc = {
        source,
        resortId,
        issuedAt: issued,
        runDateMT,
        targetDate: day.targetDate,
        leadDays: leadDaysBetween(runDateMT, day.targetDate),
        units,
        snowCm: day.snowCm ?? null,
        precipMm: day.precipMm ?? null,
        precipProb: day.precipProb ?? null,
        precipType: Array.isArray(day.precipType) ? day.precipType : [],
        tMaxC: day.tMaxC ?? null,
        tMinC: day.tMinC ?? null,
        tAvgC: day.tAvgC ?? null,
        windKph: day.windKph ?? null,
        gustKph: day.gustKph ?? null,
        windDir: day.windDir ?? null,
        humidity: day.humidity ?? null,
        conditions: day.conditions ?? null,
        point,
        ingestRunId: runId,
      };
      byKey.set(`${source}|${String(resortId)}|${runDateMT}|${day.targetDate}`, doc);
    }
  }

  return [...byKey.values()];
}

export function archivePayloadsFromSettled(settledResults) {
  const payloads = [];
  for (const result of settledResults || []) {
    if (!result || result.status === "rejected") continue;
    const archive = result.value?.archive;
    if (!Array.isArray(archive)) continue;
    payloads.push(...archive);
  }
  return payloads;
}

export function snapshotToExportRow(doc) {
  return {
    source: doc.source,
    resortId: doc.resortId == null ? null : String(doc.resortId),
    issuedAt:
      doc.issuedAt == null ? null : new Date(doc.issuedAt).toISOString(),
    runDateMT: doc.runDateMT,
    targetDate: doc.targetDate,
    leadDays: doc.leadDays,
    units: doc.units,
    snowCm: doc.snowCm ?? null,
    precipMm: doc.precipMm ?? null,
    precipProb: doc.precipProb ?? null,
    precipType: doc.precipType ?? [],
    tMaxC: doc.tMaxC ?? null,
    tMinC: doc.tMinC ?? null,
    tAvgC: doc.tAvgC ?? null,
    windKph: doc.windKph ?? null,
    gustKph: doc.gustKph ?? null,
    windDir: doc.windDir ?? null,
    humidity: doc.humidity ?? null,
    conditions: doc.conditions ?? null,
    point: {
      lat: doc.point?.lat ?? null,
      lon: doc.point?.lon ?? null,
      elevM: doc.point?.elevM ?? null,
    },
    ingestRunId: doc.ingestRunId ? String(doc.ingestRunId) : null,
  };
}

export function gzipNdjson(docs) {
  const lines = (docs || []).map((doc) => JSON.stringify(snapshotToExportRow(doc)));
  const payload = lines.length ? `${lines.join("\n")}\n` : "";
  return gzipSync(Buffer.from(payload, "utf8"));
}

export function snapshotIdempotencyKey(doc) {
  return `${doc.source}|${String(doc.resortId)}|${doc.runDateMT}|${doc.targetDate}`;
}
