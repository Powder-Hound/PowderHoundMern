import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import express from "express";
import { ForecastIngestRun, FORECAST_INGEST_JOBS } from "../models/forecastIngestRun.model.js";
import { ObsDaily } from "../models/obsDaily.model.js";
import { Station } from "../models/station.model.js";
import { VISUAL_CROSSING_RUN_FILTER } from "../services/forecastMonitor.js";
import { runObsArchive } from "../services/obsArchive.js";
import { buildAwdbUrl } from "../externalAPI/awdb.js";
import {
  isObsArchiveEnabled,
  OBS_ARCHIVE_CRON,
  OBS_ARCHIVE_TIMEZONE,
  startObsArchiveCron,
} from "../cron/obsArchiveCron.js";
import {
  buildObsArchiveFilter,
  createObsArchiveHandler,
} from "../controllers/archive.controller.js";
import { loadObsStationSeed, matchFromAutoMiles } from "../utils/obsStations.js";
import {
  SNWD_DELTA_LOWER_BOUND_FLAG,
  addDays,
  applyObsBulkOps,
  buildObsBulkOp,
  buildObsRows,
  computeObsForDate,
  depthFellFlag,
  indexSnotelRows,
  mountainDate,
  observationWindow,
} from "../utils/obsActuals.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(
  readFileSync(join(root, "tests/fixtures/obsPilotNov2026.json"), "utf8")
);
const WINDOW_FROM = "2026-11-05";
const WINDOW_TO = "2026-11-28";

function closeInches(actual, expected, label) {
  if (actual == null || expected == null) {
    assert.equal(actual, expected, label);
    return;
  }
  assert.ok(
    Math.abs(actual - expected) <= 0.1,
    `${label}: ${actual} vs ${expected}`
  );
}

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1");
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

describe("pilot observations match accuracy.sqlite for 5–28 Nov", () => {
  it("reproduces all 20 resorts to within 0.1 inch and keeps the collector flags", () => {
    const values = indexSnotelRows(fixture.snotelDaily);
    const actuals = fixture.actuals.filter(
      (row) => row.date >= WINDOW_FROM && row.date <= WINDOW_TO
    );
    const byKey = new Map(actuals.map((row) => [`${row.resort}|${row.date}`, row]));

    assert.equal(fixture.pilots.length, 20);
    assert.equal(actuals.length, 460);
    assert.equal(new Set(actuals.map((row) => row.resort)).size, 20);
    assert.equal(actuals.some((row) => row.date === "2026-11-28"), false);
    assert.equal(actuals.filter((row) => row.date === "2026-11-27").length, 20);
    const dates = actuals.map((row) => row.date).sort();
    assert.equal(dates[0], WINDOW_FROM);
    assert.equal(dates.at(-1), "2026-11-27");

    let compared = 0;
    for (const pilot of fixture.pilots) {
      const rows = buildObsRows({
        resort: pilot,
        values,
        firstObs: WINDOW_FROM,
        lastObs: "2026-11-27",
        fetchedAt: new Date("2026-11-28T14:00:00.000Z"),
      });
      assert.equal(rows.length, 23, pilot.key);
      for (const row of rows) {
        const expected = byKey.get(`${pilot.key}|${row.date}`);
        assert.ok(expected, `${pilot.key} ${row.date}`);
        const sensor = values.get(`${pilot.triplet}|${row.date}`);
        closeInches(row.newSnowIn, expected.newSnowIn, `${pilot.key} ${row.date} newSnow`);
        closeInches(row.snwdIn, sensor?.SNWD ?? null, `${pilot.key} ${row.date} snwd`);
        closeInches(row.wteqIn, sensor?.WTEQ ?? null, `${pilot.key} ${row.date} wteq`);
        assert.equal(row.method, expected.method);
        assert.equal(row.match, expected.match);
        assert.equal(row.triplet, expected.triplet);
        assert.equal(row.source, "snotel");
        assert.ok(row.newSnowIn == null || row.newSnowIn >= 0);
        if (expected.flag) assert.ok(row.flags.includes(expected.flag), row.flags.join("|"));
        if (row.method === "snwd_delta" && row.newSnowIn != null) {
          assert.ok(row.flags.includes(SNWD_DELTA_LOWER_BOUND_FLAG));
        } else {
          assert.equal(row.flags.includes(SNWD_DELTA_LOWER_BOUND_FLAG), false);
        }
        if (expected.flag && expected.flag.includes("fell")) {
          assert.equal(row.newSnowIn, 0);
        }
        compared += 1;
      }
    }
    assert.equal(compared, 460);
  });
});

