/**
 * One Visual Crossing timeline request per resort. A resort with a usable
 * forecastPoint is queried there; every other resort stays on Latitude/Longitude.
 * This never returns more than one coordinate pair.
 *
 * Public resort payloads expose forecastElevationFt and forecastPointLabel for
 * the point ingest actually uses.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function loadJson(relativePath) {
  return JSON.parse(readFileSync(join(root, relativePath), "utf8"));
}

const forecastPointCatalog = loadJson("data/forecastPoints.json");
const baseElevationCatalog = loadJson("data/resortBaseElevations.json");

const catalogBaseById = new Map();
const catalogBaseByCoord = new Map();
for (const record of forecastPointCatalog.resorts || []) {
  const elevationFt = finiteNumber(record?.current?.elevationFt);
  if (elevationFt == null) continue;
  if (record.resortId) catalogBaseById.set(String(record.resortId), elevationFt);
  if (record.current?.lat != null && record.current?.lon != null) {
    catalogBaseByCoord.set(
      `${record.current.lat},${record.current.lon}`,
      elevationFt
    );
  }
}

const fileBaseByCoord = new Map();
const fileBaseById = new Map();
for (const [coord, row] of Object.entries(baseElevationCatalog.byCoordinate || {})) {
  const elevationFt = finiteNumber(row?.elevationFt);
  if (elevationFt == null) continue;
  fileBaseByCoord.set(coord, elevationFt);
  if (row.resortId) fileBaseById.set(String(row.resortId), elevationFt);
}

function resortIdOf(resort) {
  if (resort?._id?.$oid) return String(resort._id.$oid);
  if (resort?.resortId != null) return String(resort.resortId);
  if (resort?._id != null) return String(resort._id);
  return "";
}

export function baseElevationFt(resort) {
  const stored = finiteNumber(resort?.baseElevationFt);
  if (stored != null) return stored;

  const id = resortIdOf(resort);
  if (id && catalogBaseById.has(id)) return catalogBaseById.get(id);
  if (id && fileBaseById.has(id)) return fileBaseById.get(id);

  const lat = finiteNumber(resort?.Latitude);
  const lon = finiteNumber(resort?.Longitude);
  if (lat != null && lon != null) {
    const keys = [`${resort.Latitude},${resort.Longitude}`, `${lat},${lon}`];
    for (const key of keys) {
      if (catalogBaseByCoord.has(key)) return catalogBaseByCoord.get(key);
      if (fileBaseByCoord.has(key)) return fileBaseByCoord.get(key);
    }
  }
  return null;
}

export function selectIngestCoordinates(resort) {
  const point = resort?.forecastPoint;
  const lat = finiteNumber(point?.lat);
  const lon = finiteNumber(point?.lon);
  if (lat != null && lon != null) {
    const label =
      typeof point.label === "string" && point.label.trim()
        ? point.label.trim()
        : "mid-mountain";
    return {
      lat,
      lon,
      usedForecastPoint: true,
      elevationFt: finiteNumber(point.elevationFt),
      label,
    };
  }
  return {
    lat: resort?.Latitude,
    lon: resort?.Longitude,
    usedForecastPoint: false,
    elevationFt: baseElevationFt(resort),
    label: "base",
  };
}

/**
 * Fields the resort and forecast pages read. Always returns both keys.
 * Elevation is the point ingest uses, falling back to the base coordinate
 * elevation when there is no mid-mountain point.
 */
export function publicForecastFields(resort) {
  const selected = selectIngestCoordinates(resort);
  let elevationFt = finiteNumber(selected.elevationFt);
  if (elevationFt == null) elevationFt = baseElevationFt(resort);
  return {
    forecastElevationFt: elevationFt,
    forecastPointLabel: selected.usedForecastPoint
      ? selected.label || "mid-mountain"
      : "base",
  };
}

export function attachPublicForecastFields(resort) {
  if (resort == null || typeof resort !== "object") return resort;
  const plain =
    typeof resort.toObject === "function"
      ? resort.toObject({ virtuals: true })
      : { ...resort };
  return {
    ...plain,
    ...publicForecastFields(plain),
  };
}

export function attachPublicForecastFieldsToList(resorts) {
  if (!Array.isArray(resorts)) return resorts;
  return resorts.map((resort) => attachPublicForecastFields(resort));
}

export function ingestCoordinatesForResorts(resorts) {
  return resorts.map((resort) => selectIngestCoordinates(resort));
}
