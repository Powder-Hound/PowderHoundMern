import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FORECAST_HUB_URL,
  forecastSlugForResort,
  forecastUrlForResort,
} from "../utils/resortForecastSlug.js";

const root = dirname(fileURLToPath(import.meta.url));
const slugs = JSON.parse(
  readFileSync(join(root, "../data/resortForecastSlugs.json"), "utf8")
);

describe("resort forecast slugs", () => {
  it("maps Winter Park, Vail, and Alta to sitemap slugs, not name-derived 404s", () => {
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a83"), "winter-park");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a7d"), "vail");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a6f"), "alta");
    assert.equal(
      forecastUrlForResort("66eb1b97cbd1c8aacee63a83"),
      "https://powalert.com/forecast/winter-park"
    );
    assert.equal(Object.values(slugs).includes("winter-park-resort"), false);
    assert.equal(Object.values(slugs).includes("fernie"), false);
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63af9"), "fernie-alpine");
  });

  it("maps the catalog gaps that the sitemap still publishes", () => {
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a8e"), "palisades-tahoe");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a70"), "snowbird");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a74"), "solitude");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a71"), "deer-valley");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a73"), "brighton");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a72"), "park-city");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a7c"), "breckenridge");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a8d"), "mammoth");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63abc"), "jackson-hole");
    assert.equal(forecastSlugForResort("66eb1b97cbd1c8aacee63a7a"), "nordic-valley");
  });

  it("falls back to the public forecast hub when the id is unmapped", () => {
    assert.equal(forecastSlugForResort("missing"), "");
    assert.equal(forecastSlugForResort(null), "");
    assert.equal(forecastUrlForResort("missing"), FORECAST_HUB_URL);
    assert.equal(FORECAST_HUB_URL.includes("utm_"), false);
  });

  it("stores one lowercase slug per resort id", () => {
    const values = Object.values(slugs);
    assert.equal(Object.keys(slugs).length, 326);
    assert.equal(new Set(values).size, values.length);
    for (const [id, slug] of Object.entries(slugs)) {
      assert.match(id, /^[a-f0-9]{24}$/);
      assert.match(slug, /^[a-z0-9-]+$/);
      assert.equal(slug.includes("/"), false);
    }
  });
});