describe("negative depth changes are clipped and flagged", () => {
  it("stores 0, keeps the fell flag, and does not turn a missing sensor into 0", () => {
    const fell = computeObsForDate({
      method: "snwd_delta",
      today: { SNWD: 7, WTEQ: 3 },
      yesterday: { SNWD: 10, WTEQ: 3.4 },
    });
    assert.equal(fell.newSnowIn, 0);
    assert.equal(fell.snwdIn, 7);
    assert.deepEqual(fell.flags, [
      SNWD_DELTA_LOWER_BOUND_FLAG,
      depthFellFlag(-3),
    ]);
    assert.match(fell.flags[1], /depth fell -3in \(settling\/melt\) -> 0/);

    const flat = computeObsForDate({
      method: "snwd_delta",
      today: { SNWD: 10, WTEQ: 4 },
      yesterday: { SNWD: 10, WTEQ: 4 },
    });
    assert.equal(flat.newSnowIn, 0);
    assert.deepEqual(flat.flags, [SNWD_DELTA_LOWER_BOUND_FLAG]);

    const gain = computeObsForDate({
      method: "snwd_delta",
      today: { SNWD: 12, WTEQ: null },
      yesterday: { SNWD: 10, WTEQ: null },
    });
    assert.equal(gain.newSnowIn, 2);
    assert.equal(gain.wteqIn, null);
    assert.deepEqual(gain.flags, [SNWD_DELTA_LOWER_BOUND_FLAG]);

    const missing = computeObsForDate({
      method: "snwd_delta",
      today: { SNWD: null, WTEQ: 2 },
      yesterday: { SNWD: 5, WTEQ: 2 },
    });
    assert.equal(missing.newSnowIn, null);
    assert.notEqual(missing.newSnowIn, 0);
    assert.deepEqual(missing.flags, ["missing SNWD"]);

    const sweFell = computeObsForDate({
      method: "swe_x10",
      today: { SNWD: null, WTEQ: 1.2 },
      yesterday: { SNWD: null, WTEQ: 1.5 },
    });
    assert.equal(sweFell.newSnowIn, 0);
    assert.deepEqual(sweFell.flags, ["SWE x10 assumed ratio (SWE fell)"]);

    const sweGain = computeObsForDate({
      method: "swe_x10",
      today: { WTEQ: 2 },
      yesterday: { WTEQ: 1.5 },
    });
    assert.equal(sweGain.newSnowIn, 5);
    assert.deepEqual(sweGain.flags, ["SWE x10 assumed ratio"]);

    const sweMissing = computeObsForDate({
      method: "swe_x10",
      today: { WTEQ: null },
      yesterday: { WTEQ: 1 },
    });
    assert.equal(sweMissing.newSnowIn, null);
    assert.deepEqual(sweMissing.flags, ["missing WTEQ"]);
  });
});

