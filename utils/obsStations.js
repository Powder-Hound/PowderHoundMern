import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Catalog auto-nearest stations farther than this are not archived. */
export const MAX_AUTO_MILES = 10;

/**
 * Hand-checked "good" matches are all at or under 2.3 mi and "moderate"
 * starts at 3.0 mi. Unreviewed auto-nearest stations use that gap.
 */
export const AUTO_GOOD_MILES = 2.5;

export function matchFromAutoMiles(miles, {
  maxMiles = MAX_AUTO_MILES,
  goodMiles = AUTO_GOOD_MILES,
} = {}) {
  if (miles == null || Number(miles) > maxMiles) return "weak";
  if (Number(miles) <= goodMiles) return "good";
  return "moderate";
}

export function loadObsStationSeed() {
  const path = join(
    dirname(fileURLToPath(import.meta.url)),
    "../data/obsStationSeed.json"
  );
  return JSON.parse(readFileSync(path, "utf8"));
}
