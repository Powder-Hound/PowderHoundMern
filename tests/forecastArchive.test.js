import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import express from "express";
import mongoose from "mongoose";
import archiveRouter from "../api/archive.routes.js";
import { fetchVisualCrossing } from "../externalAPI/visualCrossingAPI.js";
import { ForecastSnapshot } from "../models/forecastSnapshot.model.js";
import {
  getForecastArchive,
  parseArchiveForecastQuery,
} from "../controllers/archive.controller.js";
import {
  archiveIngestBatch,
  exportForecastSnapshotDay,
  pruneForecastSnapshots,
  readGzipNdjson,
  resetForecastArchiveLogs,
  stampSnapshotIngestRun,
} from "../services/forecastSnapshotArchive.js";
import {
  buildForecastSnapshotDocs,
  snapshotToExportRow,
} from "../utils/forecastSnapshotDocs.js";
import { signAwsV4, signS3Put } from "../utils/s3SigV4.js";
import {
  VISUAL_CROSSING_ELEMENTS,
  mapArchiveDay,
  mapArchiveDays,
  mapLiveForecastDay,
  mapLiveForecastDays,
  visualCrossingDateWindow,
} from "../utils/visualCrossingForecast.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ISSUED = new Date("2026-11-29T13:30:00.000Z");
const ISSUED_LATER = new Date("2026-11-29T18:00:00.000Z");
const NEXT_DAY = new Date("2026-11-30T13:30:00.000Z");

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1");
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function memorySnapshots() {
  const docs = [];
  const matches = (doc, query) => {
    if (query.source && doc.source !== query.source) return false;
    if (query.resortId && String(doc.resortId) !== String(query.resortId)) return false;
    if (query.runDateMT && doc.runDateMT !== query.runDateMT) return false;
    if (typeof query.targetDate === "string" && doc.targetDate !== query.targetDate) {
      return false;
    }
    if (query.issuedAt instanceof Date && doc.issuedAt.getTime() !== query.issuedAt.getTime()) {
      return false;
    }
    if (query.issuedAt?.$lt && !(doc.issuedAt < query.issuedAt.$lt)) return false;
    if (Object.prototype.hasOwnProperty.call(query, "ingestRunId")) {
      if (query.ingestRunId === null && doc.ingestRunId != null) return false;
    }
    if (query.targetDate?.$gte && doc.targetDate < query.targetDate.$gte) return false;
    if (query.targetDate?.$lte && doc.targetDate > query.targetDate.$lte) return false;
    return true;
  };

  return {
    docs,
    async bulkWrite(ops) {
      let inserted = 0;
      let matched = 0;
      for (const op of ops) {
        const filter = op.updateOne.filter;
        const existing = docs.find((doc) => matches(doc, filter));
        if (existing) {
          matched += 1;
          continue;
        }
        docs.push({ ...op.updateOne.update.$setOnInsert });
        inserted += 1;
      }
      return { upsertedCount: inserted, matchedCount: matched };
    },
    async updateMany(filter, update) {
      let modified = 0;
      for (const doc of docs) {
        if (!matches(doc, filter)) continue;
        doc.ingestRunId = update.$set.ingestRunId;
        modified += 1;
      }
      return { modifiedCount: modified };
    },
    find(query) {
      const rows = docs.filter((doc) => matches(doc, query));
      const api = {
        sort() {
          return api;
        },
        limit() {
          return api;
        },
        lean: async () => rows.map((row) => ({ ...row, point: { ...row.point } })),
      };
      return api;
    },
    async deleteMany(filter) {
      let deleted = 0;
      for (let i = docs.length - 1; i >= 0; i -= 1) {
        if (matches(docs[i], filter)) {
          docs.splice(i, 1);
          deleted += 1;
        }
      }
      return { deletedCount: deleted };
    },
  };
}

function daySpan(count, snowAt) {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(Date.UTC(2026, 10, 28 + index));
    return {
      datetime: date.toISOString().slice(0, 10),
      tempmax: -2,
      tempmin: -8,
      temp: -5,
      snow: snowAt(index),
      snowdepth: 90,
      precip: 4,
      precipprob: 70,
      preciptype: ["snow"],
      windspeed: 15,
      windgust: 40,
      winddir: 270,
      humidity: 80,
      conditions: "Snow",
    };
  });
}