describe("revisions update the same resort-day in place", () => {
  it("replaces depth, new snow, and flags without inserting a second row", () => {
    const resort = {
      resortId: "66eb1b97cbd1c8aacee63a6f",
      triplet: "1308:UT:SNTL",
      method: "snwd_delta",
      match: "good",
    };
    const prior = { triplet: "1308:UT:SNTL", date: "2026-11-26", snwdIn: 10, wteqIn: 4 };
    const store = new Map();

    const first = buildObsRows({
      resort,
      values: indexSnotelRows([
        prior,
        { triplet: prior.triplet, date: "2026-11-27", snwdIn: 14, wteqIn: 4.4 },
      ]),
      firstObs: "2026-11-27",
      lastObs: "2026-11-27",
      fetchedAt: new Date("2026-11-28T14:00:00.000Z"),
    });
    applyObsBulkOps(store, first.map(buildObsBulkOp));
    assert.equal(store.size, 1);
    assert.equal([...store.values()][0].newSnowIn, 4);
    assert.deepEqual([...store.values()][0].flags, [SNWD_DELTA_LOWER_BOUND_FLAG]);

    const revisedDown = buildObsRows({
      resort,
      values: indexSnotelRows([
        prior,
        { triplet: prior.triplet, date: "2026-11-27", snwdIn: 8, wteqIn: 3.5 },
      ]),
      firstObs: "2026-11-27",
      lastObs: "2026-11-27",
      fetchedAt: new Date("2026-11-29T14:00:00.000Z"),
    });
    applyObsBulkOps(store, revisedDown.map(buildObsBulkOp));
    assert.equal(store.size, 1);
    const clipped = [...store.values()][0];
    assert.equal(clipped.newSnowIn, 0);
    assert.equal(clipped.snwdIn, 8);
    assert.ok(clipped.flags.includes(depthFellFlag(-2)));
    assert.equal(clipped.fetchedAt.toISOString(), "2026-11-29T14:00:00.000Z");

    const revisedUp = buildObsRows({
      resort,
      values: indexSnotelRows([
        prior,
        { triplet: prior.triplet, date: "2026-11-27", snwdIn: 16, wteqIn: 5 },
      ]),
      firstObs: "2026-11-27",
      lastObs: "2026-11-27",
      fetchedAt: new Date("2026-11-30T14:00:00.000Z"),
    });
    applyObsBulkOps(store, revisedUp.map(buildObsBulkOp));
    assert.equal(store.size, 1);
    const restored = [...store.values()][0];
    assert.equal(restored.newSnowIn, 6);
    assert.equal(restored.snwdIn, 16);
    assert.deepEqual(restored.flags, [SNWD_DELTA_LOWER_BOUND_FLAG]);
    assert.equal(restored.resortId, resort.resortId);
    assert.equal(restored.source, "snotel");
    assert.equal(restored.date, "2026-11-27");
  });

  it("logs an obsArchive run and revises through the job without a second key", async () => {
    const resort = {
      resortId: "66eb1b97cbd1c8aacee63a6f",
      name: "Alta Ski Area",
      triplet: "1308:UT:SNTL",
      method: "snwd_delta",
      match: "good",
    };
    const seed = { resorts: [resort], stations: [] };
    const store = new Map();
    const runs = [];
    let depth = 12;

    const payload = () => [{
      stationTriplet: resort.triplet,
      data: [
        {
          stationElement: { elementCode: "SNWD" },
          values: [
            { date: "2026-11-26", value: 10 },
            { date: "2026-11-27", value: depth },
          ],
        },
        {
          stationElement: { elementCode: "WTEQ" },
          values: [
            { date: "2026-11-26", value: 1 },
            { date: "2026-11-27", value: 1 },
          ],
        },
      ],
    }];

    const run = () => runObsArchive({
      now: new Date("2026-11-28T14:00:00.000Z"),
      daysBack: 1,
      seed,
      fetchPayload: async () => payload(),
      writeStations: async () => {},
      writeObs: async (rows) => applyObsBulkOps(store, rows.map(buildObsBulkOp)),
      recordRun: async (doc) => {
        runs.push(doc);
      },
      log: () => {},
    });

    const first = await run();
    assert.equal(first.ok, true);
    assert.equal(first.rows, 1);
    assert.equal([...store.values()][0].newSnowIn, 2);
    assert.equal(runs[0].job, FORECAST_INGEST_JOBS.obsArchive);
    assert.equal(runs[0].total, 1);
    assert.equal(runs[0].ok, 1);
    assert.equal(runs[0].failed, 0);

    depth = 6;
    await run();
    assert.equal(store.size, 1);
    assert.equal([...store.values()][0].newSnowIn, 0);
    assert.ok([...store.values()][0].flags.some((flag) => flag.includes("fell")));

    const failed = await runObsArchive({
      now: new Date("2026-11-28T14:00:00.000Z"),
      daysBack: 1,
      seed,
      fetchPayload: async () => {
        throw new Error("awdb down");
      },
      writeStations: async () => {},
      writeObs: async () => {
        throw new Error("should not write after a failed fetch");
      },
      recordRun: async (doc) => {
        runs.push(doc);
      },
      log: () => {},
    });
    assert.equal(failed.ok, false);
    assert.equal(store.size, 1);
    assert.equal(runs.at(-1).job, "obsArchive");
    assert.equal(runs.at(-1).failed, 1);
    assert.equal(runs.at(-1).ok, 0);
    assert.match(runs.at(-1).errorSamples[0], /awdb down/);
  });
});

