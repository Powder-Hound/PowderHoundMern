import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  attachPublicForecastFields,
  ingestCoordinatesForResorts,
  publicForecastFields,
  selectIngestCoordinates,
} from "../utils/forecastPoint.js";
import { toHarvestResort } from "../controllers/resort.controller.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const parkCity = {
  _id: "66eb1b97cbd1c8aacee63a72",
  resortName: "Park City Mountain Resort",
  Latitude: 40.6514,
  Longitude: -111.5077,
};

const parkCityMid = {
  lat: 40.6442644,
  lon: -111.5385011,
  elevationFt: 8389,
  label: "mid-mountain",
  source: "OpenStreetMap way 398430290",
};

describe("selectIngestCoordinates", () => {
  it("uses the forecast point when lat and lon are present", () => {
    const selected = selectIngestCoordinates({
      ...parkCity,
      forecastPoint: parkCityMid,
    });
    assert.equal(selected.lat, 40.6442644);
    assert.equal(selected.lon, -111.5385011);
    assert.equal(selected.usedForecastPoint, true);
    assert.equal(selected.elevationFt, 8389);
    assert.equal(selected.label, "mid-mountain");
  });

  it("falls back to the stored base coordinates when forecastPoint is missing", () => {
    const selected = selectIngestCoordinates(parkCity);
    assert.equal(selected.lat, 40.6514);
    assert.equal(selected.lon, -111.5077);
    assert.equal(selected.usedForecastPoint, false);
    assert.equal(selected.label, "base");
    assert.equal(selected.elevationFt, 6979);
    assert.deepEqual(
      {
        lat: selectIngestCoordinates({ ...parkCity, forecastPoint: null }).lat,
        lon: selectIngestCoordinates({ ...parkCity, forecastPoint: null }).lon,
        usedForecastPoint: selectIngestCoordinates({
          ...parkCity,
          forecastPoint: null,
        }).usedForecastPoint,
      },
      { lat: 40.6514, lon: -111.5077, usedForecastPoint: false }
    );
  });

  it("falls back when the forecast point is only partly set or not numeric", () => {
    assert.equal(
      selectIngestCoordinates({
        ...parkCity,
        forecastPoint: { lat: 40.64, label: "mid-mountain" },
      }).usedForecastPoint,
      false
    );
    assert.equal(
      selectIngestCoordinates({
        ...parkCity,
        forecastPoint: { lat: "nope", lon: -111.5 },
      }).usedForecastPoint,
      false
    );
  });

  it("returns one coordinate pair per resort, so ingest call count does not grow", () => {
    const resorts = [
      parkCity,
      {
        ...parkCity,
        resortName: "Alta Ski Area",
        forecastPoint: { lat: 40.5745018, lon: -111.6238689 },
      },
      { ...parkCity, resortName: "Vail", forecastPoint: {} },
    ];
    const selected = ingestCoordinatesForResorts(resorts);
    assert.equal(selected.length, resorts.length);
    assert.equal(selected.filter((point) => point.usedForecastPoint).length, 1);
  });
});

describe("publicForecastFields", () => {
  it("exposes mid-mountain elevation and label on the resort object", () => {
    assert.deepEqual(
      publicForecastFields({
        ...parkCity,
        forecastPoint: parkCityMid,
      }),
      { forecastElevationFt: 8389, forecastPointLabel: "mid-mountain" }
    );
  });

  it("falls back to the base coordinate elevation and the base label", () => {
    assert.deepEqual(publicForecastFields(parkCity), {
      forecastElevationFt: 6979,
      forecastPointLabel: "base",
    });
    assert.deepEqual(
      publicForecastFields({ ...parkCity, baseElevationFt: 7001 }),
      { forecastElevationFt: 7001, forecastPointLabel: "base" }
    );
    assert.deepEqual(
      publicForecastFields({
        resortName: "Beaver Mountain",
        Latitude: 41.9684,
        Longitude: -111.5417,
      }),
      { forecastElevationFt: 7264, forecastPointLabel: "base" }
    );
  });

  it("attaches the contract fields onto a resort object", () => {
    const decorated = attachPublicForecastFields({
      ...parkCity,
      forecastPoint: parkCityMid,
    });
    assert.equal(decorated.forecastElevationFt, 8389);
    assert.equal(decorated.forecastPointLabel, "mid-mountain");
    assert.equal(decorated.resortName, "Park City Mountain Resort");
  });
});

