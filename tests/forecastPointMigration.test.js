import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  applyForecastPoint,
  applyGuard,
  planForecastPointMigration,
} from "../utils/forecastPointMigration.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const catalog = JSON.parse(readFileSync(join(root, "data/forecastPoints.json"), "utf8"));
const seed = JSON.parse(readFileSync(join(root, "data/resorts.json"), "utf8"));

describe("forecast point migration", () => {
  it("matches every catalog resort by id and name and changes each once", () => {
    const plan = planForecastPointMigration(seed, catalog.resorts);
    assert.equal(catalog.resorts.length, 343);
    assert.equal(plan.changes.length, 343);
    assert.equal(plan.unchanged.length, 0);
    assert.equal(plan.missing.length, 0);
    assert.equal(plan.nameMismatches.length, 0);
    assert.equal(catalog.skipped.length, 3);
    assert.deepEqual(
      catalog.skipped.map((row) => row.resortName).sort(),
      ["Moose Mountain Ski Resort", "Sky Valley Resort", "The Summit at Snoqualmie"]
    );
    assert.equal(
      catalog.resorts.filter((row) => row.country === "Japan").length,
      19
    );
    assert.ok(
      catalog.resorts.every(
        (row) =>
          row.forecastPoint.label === "mid-mountain" &&
          Number.isFinite(row.forecastPoint.lat) &&
          Number.isFinite(row.forecastPoint.lon) &&
          Number.isFinite(row.forecastPoint.elevationFt) &&
          typeof row.forecastPoint.source === "string" &&
          row.forecastPoint.source.includes("OpenStreetMap")
      )
    );
  });

  it("is idempotent and does not move the stored base coordinates", () => {
    const targets = new Map(catalog.resorts.map((record) => [record.resortId, record]));
    const resorts = seed.filter(
      (resort) => resort._id?.$oid && targets.has(resort._id.$oid)
    );
    const once = resorts.map((resort) =>
      applyForecastPoint(resort, targets.get(resort._id.$oid))
    );
    const twice = once.map((resort) =>
      applyForecastPoint(resort, targets.get(resort._id.$oid))
    );

    assert.equal(once.length, 343);
    once.forEach((resort, index) => {
      assert.equal(resort.Latitude, resorts[index].Latitude);
      assert.equal(resort.Longitude, resorts[index].Longitude);
      assert.deepEqual(resort.forecastPoint, twice[index].forecastPoint);
      assert.equal(resort.baseElevationFt, twice[index].baseElevationFt);
    });

    const again = planForecastPointMigration(once, catalog.resorts);
    assert.equal(again.changes.length, 0);
    assert.equal(again.unchanged.length, 343);
    assert.equal(again.missing.length, 0);
  });

  it("does not update a resort when the seed name does not match the id", () => {
    const record = catalog.resorts[0];
    const plan = planForecastPointMigration(
      [
        {
          _id: { $oid: record.resortId },
          resortName: "Not The Resort",
          Latitude: 1,
          Longitude: 2,
        },
      ],
      [record]
    );
    assert.equal(plan.changes.length, 0);
    assert.equal(plan.nameMismatches.length, 1);
  });

  it("stays a dry-run unless apply is explicitly confirmed", () => {
    assert.deepEqual(applyGuard(["--help"]), { apply: false });
    assert.equal(applyGuard(["--apply"]).apply, false);
    assert.match(applyGuard(["--apply"]).reason, /confirm/);
    assert.equal(applyGuard(["--apply", "--confirm"]).apply, true);
  });

  it("the migration script defaults to dry-run and reads MONGODB_URI only on apply", () => {
    const script = readFileSync(join(root, "scripts/migrateForecastPoints.js"), "utf8");
    assert.match(script, /Dry-run only/);
    assert.match(script, /MONGODB_URI/);
    assert.match(script, /--apply/);
    assert.match(script, /--confirm/);
    assert.match(script, /if \(!guard\.apply\)/);
    assert.match(script, /No database writes/);
  });
});