describe("observation window and AWDB request", () => {
  it("excludes the incomplete local day and requests the prior depth", () => {
    const window = observationWindow(new Date("2026-11-28T14:00:00.000Z"), 20);
    assert.equal(window.end, "2026-11-28");
    assert.equal(window.begin, "2026-11-07");
    assert.equal(window.firstObs, "2026-11-08");
    assert.equal(window.lastObs, "2026-11-27");
    assert.equal(addDays(window.firstObs, 19), window.lastObs);
    assert.equal(
      mountainDate(new Date("2026-07-15T06:30:00.000Z")),
      "2026-07-15"
    );

    const url = buildAwdbUrl({
      triplets: ["814:UT:SNTL", "766:UT:SNTL"],
      begin: window.begin,
      end: window.end,
    });
    assert.match(url, /stationTriplets=814:UT:SNTL,766:UT:SNTL/);
    assert.match(url, /elements=SNWD,WTEQ/);
    assert.match(url, /duration=DAILY/);
    assert.match(url, /beginDate=2026-11-07/);
    assert.match(url, /endDate=2026-11-28/);
  });
});

describe("station seed", () => {
  it("keeps the 20 hand-checked pilots and only auto-matches stations within 10 mi", () => {
    const seed = loadObsStationSeed();
    const text = JSON.stringify(seed).toLowerCase();
    assert.equal(text.includes("opensnow"), false);

    const hand = seed.resorts.filter((row) => row.origin === "hand-checked");
    const auto = seed.resorts.filter((row) => row.origin === "auto-nearest");
    assert.equal(hand.length, 20);
    assert.equal(auto.length, 99);
    assert.equal(seed.resorts.length, 119);
    assert.equal(seed.stations.length, 96);
    assert.equal(new Set(seed.resorts.map((row) => row.resortId)).size, 119);
    assert.equal(new Set(seed.stations.map((row) => row.triplet)).size, 96);

    const byId = new Map(seed.resorts.map((row) => [row.resortId, row]));
    for (const pilot of fixture.pilots) {
      const row = byId.get(pilot.resortId);
      assert.ok(row, pilot.key);
      assert.equal(row.triplet, pilot.triplet);
      assert.equal(row.method, pilot.method);
      assert.equal(row.match, pilot.match);
      assert.equal(row.origin, "hand-checked");
    }

    const crystal = hand.find((row) => row.key === "crystal");
    assert.equal(crystal.miles, 2.1);
    assert.equal(crystal.match, "good");
    assert.deepEqual(
      hand.filter((row) => row.miles > 10).map((row) => row.key).sort(),
      ["aspen-snowmass", "killington", "mt-bachelor"]
    );

    for (const row of auto) {
      assert.ok(row.miles <= seed.maxAutoMiles);
      assert.equal(row.method, "snwd_delta");
      assert.equal(row.match, matchFromAutoMiles(row.miles));
      assert.equal(row.key, undefined);
    }

    const stationByTriplet = new Map(seed.stations.map((row) => [row.triplet, row]));
    for (const row of seed.resorts) {
      const station = stationByTriplet.get(row.triplet);
      assert.ok(station, row.triplet);
      assert.equal(station.lat, null);
      assert.equal(station.lon, null);
      assert.equal(station.network, row.triplet.split(":").at(-1));
      assert.ok(station.name);
    }
  });
});

