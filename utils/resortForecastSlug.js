/**
 * Resort id -> public /forecast/{slug} path.
 * data/resortForecastSlugs.json is the client catalog
 * (Powder-Hound/PowAlertClient src/data/resort-catalog.json) plus hills
 * that catalog missed, kept only when the slug is on
 * https://powalert.com/sitemap.xml. Name-derived slugs are not used:
 * resortNameToSlug("Winter Park Resort") is winter-park-resort, which 404s.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUGS = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../data/resortForecastSlugs.json"),
    "utf8"
  )
);

export const FORECAST_HUB_URL = "https://powalert.com/forecast";

export function forecastSlugForResort(resortId) {
  if (resortId == null || resortId === "") return "";
  const slug = SLUGS[String(resortId)];
  return typeof slug === "string" ? slug : "";
}

export function forecastUrlForResort(resortId) {
  const slug = forecastSlugForResort(resortId);
  if (!slug) return FORECAST_HUB_URL;
  return `${FORECAST_HUB_URL}/${slug}`;
}
