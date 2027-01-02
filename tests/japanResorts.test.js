import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { fetchVisualCrossing } from "../externalAPI/visualCrossingAPI.js";
import { loadJapanResorts } from "../scripts/seedJapanResorts.js";
import {
  JAPAN_PREFECTURES,
  formatJapanSeedReport,
  planJapanResortUpserts,
  validateJapanCatalog,
} from "../utils/japanResortSeed.js";
import {
  buildVisualCrossingTimelineUrl,
  timezoneForCoordinates,
  visualCrossingDateWindow,
} from "../utils/visualCrossingForecast.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), "utf8"));
}

describe("Japan resort catalog", () => {
  const japan = loadJapanResorts();
  const all = loadJson("data/resorts.json");

  it("adds the major Japan resorts with prefectures, east longitudes, and 2026-27 pass tags", () => {
    assert.equal(validateJapanCatalog(japan).length, 0);
    assert.equal(japan.length, 19);

    const byName = Object.fromEntries(japan.map((row) => [row.resortName, row]));
    assert.equal(byName["Niseko United"].Ikon, true);
    assert.equal(byName["Niseko United"]["Mountain Collective"], true);
    assert.equal(byName["Furano Ski Resort"].Ikon, true);
    assert.equal(byName["Rusutsu Resort"].Epic, true);
    assert.equal(byName["Hakuba Valley (Happo-One)"].Epic, true);
    assert.equal(byName["Kamui Ski Links"].Indy, true);
    assert.equal(byName["Kiroro Resort"].Indy, false);
    assert.equal(byName["Myoko Kogen (Akakura)"].Ikon, false);
    assert.equal(byName["Myoko Suginohara"].Ikon, true);
    assert.equal(byName["Lotte Arai Resort"].Ikon, true);
    assert.equal(byName["Madarao Mountain Resort"].Ikon, true);
    assert.equal(byName["Shiga Kogen"].Ikon, true);
    assert.equal(byName["Appi Kogen"].Ikon, true);
    assert.equal(byName["Zao Onsen"].Ikon, true);
    assert.equal(byName["Nozawa Onsen"].Ikon, false);
    assert.equal(byName["Naeba Ski Resort"].Epic, false);
    assert.equal(byName["Kagura Ski Resort"].Ikon, false);

    for (const row of japan) {
      assert.equal(row.Country, "Japan");
      assert.ok(JAPAN_PREFECTURES.includes(row.State), row.State);
      assert.ok(row.Latitude > 24 && row.Latitude < 46.5);
      assert.ok(row.Longitude > 122 && row.Longitude < 146);
      assert.match(row.Website, /^https:\/\//);
      assert.equal(row.forecastPoint.label, "mid-mountain");
      assert.ok(row.forecastPoint.lat > 24 && row.forecastPoint.lat < 46.5);
      assert.ok(row.forecastPoint.lon > 122 && row.forecastPoint.lon < 146);
      assert.ok(Number.isFinite(row.forecastPoint.elevationFt));
      assert.match(row.forecastPoint.source, /OpenStreetMap/);
    }
  });

  it("keeps the existing United States and Canada catalog intact", () => {
    const countries = all.reduce((counts, row) => {
      counts[row.Country] = (counts[row.Country] || 0) + 1;
      return counts;
    }, {});
    assert.equal(countries["United States"], 311);
    assert.equal(countries.Canada, 16);
    assert.equal(countries.Japan, 19);
    assert.equal(all.length, 346);

    const japanIds = new Set(japan.map((row) => row._id.$oid));
    const northAmerica = all.filter((row) => row.Country !== "Japan");
    assert.equal(northAmerica.length, 327);
    assert.ok(northAmerica.every((row) => !japanIds.has(row._id?.$oid)));
  });
});

describe("Japan resort seed planner", () => {
  const japan = loadJapanResorts();

  it("inserts every Japan resort on an empty or North America-only collection", () => {
    const existing = loadJson("data/resorts.json").filter(
      (row) => row.Country !== "Japan"
    );
    const plan = planJapanResortUpserts(japan, existing);
    assert.equal(plan.errors.length, 0);
    assert.equal(plan.insertCount, 19);
    assert.equal(plan.updateCount, 0);
    assert.match(formatJapanSeedReport(plan), /dry-run: no Mongo writes/);
  });

  it("is idempotent after the Japan rows already exist", () => {
    const plan = planJapanResortUpserts(japan, japan);
    assert.equal(plan.errors.length, 0);
    assert.equal(plan.insertCount, 0);
    assert.equal(plan.updateCount, 0);
    assert.equal(plan.unchangedCount, 19);
  });

  it("updates pass flags without touching a United States namesake", () => {
    const stale = {
      ...japan[0],
      Ikon: false,
      "Mountain Collective": false,
    };
    const us = {
      _id: { $oid: "66eb1b97cbd1c8aacee63a77" },
      resortName: "Niseko United",
      Country: "United States",
      State: "Utah",
    };
    const plan = planJapanResortUpserts([japan[0]], [stale, us]);
    assert.equal(plan.insertCount, 0);
    assert.equal(plan.updateCount, 1);
    assert.equal(plan.updates[0].set.Ikon, true);
    assert.equal(plan.updates[0].set.Country, "Japan");
  });
});

describe("Japan forecast coordinates and timezone", () => {
  it("uses Asia/Tokyo for Japan ski coordinates and leaves Colorado on the server clock", () => {
    assert.equal(timezoneForCoordinates(42.8628, 140.7), "Asia/Tokyo");
    assert.equal(timezoneForCoordinates(36.7025, 137.8368), "Asia/Tokyo");
    assert.equal(timezoneForCoordinates(39.5022, -106.1497), null);
    assert.equal(timezoneForCoordinates(51.0217, -118.1973), null);
  });

  it("builds a 15-day Japan window from the Tokyo calendar date", () => {
    const now = new Date("2026-12-24T16:00:00.000Z");
    const japan = visualCrossingDateWindow(now, "Asia/Tokyo");
    assert.equal(japan.startDate, "2026-12-24");
    assert.equal(japan.endDate, "2027-01-08");
    assert.equal(
      (Date.parse(`${japan.endDate}T00:00:00Z`) -
        Date.parse(`${japan.startDate}T00:00:00Z`)) /
        86400000,
      15
    );
  });

  it("requests Visual Crossing with Niseko latitude and east longitude", async () => {
    const originalLog = console.log;
    console.log = () => {};
    let requested = "";
    try {
      const data = await fetchVisualCrossing(42.8628, 140.7, async (url) => {
        requested = url;
        return {
          ok: true,
          json: async () => ({
            units: "metric",
            days: [
              {
                datetime: "2026-12-25",
                snow: 12,
                snowdepth: 80,
                temp: -6,
                tempmax: -3,
                tempmin: -9,
              },
            ],
          }),
        };
      });
      assert.match(requested, /\/42\.8628,140\.7\//);
      assert.equal(data.forecast[0].snow.value, 12);
      assert.equal(data.uom, "metric");
    } finally {
      console.log = originalLog;
    }

    const url = buildVisualCrossingTimelineUrl({
      lat: 42.8628,
      long: 140.7,
      startDate: "2026-12-24",
      endDate: "2027-01-08",
      apiKey: "test-key",
    });
    assert.match(url, /timeline\/42\.8628,140\.7\/2026-12-24\/2027-01-08/);
  });
});

describe("Japan resort API fields", () => {
  it("returns Country on harvest and accepts a country query", () => {
    const controller = readFileSync(
      join(root, "controllers/resort.controller.js"),
      "utf8"
    );
    assert.match(controller, /Country: 1/);
    assert.match(controller, /Country: decorated\.Country/);
    assert.match(controller, /query\.Country = req\.query\.country/);
    assert.match(
      controller,
      /!req\.query\.name && !req\.query\.state && !req\.query\.country/
    );
  });

  it("does not assume west-hemisphere longitudes in the forecast ingest path", () => {
    const updateWeather = readFileSync(
      join(root, "utils/updateWeatherData.js"),
      "utf8"
    );
    const helper = readFileSync(join(root, "utils/mongoResortHelper.js"), "utf8");
    assert.match(updateWeather, /selectIngestCoordinates\(resort\)/);
    assert.match(updateWeather, /fetchFn\(point\.lat, point\.lon\)/);
    assert.doesNotMatch(updateWeather, /Longitude\s*<\s*0|Country === ["']United States["']/);
    assert.doesNotMatch(helper, /Country === ["']United States["']|Longitude\s*<\s*0/);
  });
});