describe("schemas reject a negative new-snow value and keep one row per day", () => {
  it("declares the unique obs key and the station triplet", () => {
    const indexes = ObsDaily.schema.indexes();
    assert.ok(indexes.some(([fields, options]) => (
      fields.resortId === 1
      && fields.source === 1
      && fields.date === 1
      && options.unique === true
    )));
    assert.equal(Station.schema.path("triplet").options.unique, true);

    const ok = new ObsDaily({
      resortId: "66eb1b97cbd1c8aacee63a6f",
      source: "snotel",
      triplet: "1308:UT:SNTL",
      date: "2026-11-27",
      snwdIn: 8,
      wteqIn: 3.5,
      newSnowIn: 0,
      method: "snwd_delta",
      match: "good",
      flags: [SNWD_DELTA_LOWER_BOUND_FLAG, depthFellFlag(-2)],
      fetchedAt: new Date("2026-11-28T14:00:00.000Z"),
    });
    assert.equal(ok.validateSync(), undefined);
    assert.equal(ok.newSnowIn, 0);

    const negative = new ObsDaily({
      resortId: "66eb1b97cbd1c8aacee63a6f",
      source: "snotel",
      triplet: "1308:UT:SNTL",
      date: "2026-11-27",
      newSnowIn: -2,
      method: "snwd_delta",
      match: "good",
      fetchedAt: new Date(),
    });
    assert.ok(negative.validateSync());

    const run = new ForecastIngestRun({
      job: "obsArchive",
      startedAt: new Date(),
      finishedAt: new Date(),
      total: 1,
      ok: 1,
      failed: 0,
    });
    assert.equal(run.validateSync(), undefined);
    assert.equal(run.job, "obsArchive");
  });
});