function changedPaths(before, after, prefix = "") {
  const paths = [];
  if (Array.isArray(before) || Array.isArray(after)) {
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      paths.push(prefix || "(root)");
    }
    return paths;
  }
  const keys = new Set([
    ...Object.keys(before || {}),
    ...Object.keys(after || {}),
  ]);
  for (const key of keys) {
    const path = prefix ? `${prefix}.${key}` : key;
    const left = before?.[key];
    const right = after?.[key];
    if (
      left &&
      right &&
      typeof left === "object" &&
      typeof right === "object" &&
      !Array.isArray(left) &&
      !Array.isArray(right)
    ) {
      paths.push(...changedPaths(left, right, path));
    } else if (JSON.stringify(left) !== JSON.stringify(right)) {
      paths.push(path);
    }
  }
  return paths;
}

describe("forecast snapshot archive", () => {
  const now = new Date("2026-11-29T20:00:00.000Z");

  it("stores missing snow as snowCm null and keeps a real zero", () => {
    const missing = {
      datetime: "2026-12-01",
      tempmax: 1,
      tempmin: -2,
      humidity: 0,
      conditions: "",
    };
    const live = mapLiveForecastDay(missing, 2, now);
    const archived = mapArchiveDay(missing, 2, now);

    assert.equal(live.snow.value, 0);
    assert.equal(live.snow.snowDepth, 0);
    assert.equal(live.humidity, null);
    assert.equal(live.conditions, "Unknown");
    assert.equal(archived.snowCm, null);
    assert.equal(archived.humidity, 0);
    assert.equal(archived.conditions, null);
    assert.equal(archived.precipMm, null);
    assert.equal(archived.tAvgC, null);

    const zero = { datetime: "2026-12-01", snow: 0, snowdepth: 0 };
    assert.equal(mapLiveForecastDay(zero, 2, now).snow.value, 0);
    assert.equal(mapArchiveDay(zero, 2, now).snowCm, 0);
  });

  it("is idempotent for a second run on the same mountain day and keeps the first vintage", async () => {
    const resortId = new mongoose.Types.ObjectId();
    const otherId = new mongoose.Types.ObjectId();
    const firstDays = mapArchiveDays(
      daySpan(16, (index) => (index === 3 ? null : index)),
      now
    );
    const secondDays = mapArchiveDays(
      daySpan(16, () => 99),
      now
    );
    const model = memorySnapshots();
    const point = { lat: 40.588, lon: -111.638, elevM: null };

    const first = await archiveIngestBatch({
      issuedAt: ISSUED,
      settledResults: [
        {
          status: "fulfilled",
          value: {
            archive: [
              { resortId, point, units: "metric", days: firstDays },
              { resortId: otherId, point, units: "metric", days: firstDays },
            ],
          },
        },
      ],
      model,
    });
    const second = await archiveIngestBatch({
      issuedAt: ISSUED_LATER,
      settledResults: [
        {
          status: "fulfilled",
          value: {
            archive: [{ resortId, point, units: "metric", days: secondDays }],
          },
        },
      ],
      model,
    });

    assert.equal(first.inserted, 32);
    assert.equal(second.inserted, 0);
    assert.equal(second.matched, 16);
    assert.equal(model.docs.length, 32);
    assert.ok(model.docs.every((doc) => doc.issuedAt.getTime() === ISSUED.getTime()));
    const missing = model.docs.find(
      (doc) => String(doc.resortId) === String(resortId) && doc.targetDate === "2026-12-01"
    );
    assert.equal(missing.snowCm, null);
    assert.equal(missing.leadDays, 2);
    assert.equal(missing.units, "metric");
    assert.equal(missing.point.elevM, null);
    assert.equal(missing.runDateMT, "2026-11-29");

    const next = await archiveIngestBatch({
      issuedAt: NEXT_DAY,
      settledResults: [
        {
          status: "fulfilled",
          value: {
            archive: [{
              resortId,
              point,
              units: "metric",
              days: [mapArchiveDay({ datetime: "2026-12-01", snow: 4 }, 0, now)],
            }],
          },
        },
      ],
      model,
    });
    assert.equal(next.inserted, 1);
    assert.equal(model.docs.length, 33);
    assert.equal(
      model.docs.filter((doc) => doc.targetDate === "2026-12-01" && String(doc.resortId) === String(resortId)).length,
      2
    );
  });

  it("links snapshots to the forecastIngestRuns id without rewriting an existing vintage", async () => {
    const resortId = new mongoose.Types.ObjectId();
    const runId = new mongoose.Types.ObjectId();
    const model = memorySnapshots();
    const days = [mapArchiveDay({ datetime: "2026-11-29", snow: null }, 0, now)];
    await archiveIngestBatch({
      issuedAt: ISSUED,
      settledResults: [{
        status: "fulfilled",
        value: { archive: [{ resortId, point: { lat: 1, lon: 2, elevM: null }, days }] },
      }],
      model,
    });
    const stamped = await stampSnapshotIngestRun({
      issuedAt: ISSUED,
      ingestRunId: runId,
      runDateMT: "2026-11-29",
      model,
    });
    assert.equal(stamped.matched, 1);
    assert.equal(String(model.docs[0].ingestRunId), String(runId));
    assert.equal(model.docs[0].snowCm, null);

    const again = await stampSnapshotIngestRun({
      issuedAt: ISSUED_LATER,
      ingestRunId: new mongoose.Types.ObjectId(),
      runDateMT: "2026-11-29",
      model,
    });
    assert.equal(again.matched, 0);
    assert.equal(String(model.docs[0].ingestRunId), String(runId));
  });

  it("keeps the live public forecast shape and only fills the newly requested fields", () => {
    const previouslyRequested = {
      datetime: "2026-12-07",
      tempmax: -2.2,
      tempmin: -9.1,
      snow: 12.5,
      precip: 14,
      windspeed: 18,
      humidity: 77,
      conditions: "Snow, Overcast",
    };
    const withElements = {
      ...previouslyRequested,
      temp: -5.4,
      snowdepth: 91,
      windgust: 44,
      winddir: 265,
      preciptype: ["snow"],
      precipprob: 82,
    };
    const before = mapLiveForecastDays([previouslyRequested], now)[0];
    const after = mapLiveForecastDays([withElements], now)[0];

    assert.deepEqual(Object.keys(before).sort(), Object.keys(after).sort());
    assert.deepEqual(changedPaths(before, after).sort(), [
      "precipitation.prob",
      "precipitation.type",
      "snow.snowDepth",
      "temperature.avg",
      "wind.direction",
      "wind.gust",
    ]);
    assert.equal(before.snow.value, after.snow.value);
    assert.equal(before.temperature.max, after.temperature.max);
    assert.equal(before.temperature.min, after.temperature.min);
    assert.equal(before.wind.speed, after.wind.speed);
    assert.equal(before.precipitation.value, after.precipitation.value);
    assert.equal(before.humidity, after.humidity);
    assert.equal(before.conditions, after.conditions);
    assert.equal(before.validTime, after.validTime);
    assert.equal(after.temperature.avg, -5.4);
    assert.equal(after.snow.snowDepth, 91);
    assert.deepEqual(after.precipitation.type, ["snow"]);
    assert.equal(after.precipitation.prob, 82);

    const controller = readFileSync(
      join(root, "controllers/visual-crossing.controller.js"),
      "utf8"
    );
    const list = controller.slice(
      controller.indexOf("export const findListOfWeatherData"),
      controller.indexOf("export const getWeatherAlerts")
    );
    assert.match(list, /ResortWeatherData\.find/);
    assert.match(list, /success: true, data: weatherData/);
    assert.doesNotMatch(list, /snowCm|archiveDays|mapLiveForecast/);
  });

  it("asks for every mapped element in one Timeline call per resort", async () => {
    const windowNow = new Date("2026-11-29T18:00:00.000Z");
    const window = visualCrossingDateWindow(windowNow);
    const start = new Date(windowNow);
    start.setDate(windowNow.getDate() - 1);
    const end = new Date(windowNow);
    end.setDate(windowNow.getDate() + 14);
    assert.equal(window.startDate, start.toISOString().split("T")[0]);
    assert.equal(window.endDate, end.toISOString().split("T")[0]);
    assert.equal(
      (Date.parse(`${window.endDate}T00:00:00Z`) - Date.parse(`${window.startDate}T00:00:00Z`)) /
        86400000,
      15
    );

    const required = [
      "tempmax",
      "tempmin",
      "temp",
      "snow",
      "snowdepth",
      "precip",
      "precipprob",
      "preciptype",
      "windspeed",
      "windgust",
      "winddir",
      "humidity",
      "conditions",
    ];
    assert.deepEqual(VISUAL_CROSSING_ELEMENTS.split(",").sort(), required.sort());

    let calls = 0;
    const lat = 41 + Math.random();
    const long = -111 - Math.random();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const data = await fetchVisualCrossing(lat, long, async (url) => {
        calls += 1;
        const parsed = new URL(url);
        assert.equal(parsed.searchParams.get("include"), "days");
        assert.equal(parsed.searchParams.get("unitGroup"), "metric");
        assert.equal(parsed.searchParams.get("elements"), VISUAL_CROSSING_ELEMENTS);
        assert.equal((parsed.pathname.match(/\d{4}-\d{2}-\d{2}/g) || []).length, 2);
        return {
          ok: true,
          json: async () => ({
            units: "metric",
            days: [{ datetime: "2026-11-29", snow: null, temp: 1.5, tempmax: 2, tempmin: 0 }],
          }),
        };
      });
      assert.equal(calls, 1);
      assert.equal(data.forecast.length, 1);
      assert.equal(data.forecast[0].snow.value, 0);
      assert.equal(data.forecast[0].temperature.avg, 1.5);
      assert.equal(data.archiveDays[0].snowCm, null);
      assert.equal(data.uom, "metric");
    } finally {
      console.log = originalLog;
    }

    const api = readFileSync(join(root, "externalAPI/visualCrossingAPI.js"), "utf8");
    const cron = readFileSync(join(root, "cron/visualCrossingCron.js"), "utf8");
    const updateWeather = readFileSync(join(root, "utils/updateWeatherData.js"), "utf8");
    assert.equal(api.match(/await fetchImpl\(/g).length, 1);
    assert.equal(
      cron.match(/updateWeatherData\(\[resort\], fetchVisualCrossing, "visualCrossing"\)/g).length,
      1
    );
    assert.equal((cron.match(/fetchVisualCrossing\(/g) || []).length, 0);
    assert.equal(cron.match(/fetchVisualCrossingAlerts\(/g).length, 1);
    assert.match(cron, /One Visual Crossing call per resort/);
    assert.equal(updateWeather.match(/fetchFn\(/g).length, 1);
    assert.match(updateWeather, /findOneAndUpdate/);
    assert.match(updateWeather, /day\.snow \|\| \{ value: 0, snowDepth: 0 \}/);
    assert.doesNotMatch(updateWeather, /forecastSnapshots|ForecastSnapshot/);
    assert.doesNotMatch(cron, /ENABLE_POWDER_ALERT_CRON\s*=\s*"true"/);
  });

  it("indexes source, resort, issuedAt, and targetDate, and the run day", () => {
    const indexes = ForecastSnapshot.schema.indexes();
    const unique = indexes.filter(([, opts]) => opts?.unique);
    const keysOf = (fields) =>
      unique.some(([spec]) => JSON.stringify(spec) === JSON.stringify(fields));
    assert.equal(
      keysOf({ source: 1, resortId: 1, issuedAt: 1, targetDate: 1 }),
      true
    );
    assert.equal(
      keysOf({ source: 1, resortId: 1, runDateMT: 1, targetDate: 1 }),
      true
    );

    const resortId = new mongoose.Types.ObjectId();
    const [doc] = buildForecastSnapshotDocs({
      issuedAt: ISSUED,
      payloads: [{
        resortId,
        units: "metric",
        point: { lat: 40.5, lon: -111.6, elevM: null },
        days: [mapArchiveDay({ datetime: "2026-11-28", snow: null }, 0, now)],
      }],
    });
    const modelDoc = new ForecastSnapshot(doc);
    assert.equal(modelDoc.validateSync(), undefined);
    assert.equal(modelDoc.snowCm, null);
    assert.equal(modelDoc.point.elevM, null);
    assert.equal(modelDoc.leadDays, -1);
    assert.equal(modelDoc.collection?.collectionName || ForecastSnapshot.collection.collectionName, "forecastSnapshots");
  });
});

describe("forecast archive export and retention", () => {
  it("skips the export and logs once when the bucket is unset", async () => {
    resetForecastArchiveLogs();
    const logs = [];
    const log = (line) => logs.push(line);
    const env = {};
    const first = await exportForecastSnapshotDay({
      runDateMT: "2026-11-29",
      env,
      log,
      model: memorySnapshots(),
    });
    const second = await exportForecastSnapshotDay({
      runDateMT: "2026-11-29",
      env,
      log,
      model: memorySnapshots(),
    });
    assert.equal(first.skipped, true);
    assert.equal(second.skipped, true);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /ARCHIVE_EXPORT_BUCKET is unset/);
  });

  it("writes one gzip NDJSON object for the run day, preserving snowCm null", async () => {
    const resortId = new mongoose.Types.ObjectId();
    const model = memorySnapshots();
    const days = [mapArchiveDay({ datetime: "2026-11-29", snow: null, temp: 0 }, 0, ISSUED)];
    await archiveIngestBatch({
      issuedAt: ISSUED,
      settledResults: [{
        status: "fulfilled",
        value: {
          archive: [{
            resortId,
            units: "metric",
            point: { lat: 39.6, lon: -106.3, elevM: null },
            days,
          }],
        },
      }],
      model,
    });

    const puts = [];
    const result = await exportForecastSnapshotDay({
      runDateMT: "2026-11-29",
      env: {
        ARCHIVE_EXPORT_BUCKET: "powalert-archive",
        ARCHIVE_EXPORT_ACCESS_KEY_ID: "AKIA_TEST",
        ARCHIVE_EXPORT_SECRET_ACCESS_KEY: "secret",
        ARCHIVE_EXPORT_PREFIX: "forecast-snapshots",
        ARCHIVE_EXPORT_REGION: "us-east-1",
      },
      model,
      log: () => {},
      putObject: async (args) => {
        puts.push(args);
      },
    });

    assert.equal(result.skipped, false);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].bucket, "powalert-archive");
    assert.equal(
      puts[0].key,
      "forecast-snapshots/visualCrossing/2026-11-29.ndjson.gz"
    );
    assert.equal(puts[0].body[0], 0x1f);
    assert.equal(puts[0].body[1], 0x8b);
    const rows = await readGzipNdjson(puts[0].body);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].snowCm, null);
    assert.equal(rows[0].tAvgC, 0);
    assert.equal(rows[0].units, "metric");
    assert.equal(rows[0].point.elevM, null);
    assert.equal(rows[0].resortId, String(resortId));
  });

  it("prunes only when FORECAST_SNAPSHOT_RETENTION_DAYS is a positive integer", async () => {
    resetForecastArchiveLogs();
    const model = memorySnapshots();
    model.docs.push(
      {
        source: "visualCrossing",
        resortId: new mongoose.Types.ObjectId(),
        issuedAt: new Date("2026-10-01T13:30:00.000Z"),
        runDateMT: "2026-10-01",
        targetDate: "2026-10-02",
        snowCm: 1,
      },
      {
        source: "visualCrossing",
        resortId: new mongoose.Types.ObjectId(),
        issuedAt: new Date("2026-11-20T13:30:00.000Z"),
        runDateMT: "2026-11-20",
        targetDate: "2026-11-21",
        snowCm: null,
      }
    );
    const logs = [];
    const skipped = await pruneForecastSnapshots({
      now: new Date("2026-11-29T14:00:00.000Z"),
      env: {},
      model,
      log: (line) => logs.push(line),
    });
    assert.equal(skipped.skipped, true);
    assert.equal(model.docs.length, 2);
    assert.equal(logs.length, 1);

    const pruned = await pruneForecastSnapshots({
      now: new Date("2026-11-29T14:00:00.000Z"),
      env: { FORECAST_SNAPSHOT_RETENTION_DAYS: "30" },
      model,
      log: () => {},
    });
    assert.equal(pruned.skipped, false);
    assert.equal(pruned.deleted, 1);
    assert.equal(model.docs.length, 1);
    assert.equal(model.docs[0].snowCm, null);

    const off = await pruneForecastSnapshots({
      now: new Date("2026-11-29T14:00:00.000Z"),
      env: { FORECAST_SNAPSHOT_RETENTION_DAYS: "0" },
      model,
      log: () => {},
    });
    assert.equal(off.skipped, true);
    assert.equal(model.docs.length, 1);
  });

  it("signs the published AWS SigV4 GET example", () => {
    const payloadHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const signed = signAwsV4({
      method: "GET",
      canonicalUri: "/test.txt",
      headers: {
        host: "examplebucket.s3.amazonaws.com",
        range: "bytes=0-9",
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": "20130524T000000Z",
      },
      payloadHash,
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      amzDate: "20130524T000000Z",
    });
    assert.equal(
      signed.canonicalRequestHash,
      "7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972"
    );
    assert.equal(
      signed.signature,
      "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    );

    const put = signS3Put({
      bucket: "examplebucket",
      key: "forecast-snapshots/visualCrossing/2026-11-29.ndjson.gz",
      body: Buffer.from("hello"),
      region: "us-east-1",
      endpoint: "",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      now: new Date("2013-05-24T00:00:00.000Z"),
    });
    assert.equal(
      put.headers.Authorization.includes("wJalrXUtnFEMI"),
      false
    );
    assert.match(put.url, /^https:\/\/examplebucket\.s3\.amazonaws\.com\/forecast-snapshots\//);
  });
});