describe("daily ingest still calls Visual Crossing once per resort", () => {
  it("updateWeatherData fetches the selected point and still matches the base resort", () => {
    const source = readFileSync(join(root, "utils/updateWeatherData.js"), "utf8");
    assert.equal(source.match(/fetchFn\(/g).length, 1);
    assert.match(source, /selectIngestCoordinates\(resort\)/);
    assert.match(source, /fetchFn\(point\.lat, point\.lon\)/);
    assert.match(source, /Resort\.findById\(resort\.resortId\)/);
    assert.match(source, /Latitude: resort\.Latitude/);
    assert.doesNotMatch(source, /Latitude: point\.lat/);
  });

  it("the resort query used by the cron includes forecastPoint", () => {
    const source = readFileSync(join(root, "utils/mongoResortHelper.js"), "utf8");
    assert.match(source, /forecastPoint: 1/);
  });
});

describe("resort API responses used by forecast pages", () => {
  it("attaches forecastElevationFt and forecastPointLabel on resort payloads", () => {
    const controller = readFileSync(
      join(root, "controllers/resort.controller.js"),
      "utf8"
    );
    assert.match(controller, /attachPublicForecastFields/);
    assert.match(controller, /forecastElevationFt/);
    assert.match(controller, /forecastPointLabel/);
    const helper = readFileSync(join(root, "utils/forecastPoint.js"), "utf8");
    assert.match(helper, /forecastElevationFt/);
    assert.match(helper, /forecastPointLabel/);
  });
});

describe("GET /api/resorts/harvest", () => {
  it("includes forecastElevationFt and forecastPointLabel with the same semantics as full resort documents", () => {
    const mid = toHarvestResort({
      ...parkCity,
      State: "Utah",
      Ikon: false,
      Epic: true,
      Indy: false,
      "Mountain Collective": false,
      forecastPoint: parkCityMid,
    });
    assert.equal(mid.forecastElevationFt, 8389);
    assert.equal(mid.forecastPointLabel, "mid-mountain");
    assert.equal(mid.resortName, "Park City Mountain Resort");
    assert.equal(mid.Latitude, undefined);
    assert.equal(mid.forecastPoint, undefined);

    const base = toHarvestResort({
      ...parkCity,
      State: "Utah",
      Ikon: false,
      Epic: true,
      Indy: false,
      "Mountain Collective": false,
    });
    assert.equal(base.forecastElevationFt, 6979);
    assert.equal(base.forecastPointLabel, "base");
    assert.deepEqual(publicForecastFields(parkCity), {
      forecastElevationFt: base.forecastElevationFt,
      forecastPointLabel: base.forecastPointLabel,
    });
  });

  it("queries the stored forecast point and returns the two public fields", () => {
    const controller = readFileSync(
      join(root, "controllers/resort.controller.js"),
      "utf8"
    );
    const harvest = controller.slice(
      controller.indexOf("const HARVEST_RESORT_FIELDS"),
      controller.indexOf("export const getAllResorts")
    );
    assert.match(harvest, /forecastPoint: 1/);
    assert.match(harvest, /baseElevationFt: 1/);
    assert.match(harvest, /toHarvestResort/);
    assert.match(harvest, /forecastElevationFt: decorated.forecastElevationFt/);
    assert.match(harvest, /forecastPointLabel: decorated.forecastPointLabel/);
    const routes = readFileSync(join(root, "api/resort.routes.js"), "utf8");
    assert.match(routes, /resortRouter\.get\("\/harvest", getHarvestResorts\)/);
  });
});