describe("admin observation read", () => {
  it("requires a resort id and an inclusive date range", () => {
    assert.equal(buildObsArchiveFilter({}).error, "resortId is required");
    assert.ok(buildObsArchiveFilter({ resortId: "nope" }).error);
    const built = buildObsArchiveFilter({
      resortId: "66eb1b97cbd1c8aacee63a6f",
      from: "2026-11-05",
      to: "2026-11-28",
    });
    assert.equal(built.filter.resortId, "66eb1b97cbd1c8aacee63a6f");
    assert.equal(built.filter.source, "snotel");
    assert.deepEqual(built.filter.date, { $gte: "2026-11-05", $lte: "2026-11-28" });
    assert.ok(buildObsArchiveFilter({
      resortId: "66eb1b97cbd1c8aacee63a6f",
      from: "2026-11-28",
      to: "2026-11-05",
    }).error);
  });

  it("returns the stored rows and is wired behind verifyToken and requireAdminCrm", async () => {
    const routes = readFileSync(join(root, "api/archive.routes.js"), "utf8");
    const index = readFileSync(join(root, "index.js"), "utf8");
    assert.match(routes, /archiveRouter\.get\("\/obs", verifyToken, requireAdminCrm, getObsArchive\)/);
    assert.match(index, /app\.use\("\/api\/archive", archiveRouter\)/);

    const app = express();
    app.get("/api/archive/obs", createObsArchiveHandler({
      findObs: async (filter) => {
        assert.equal(filter.resortId, "66eb1b97cbd1c8aacee63a6f");
        return [{
          resortId: filter.resortId,
          source: "snotel",
          triplet: "1308:UT:SNTL",
          date: "2026-11-27",
          snwdIn: 8,
          wteqIn: 0,
          newSnowIn: 0,
          method: "snwd_delta",
          match: "good",
          flags: [SNWD_DELTA_LOWER_BOUND_FLAG],
          fetchedAt: new Date("2026-11-28T14:00:00.000Z"),
        }];
      },
    }));
    const server = await listen(app);
    try {
      const missing = await fetch(`http://127.0.0.1:${server.address().port}/api/archive/obs`);
      assert.equal(missing.status, 400);
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/api/archive/obs?resortId=66eb1b97cbd1c8aacee63a6f&from=2026-11-05&to=2026-11-28`
      );
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.count, 1);
      assert.equal(body.data[0].newSnowIn, 0);
      assert.equal(body.data[0].wteqIn, 0);
      assert.equal(body.data[0].fetchedAt, "2026-11-28T14:00:00.000Z");
      assert.equal(body.from, "2026-11-05");
      assert.equal(body.to, "2026-11-28");
    } finally {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});

describe("ENABLE_OBS_ARCHIVE defaults off", () => {
  it("schedules 07:00 MST only when the flag is exactly true", () => {
    assert.equal(isObsArchiveEnabled({}), false);
    assert.equal(isObsArchiveEnabled({ ENABLE_OBS_ARCHIVE: "false" }), false);
    assert.equal(isObsArchiveEnabled({ ENABLE_OBS_ARCHIVE: "TRUE" }), false);
    assert.equal(isObsArchiveEnabled({ ENABLE_OBS_ARCHIVE: "1" }), false);
    assert.equal(isObsArchiveEnabled({ ENABLE_OBS_ARCHIVE: true }), false);
    assert.equal(isObsArchiveEnabled({ ENABLE_OBS_ARCHIVE: "true" }), true);

    const calls = [];
    const off = startObsArchiveCron({
      env: {},
      schedule: (...args) => calls.push(args),
      log: () => {},
    });
    assert.equal(off.scheduled, false);
    assert.equal(calls.length, 0);

    const on = startObsArchiveCron({
      env: { ENABLE_OBS_ARCHIVE: "true" },
      schedule: (...args) => calls.push(args),
      log: () => {},
    });
    assert.equal(on.scheduled, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], OBS_ARCHIVE_CRON);
    assert.equal(calls[0][2].timezone, OBS_ARCHIVE_TIMEZONE);
    assert.equal(OBS_ARCHIVE_CRON, "0 7 * * *");
    assert.equal(OBS_ARCHIVE_TIMEZONE, "MST");
  });

  it("does not enable itself and does not touch the storm cron", () => {
    const cron = readFileSync(join(root, "cron/obsArchiveCron.js"), "utf8");
    const index = readFileSync(join(root, "index.js"), "utf8");
    const storm = readFileSync(join(root, "cron/visualCrossingCron.js"), "utf8");
    const gate = readFileSync(join(root, "utils/stormAlertGate.js"), "utf8");
    const alerts = readFileSync(join(root, "services/weatherAlertService.js"), "utf8");
    const monitor = readFileSync(join(root, "services/forecastMonitor.js"), "utf8");
    const docs = readFileSync(join(root, "docs/obs-archive.md"), "utf8");

    assert.match(cron, /ENABLE_OBS_ARCHIVE === "true"/);
    assert.doesNotMatch(cron, /ENABLE_OBS_ARCHIVE\s*=\s*"true"/);
    assert.doesNotMatch(cron, /ENABLE_POWDER_ALERT_CRON|stormAlertGate|weatherAlertService/);
    assert.match(index, /startObsArchiveCron\(\)/);
    assert.doesNotMatch(index, /ENABLE_OBS_ARCHIVE\s*=/);
    assert.match(storm, /ENABLE_POWDER_ALERT_CRON === "true"/);
    assert.match(storm, /30 6 \* \* \*/);
    assert.match(storm, /15 7 \* \* \*/);
    assert.match(gate, /ENABLE_POWDER_ALERT_CRON === "true"/);
    assert.match(alerts, /isPowderAlertCronEnabled/);
    assert.match(monitor, /VISUAL_CROSSING_RUN_FILTER/);
    assert.deepEqual(VISUAL_CROSSING_RUN_FILTER, {
      job: { $ne: FORECAST_INGEST_JOBS.obsArchive },
    });
    assert.match(docs, /ENABLE_OBS_ARCHIVE/);
    assert.match(docs, /exactly `true`/);
    assert.match(docs, /07:00 MST/);
  });
});