describe("GET /api/archive/forecast", () => {
  it("requires verifyToken and the admin allow-list", async () => {
    const routes = readFileSync(join(root, "api/archive.routes.js"), "utf8");
    const index = readFileSync(join(root, "index.js"), "utf8");
    assert.match(
      routes,
      /archiveRouter\.get\(\s*"\/forecast",\s*verifyToken,\s*requireAdminCrm,\s*getForecastArchive/
    );
    assert.equal(routes.match(/archiveRouter\.get\(/g).length, 2);
    assert.match(
      routes,
      /archiveRouter\.get\("\/obs", verifyToken, requireAdminCrm, getObsArchive\)/
    );
    assert.doesNotMatch(routes, /\/public/);
    assert.match(index, /app\.use\("\/api\/archive", archiveRouter\)/);

    const layer = archiveRouter.stack.find((entry) => entry.route?.path === "/forecast");
    assert.deepEqual(
      layer.route.stack.map((entry) => entry.handle.name),
      ["verifyToken", "requireAdminCrm", "getForecastArchive"]
    );

    const previous = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "archive-test-secret";
    const app = express();
    app.use("/api/archive", archiveRouter);
    const server = await listen(app);
    const originalError = console.error;
    console.error = () => {};
    try {
      const { port } = server.address();
      const missing = await fetch(
        `http://127.0.0.1:${port}/api/archive/forecast?resortId=507f1f77bcf86cd799439011&from=2026-11-01&to=2026-11-30`
      );
      const missingBody = await missing.json();
      assert.equal(missing.status, 401);
      assert.equal(missingBody.message, "Malformed or missing token");

      const bad = await fetch(
        `http://127.0.0.1:${port}/api/archive/forecast?resortId=507f1f77bcf86cd799439011&from=2026-11-01&to=2026-11-30`,
        { headers: { authorization: "Bearer not-a-token" } }
      );
      const badBody = await bad.json();
      assert.equal(bad.status, 403);
      assert.equal(badBody.message, "Invalid token");
    } finally {
      console.error = originalError;
      if (previous == null) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previous;
      await close(server);
    }
  });

  it("rejects a bad resort id or date range before reading snapshots", async () => {
    const resortId = new mongoose.Types.ObjectId();
    assert.equal(parseArchiveForecastQuery({}).ok, false);
    assert.equal(
      parseArchiveForecastQuery({ resortId: "nope", from: "2026-11-01", to: "2026-11-02" }).status,
      400
    );
    assert.equal(
      parseArchiveForecastQuery({ resortId: String(resortId), from: "2026-13-01", to: "2026-11-02" }).ok,
      false
    );
    assert.equal(
      parseArchiveForecastQuery({ resortId: String(resortId), from: "2026-11-10", to: "2026-11-01" }).message,
      "from must be on or before to."
    );
    const parsed = parseArchiveForecastQuery({
      resortId: String(resortId),
      from: "2026-11-01",
      to: "2026-11-30",
    });
    assert.equal(parsed.ok, true);
    assert.equal(String(parsed.resortId), String(resortId));

    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      send(body) {
        this.body = body;
        return this;
      },
    };
    await getForecastArchive({ query: { resortId: "bad" } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
  });
});

describe("snapshot row size", () => {
  it("keeps one export row small enough for the daily growth estimate", () => {
    const row = snapshotToExportRow({
      source: "visualCrossing",
      resortId: "507f1f77bcf86cd799439011",
      issuedAt: ISSUED,
      runDateMT: "2026-11-29",
      targetDate: "2026-12-07",
      leadDays: 8,
      units: "metric",
      snowCm: 12.7,
      precipMm: 14.2,
      precipProb: 80,
      precipType: ["snow", "rain"],
      tMaxC: -1.2,
      tMinC: -8.4,
      tAvgC: -4.5,
      windKph: 22.3,
      gustKph: 41.8,
      windDir: 270,
      humidity: 86,
      conditions: "Snow, Overcast",
      point: { lat: 40.588, lon: -111.638, elevM: null },
      ingestRunId: "507f1f77bcf86cd799439012",
    });
    const bytes = Buffer.byteLength(JSON.stringify(row));
    assert.ok(bytes > 300 && bytes < 800, `jsonBytes=${bytes}`);
  });
});
