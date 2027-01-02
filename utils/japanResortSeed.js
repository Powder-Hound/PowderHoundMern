/**
 * Idempotent Japan resort upsert planner.
 * Matches an existing row by stable _id, then by resortName + Country.
 * Never deletes or rewrites United States / Canada resorts.
 */

export const JAPAN_COUNTRY = "Japan";

export const JAPAN_PREFECTURES = [
  "Hokkaido",
  "Nagano",
  "Niigata",
  "Iwate",
  "Yamagata",
];

const REQUIRED_FIELDS = [
  "resortName",
  "State",
  "City",
  "Website",
  "Latitude",
  "Longitude",
  "Country",
];

export function resortObjectId(resort) {
  const raw = resort?._id?.$oid || resort?._id;
  return raw == null || raw === "" ? "" : String(raw);
}

export function japanResortDocument(resort) {
  return {
    resortName: resort.resortName,
    State: resort.State,
    City: resort.City,
    Website: resort.Website,
    snowStick: resort.snowStick || "",
    Latitude: Number(resort.Latitude),
    Longitude: Number(resort.Longitude),
    Ikon: Boolean(resort.Ikon),
    Epic: Boolean(resort.Epic),
    "Mountain Collective": Boolean(resort["Mountain Collective"]),
    Indy: Boolean(resort.Indy),
    Country: JAPAN_COUNTRY,
    Image: resort.Image || "",
    forecastPoint: resort.forecastPoint || null,
  };
}

export function validateJapanResort(resort) {
  const errors = [];
  for (const field of REQUIRED_FIELDS) {
    if (resort?.[field] == null || resort[field] === "") {
      errors.push(`${resort?.resortName || "unknown"} missing ${field}`);
    }
  }
  if (resort?.Country !== JAPAN_COUNTRY) {
    errors.push(`${resort?.resortName || "unknown"} Country must be Japan`);
  }
  if (!JAPAN_PREFECTURES.includes(resort?.State)) {
    errors.push(`${resort?.resortName || "unknown"} State must be a Japan prefecture`);
  }
  const lat = Number(resort?.Latitude);
  const lon = Number(resort?.Longitude);
  if (!Number.isFinite(lat) || lat < 24 || lat > 46.5) {
    errors.push(`${resort?.resortName || "unknown"} Latitude is outside Japan`);
  }
  if (!Number.isFinite(lon) || lon < 122 || lon > 146) {
    errors.push(`${resort?.resortName || "unknown"} Longitude is outside Japan`);
  }
  if (!resortObjectId(resort)) {
    errors.push(`${resort?.resortName || "unknown"} missing stable _id`);
  }
  return errors;
}

export function validateJapanCatalog(resorts) {
  const errors = [];
  const ids = new Set();
  const names = new Set();
  const coords = new Set();
  for (const resort of resorts || []) {
    errors.push(...validateJapanResort(resort));
    const id = resortObjectId(resort);
    const name = String(resort?.resortName || "");
    const key = `${resort?.Latitude},${resort?.Longitude}`;
    if (id && ids.has(id)) errors.push(`duplicate _id ${id}`);
    if (name && names.has(name)) errors.push(`duplicate resortName ${name}`);
    if (coords.has(key)) errors.push(`duplicate coordinates ${key}`);
    if (id) ids.add(id);
    if (name) names.add(name);
    coords.add(key);
  }
  return errors;
}

function samePassFlags(existing, next) {
  return (
    Boolean(existing.Ikon) === next.Ikon &&
    Boolean(existing.Epic) === next.Epic &&
    Boolean(existing["Mountain Collective"]) === next["Mountain Collective"] &&
    Boolean(existing.Indy) === next.Indy
  );
}

function needsUpdate(existing, next) {
  return (
    existing.resortName !== next.resortName ||
    existing.State !== next.State ||
    existing.City !== next.City ||
    existing.Website !== next.Website ||
    (existing.snowStick || "") !== next.snowStick ||
    Number(existing.Latitude) !== next.Latitude ||
    Number(existing.Longitude) !== next.Longitude ||
    existing.Country !== next.Country ||
    (existing.Image || "") !== next.Image ||
    !samePassFlags(existing, next) ||
    !sameForecastPoint(existing.forecastPoint, next.forecastPoint)
  );
}

function sameForecastPoint(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    left.lat === right.lat &&
    left.lon === right.lon &&
    left.elevationFt === right.elevationFt &&
    left.label === right.label &&
    left.source === right.source
  );
}

export function planJapanResortUpserts(japanResorts, existingResorts = []) {
  const errors = validateJapanCatalog(japanResorts);
  const existing = Array.isArray(existingResorts) ? existingResorts : [];
  const byId = new Map(existing.map((row) => [resortObjectId(row), row]));
  const byJapanName = new Map(
    existing
      .filter((row) => row?.Country === JAPAN_COUNTRY)
      .map((row) => [row.resortName, row])
  );

  const inserts = [];
  const updates = [];
  const unchanged = [];

  for (const resort of japanResorts || []) {
    const id = resortObjectId(resort);
    const next = japanResortDocument(resort);
    const match = byId.get(id) || byJapanName.get(resort.resortName) || null;
    if (!match) {
      inserts.push({ _id: id, ...next });
      continue;
    }
    if (match.Country && match.Country !== JAPAN_COUNTRY) {
      errors.push(
        `${resort.resortName} matched a ${match.Country} resort; refusing to overwrite`
      );
      continue;
    }
    if (needsUpdate(match, next)) {
      updates.push({
        filterId: resortObjectId(match) || id,
        set: next,
      });
    } else {
      unchanged.push(resort.resortName);
    }
  }

  return {
    errors,
    inserts,
    updates,
    unchanged,
    insertCount: inserts.length,
    updateCount: updates.length,
    unchangedCount: unchanged.length,
  };
}

export function formatJapanSeedReport(plan, { write = false } = {}) {
  const lines = [
    `Japan resorts: ${plan.insertCount + plan.updateCount + plan.unchangedCount}`,
    `insert: ${plan.insertCount}`,
    `update: ${plan.updateCount}`,
    `unchanged: ${plan.unchangedCount}`,
  ];
  if (plan.errors.length) {
    lines.push(`errors: ${plan.errors.length}`);
    for (const error of plan.errors) lines.push(`- ${error}`);
  }
  lines.push(write ? "write: upserts applied" : "dry-run: no Mongo writes");
  return lines.join("\n");
}
