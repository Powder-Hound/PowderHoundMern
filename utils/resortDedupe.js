import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resort-catalog duplicate detection and the pure half of the dedupe migration.
 * Classification never writes. The CLI in scripts/dedupeResorts.js is dry-run
 * unless --write is passed.
 *
 * CERTAIN groups are the only ones the migration rewrites. REVIEW groups are
 * reported and left untouched. Same-name resorts in different states
 * (Crystal Mountain WA vs MI) are not pairs.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const PROXIMITY_KM = 3;
export const REVIEW_CLOSE_KM = 5;
export const REVIEW_FAR_KM = 100;

/** Trailing words removed for comparison. Longest first. */
export const GENERIC_SUFFIXES = [
  "ski and snowboard resort",
  "ski and snowboard area",
  "ski and snowboard",
  "ski and board resort",
  "ski and board",
  "mountain resort",
  "ski resort",
  "ski area",
  "snowboard resort",
  "resort",
];

/**
 * Suffixes used for display-name choice. "mountain resort" is intentionally
 * absent so "Whiteface Mountain Resort" shortens to "Whiteface Mountain"
 * instead of "Whiteface".
 */
const DISPLAY_SUFFIXES = GENERIC_SUFFIXES.filter(
  (suffix) => suffix !== "mountain resort"
);

const PASS_FIELDS = ["Ikon", "Epic", "Indy", "Mountain Collective"];

/** 2026-27 Ikon destination page: Ikon and Ikon Base are unlimited, no blackouts. */
export const IKON_ARAPAHOE_URL =
  "https://www.ikonpass.com/en/destinations/arapahoe-basin";
export const ARAPAHOE_KEPT_ID = "66eb1b97cbd1c8aacee63a84";
export const ARAPAHOE_DROPPED_ID = "67b0fae68ff4e2851cea446a";
export const ARAPAHOE_2026_PASSES = {
  Ikon: true,
  Epic: false,
  Indy: false,
  "Mountain Collective": false,
};

/** Current Indy partner directory sold with 26/27 passes. */
export const INDY_RESORTS_URL = "https://www.indyskipass.com/our-resorts";
export const INDY_LOST_TRAIL_URL =
  "https://www.indyskipass.com/our-resorts/lost-trail-powder-mountain";
export const INDY_ENCHANTED_FOREST_URL =
  "https://www.indyskipass.com/our-resorts/enchanted-forest-xc";
export const LOST_TRAIL_KEPT_ID = "66eb1b97cbd1c8aacee63ac7";
export const RED_RIVER_KEPT_ID = "66eb1b97cbd1c8aacee63ab8";

const EXTERNAL_ID_FIELDS = [
  "opensnowSlug",
  "openSnowSlug",
  "opensnowId",
  "openSnowId",
  "visualCrossingId",
  "visualCrossingLocation",
  "vcSlug",
];

const SKIP_WALK_KEYS = new Set([
  "_id",
  "password",
  "phoneNumber",
  "phoneVerifySID",
  "email",
  "message",
  "smsMessage",
  "emailMessage",
  "pushToken",
  "phone",
]);

const DEDUPE_ARRAY_PATHS = new Set([
  "resortPreference.resorts",
  "failedIds",
]);

export const REFERENCE_COLLECTIONS = [
  {
    collection: "users",
    field: "resortPreference.resorts",
    note: "Followed resorts. Remapped and de-duplicated so a user follows the kept id once.",
  },
  {
    collection: "users",
    field: "alertThreshold",
    note: "Global snowfall thresholds, not a per-resort map. Walked so an unexpected per-resort value is remapped. No SMS copy is edited.",
  },
  {
    collection: "forecastSnapshots",
    field: "resortId",
    note: "Unique per source, resort, issue time or run day, and target date. A colliding vintage on the kept id is kept and the dropped row is deleted.",
  },
  {
    collection: "resortWeatherData",
    field: "resortId",
    note: "Live Visual Crossing forecast. If both ids have a row, the newer lastChecked survives on the kept id.",
  },
  {
    collection: "expediaLinks",
    field: "resortId",
    note: "Creator links. Link URLs are unioned onto one document for the kept id.",
  },
  {
    collection: "notifications",
    field: "resortId",
    note: "Alert history. resortId is remapped. Message text is not rewritten.",
  },
  {
    collection: "stormAlertStates",
    field: "resortId",
    note: "Per-user storm memory. resortId only. If the kept id already has the same user and storm start, the dropped row is deleted.",
  },
  {
    collection: "obsDaily",
    field: "resortId",
    note: "Observation archive. Unique per resort, source, and date. The kept id's row wins a collision.",
  },
  {
    collection: "forecastIngestRuns",
    field: "failedIds",
    note: "String resort ids inside failedIds are remapped and de-duplicated.",
  },
  {
    collection: "admin_audit",
    field: "filters",
    note: "CRM audit filters that stored a resort id are remapped.",
  },
];

let cachedHiddenIds;

export function normalizeState(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

export function normalizeCity(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

/** Lowercase, strip punctuation, expand mt/mtn/st. Does not remove suffixes. */
export function canonicalResortText(name) {
  let text = String(name ?? "")
    .toLowerCase()
    .replace(/['’.]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  text = text
    .replace(/\bmtn\b/g, "mountain")
    .replace(/\bmts\b/g, "mountains")
    .replace(/\bmt\b/g, "mount")
    .replace(/\bst\b/g, "saint")
    .replace(/\s+/g, " ")
    .trim();
  return text;
}

export function stripSuffixes(text, suffixes = GENERIC_SUFFIXES) {
  let current = String(text ?? "").trim();
  let guard = 0;
  while (guard++ < 6) {
    let stripped = false;
    for (const suffix of suffixes) {
      if (
        current.endsWith(` ${suffix}`) &&
        current.length > suffix.length + 3
      ) {
        current = current.slice(0, -(suffix.length + 1)).trim();
        stripped = true;
      }
    }
    if (!stripped) break;
  }
  return current;
}

/** Keys used to decide that two display names are the same resort. */
export function resortNameKeys(name) {
  const light = canonicalResortText(name);
  if (!light) return [];
  const keys = new Set([light, stripSuffixes(light), stripSuffixes(light, DISPLAY_SUFFIXES)]);
  return [...keys].filter((key) => key.length >= 3);
}

export function normalizeResortName(name) {
  const keys = resortNameKeys(name);
  const stripped = keys.map((key) => stripSuffixes(key)).sort((a, b) => a.length - b.length);
  return stripped[0] || canonicalResortText(name);
}

export function websiteHost(url) {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  try {
    const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    return new URL(withProtocol).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

export function distanceKm(a, b) {
  const lat1 = Number(a?.Latitude ?? a?.lat);
  const lon1 = Number(a?.Longitude ?? a?.lon);
  const lat2 = Number(b?.Latitude ?? b?.lat);
  const lon2 = Number(b?.Longitude ?? b?.lon);
  if (![lat1, lon1, lat2, lon2].every((value) => Number.isFinite(value))) {
    return null;
  }
  if ((lat1 === 0 && lon1 === 0) || (lat2 === 0 && lon2 === 0)) return null;
  const toRad = (degrees) => (degrees * Math.PI) / 180;
  const earthKm = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const angle =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * earthKm * Math.asin(Math.min(1, Math.sqrt(angle)));
}

export function objectIdTimeMs(id) {
  const hex = String(id ?? "");
  if (!/^[a-f0-9]{24}$/i.test(hex)) return Number.POSITIVE_INFINITY;
  return Number.parseInt(hex.slice(0, 8), 16) * 1000;
}

export function resortIdOf(resort) {
  if (!resort) return "";
  if (typeof resort.id === "string" && resort.id) return resort.id;
  if (typeof resort._id === "string") return resort._id;
  if (resort._id?.$oid) return String(resort._id.$oid);
  if (resort._id != null && typeof resort._id.toString === "function") {
    const text = String(resort._id);
    if (/^[a-f0-9]{24}$/i.test(text)) return text;
  }
  return "";
}

export function collectExternalIds(resort) {
  const ids = [];
  for (const field of EXTERNAL_ID_FIELDS) {
    const value = resort?.[field];
    if (value != null && String(value).trim()) {
      ids.push(`${field}:${String(value).trim().toLowerCase()}`);
    }
  }
  if (Array.isArray(resort?.sources)) {
    for (const source of resort.sources) {
      if (source?.id != null && String(source.id).trim()) {
        ids.push(
          `${source.type || "source"}:${String(source.id).trim().toLowerCase()}`
        );
      }
    }
  }
  if (Array.isArray(resort?.externalIds)) {
    for (const value of resort.externalIds) {
      if (value != null && String(value).trim()) ids.push(String(value).trim().toLowerCase());
    }
  }
  return [...new Set(ids)];
}

export function passCount(resort) {
  const id = resortIdOf(resort);
  const source =
    id === ARAPAHOE_KEPT_ID || id === ARAPAHOE_DROPPED_ID
      ? ARAPAHOE_2026_PASSES
      : resort;
  return PASS_FIELDS.filter((field) => source?.[field] === true).length;
}

export function hasCoordinates(resort) {
  const lat = Number(resort?.Latitude);
  const lon = Number(resort?.Longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat === 0 && lon === 0) return false;
  return true;
}

export function profileFieldCount(resort) {
  return [resort?.Image, resort?.Website, resort?.snowStick].filter(
    (value) => value != null && String(value).trim()
  ).length;
}

export function unionPassFlags(members) {
  const flags = {};
  for (const field of PASS_FIELDS) {
    flags[field] = members.some((member) => member?.[field] === true);
  }
  return flags;
}

function rowHasPassFlag(resort) {
  return PASS_FIELDS.some((field) => resort?.[field] === true);
}

export function formatPassFlags(resort) {
  return PASS_FIELDS.map((field) => `${field}=${resort?.[field] === true ? "true" : "false"}`).join(", ");
}

/**
 * One row with flags and the other blank: union (the blank row adds nothing).
 * Arapahoe Basin uses the 2026-27 Ikon destination page instead of either
 * stored row. Lost Trail's Indy flag is confirmed on the Indy partner list.
 * Red River Ski Area is not on that list, so Indy is set false. A wrong
 * "on your pass" is worse than a missing one. Enchanted Forest XC is the
 * only Red River, NM partner.
 */
export function reconcilePassFlags(members, kept) {
  const keptRow = kept || members[0];
  const keptId = resortIdOf(keptRow);
  const memberIds = new Set([keptId, ...members.map((member) => resortIdOf(member))]);
  if (memberIds.has(ARAPAHOE_KEPT_ID)) {
    return {
      flags: { ...ARAPAHOE_2026_PASSES },
      conflicts: [],
      confirm: false,
      source: IKON_ARAPAHOE_URL,
      status: "sourced",
    };
  }
  const flagged = members.filter(rowHasPassFlag);
  const flags = {};
  const conflicts = [];
  for (const field of PASS_FIELDS) {
    const anyTrue = members.some((member) => member?.[field] === true);
    const flaggedDisagrees =
      flagged.length > 1 &&
      anyTrue &&
      flagged.some((member) => member?.[field] !== true);
    if (flaggedDisagrees) {
      flags[field] = keptRow?.[field] === true;
      conflicts.push({
        field,
        chosen: flags[field],
        values: members.map((member) => ({
          id: resortIdOf(member),
          name: member.resortName,
          value: member?.[field] === true,
        })),
      });
    } else {
      flags[field] = anyTrue;
    }
  }
  const result = { flags, conflicts, confirm: conflicts.length > 0, source: "", status: "" };
  if (keptId === LOST_TRAIL_KEPT_ID) {
    result.flags.Indy = true;
    result.source = INDY_LOST_TRAIL_URL;
    result.status = "indy-confirmed";
  } else if (keptId === RED_RIVER_KEPT_ID) {
    result.flags.Indy = false;
    result.source = INDY_RESORTS_URL;
    result.status = "indy-not-listed";
  }
  return result;
}

function catalogKey(resort) {
  return `${String(resort.resortName ?? "")
    .trim()
    .toLowerCase()}|${normalizeState(resort.State)}`;
}

export function loadJoinedCatalog({
  resortsPath = join(ROOT, "data/resorts.json"),
  harvestIdsPath = join(ROOT, "data/resortHarvestIds.json"),
} = {}) {
  const resorts = JSON.parse(readFileSync(resortsPath, "utf8"));
  const harvestIds = JSON.parse(readFileSync(harvestIdsPath, "utf8"));
  return resorts.map((resort) => {
    const key = catalogKey(resort);
    const harvested = harvestIds[key];
    const local = resort._id?.$oid ? String(resort._id.$oid) : "";
    if (!harvested) {
      throw new Error(`Resort is missing a harvest id: ${key}`);
    }
    if (local && local !== harvested) {
      throw new Error(
        `Harvest id ${harvested} does not match catalog id ${local} for ${key}`
      );
    }
    return {
      ...resort,
      id: harvested,
      externalIds: collectExternalIds(resort),
    };
  });
}

function sharedKeys(a, b) {
  const keysB = new Set(resortNameKeys(b.resortName));
  return resortNameKeys(a.resortName).filter(
    (key) => key.length >= 5 && keysB.has(key)
  );
}

function containmentKeys(a, b) {
  const keysA = resortNameKeys(a.resortName).filter((key) => key.length >= 5);
  const keysB = resortNameKeys(b.resortName).filter((key) => key.length >= 5);
  const hits = [];
  for (const left of keysA) {
    for (const right of keysB) {
      if (left === right) continue;
      if (right.startsWith(`${left} `)) hits.push(left);
      else if (left.startsWith(`${right} `)) hits.push(right);
    }
  }
  return [...new Set(hits)];
}

function formatKm(distance) {
  if (distance == null) return "coordinates missing";
  return `${distance.toFixed(2)} km apart`;
}

function classifyPair(a, b) {
  if (normalizeState(a.State) !== normalizeState(b.State)) return null;
  if (!normalizeState(a.State)) return null;

  const shared = sharedKeys(a, b);
  const contained = containmentKeys(a, b);
  const distance = distanceKm(a, b);
  const hostA = websiteHost(a.Website);
  const hostB = websiteHost(b.Website);
  const sameHost = Boolean(hostA) && hostA === hostB;
  const sameCity =
    normalizeCity(a.City) !== "" && normalizeCity(a.City) === normalizeCity(b.City);
  const externalA = new Set(collectExternalIds(a));
  const sharedExternal = collectExternalIds(b).filter((id) => externalA.has(id));
  const close = distance != null && distance <= PROXIMITY_KM;
  const state = a.State;
  const cityA = String(a.City || "").trim();
  const cityB = String(b.City || "").trim();
  const city =
    normalizeCity(cityA) === normalizeCity(cityB)
      ? cityA || cityB
      : [cityA, cityB].filter(Boolean).join(" / ");

  if (shared.length > 0 || (contained.length > 0 && (sameHost || close))) {
    const strongPlace =
      close || sameHost || sharedExternal.length > 0 || (sameCity && contained.length > 0);
    const nameBit = shared.length
      ? `normalized name "${shared.sort((x, y) => x.length - y.length)[0]}"`
      : `"${contained[0]}" is the core name`;
    const siteBit = sameHost
      ? `same website host ${hostA}`
      : `websites ${hostA || "none"} vs ${hostB || "none"}`;
    const externalBit = sharedExternal.length
      ? ` Shared external id ${sharedExternal.join(", ")}.`
      : "";
    if (strongPlace) {
      return {
        confidence: "CERTAIN",
        reason: `Same resort in ${state}${city ? ` (${city})` : ""}: ${nameBit}, ${formatKm(distance)}, ${siteBit}.${externalBit}`.replace(
          /\s+/g,
          " "
        ),
      };
    }
    return {
      confidence: "REVIEW",
      reason: `Same normalized name in ${state}, but ${formatKm(distance)} and the websites differ (${hostA || "none"} vs ${hostB || "none"}). Not auto-merged.`,
    };
  }

  if (sharedExternal.length > 0) {
    return {
      confidence: "REVIEW",
      reason: `Shared external id ${sharedExternal.join(", ")} in ${state}, but the names do not match ("${a.resortName}" vs "${b.resortName}"). Not auto-merged.`,
    };
  }

  if (
    sameHost &&
    sameCity &&
    distance != null &&
    (distance <= REVIEW_CLOSE_KM || distance >= REVIEW_FAR_KM)
  ) {
    const why =
      distance >= REVIEW_FAR_KM
        ? `coordinates are ${formatKm(distance)}, which looks like a bad geocode`
        : formatKm(distance);
    return {
      confidence: "REVIEW",
      reason: `Not auto-merged. ${a.resortName} and ${b.resortName} share website host ${hostA} and city ${city} (${why}), and the names are different areas or an operator umbrella.`,
    };
  }

  return null;
}

class UnionFind {
  constructor(size) {
    this.parent = Array.from({ length: size }, (_, index) => index);
  }

  find(index) {
    let current = index;
    while (this.parent[current] !== current) {
      this.parent[current] = this.parent[this.parent[current]];
      current = this.parent[current];
    }
    return current;
  }

  union(left, right) {
    const a = this.find(left);
    const b = this.find(right);
    if (a !== b) this.parent[b] = a;
  }
}

function signalCount(map, id) {
  if (!map) return 0;
  const value = map.get?.(id) ?? map[id];
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

export function keeperScore(resort, signals = {}) {
  const id = resortIdOf(resort);
  return {
    followers: signalCount(signals.followers, id),
    snapshots: signalCount(signals.snapshots, id),
    passes: passCount(resort),
    coordinates: hasCoordinates(resort) ? 1 : 0,
    expedia: signalCount(signals.expedia, id) > 0 ? 1 : 0,
    profile: profileFieldCount(resort),
    age: objectIdTimeMs(id),
    id,
  };
}

/** Negative when `a` should be kept over `b`. */
export function compareKeepers(a, b, signals = {}) {
  const left = keeperScore(a, signals);
  const right = keeperScore(b, signals);
  const fields = ["followers", "snapshots", "passes", "coordinates", "expedia", "profile"];
  for (const field of fields) {
    if (left[field] !== right[field]) return right[field] - left[field];
  }
  if (left.age !== right.age) return left.age - right.age;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function chooseKeptResort(members, signals = {}) {
  if (!members.length) return null;
  return [...members].sort((a, b) => compareKeepers(a, b, signals))[0];
}

export function chooseDisplayName(members) {
  const cities = new Set(
    members.map((member) => normalizeCity(member.City)).filter(Boolean)
  );
  const names = members
    .map((member) => String(member.resortName ?? "").trim())
    .filter(Boolean);
  if (names.length === 0) return "";
  return names.reduce((best, candidate) => preferDisplayName(best, candidate, cities));
}

function preferDisplayName(current, candidate, cities) {
  if (!current) return candidate;
  if (current === candidate) return current;
  const left = displayFacts(current);
  const right = displayFacts(candidate);
  if (left.light === right.light) {
    if (left.abbrevPenalty !== right.abbrevPenalty) {
      return left.abbrevPenalty < right.abbrevPenalty ? current : candidate;
    }
    if (left.dashPenalty !== right.dashPenalty) {
      return left.dashPenalty < right.dashPenalty ? current : candidate;
    }
    return current.length <= candidate.length ? current : candidate;
  }
  const sameCore =
    left.stripped === right.stripped ||
    left.stripped === right.light ||
    right.stripped === left.light;
  if (sameCore) {
    const currentIsShorter = left.light.length <= right.light.length;
    const short = currentIsShorter ? left : right;
    const longName = currentIsShorter ? candidate : current;
    const shortName = currentIsShorter ? current : candidate;
    const shortIsCity = cities.has(short.light) || cities.has(short.stripped);
    return shortIsCity ? longName : shortName;
  }
  if (left.abbrevPenalty !== right.abbrevPenalty) {
    return left.abbrevPenalty < right.abbrevPenalty ? current : candidate;
  }
  if (left.dashPenalty !== right.dashPenalty) {
    return left.dashPenalty < right.dashPenalty ? current : candidate;
  }
  return current;
}

function displayFacts(name) {
  const light = canonicalResortText(name);
  return {
    light,
    stripped: stripSuffixes(light, DISPLAY_SUFFIXES),
    abbrevPenalty: /\b(mt|mtn)\b/i.test(String(name).replace(/\./g, "")) ? 1 : 0,
    dashPenalty: String(name).includes(" - ") ? 1 : 0,
  };
}

function passFlagNote(members, kept) {
  const reconciled = reconcilePassFlags(members, kept);
  const flagged = members.filter(rowHasPassFlag);
  if (reconciled.status === "sourced") {
    return {
      reconciled,
      note: ` Pass flags for 2026-27 are Ikon true, Epic false, Indy false, Mountain Collective false. Source: ${reconciled.source} (Ikon Pass and Ikon Base Pass are unlimited, no blackouts).`,
    };
  }
  if (reconciled.status === "indy-confirmed") {
    return {
      reconciled,
      note: ` Pass flags: Indy true is confirmed for 2026-27 at ${INDY_LOST_TRAIL_URL} and on the partner directory ${INDY_RESORTS_URL}. The other row is blank, so the union keeps Indy.`,
    };
  }
  if (reconciled.status === "indy-not-listed") {
    return {
      reconciled,
      note: ` Pass flags: Indy false. Red River Ski Area is not on the 2026-27 Indy directory ${INDY_RESORTS_URL}. Enchanted Forest XC is the only Red River, NM partner (${INDY_ENCHANTED_FOREST_URL}).`,
    };
  }
  if (flagged.length === 1) {
    const only = flagged[0];
    const names = PASS_FIELDS.filter((field) => only[field] === true).join(", ");
    return {
      reconciled,
      note: ` Pass flags: only ${only.resortName} has any (${names}); the other row is blank, so the union keeps ${names}.`,
    };
  }
  if (flagged.length > 1) {
    return {
      reconciled,
      note: ` Pass flags agree (${formatPassFlags(kept)}).`,
    };
  }
  return { reconciled, note: "" };
}

function keeperReason(kept, members, signals) {
  const score = keeperScore(kept, signals);
  const followerText = signals.followersKnown
    ? `${score.followers} followers`
    : "follower counts were unavailable and treated as a tie";
  return `Kept ${kept.resortName} (${kept.id}): ${followerText}, then richness (snapshots ${score.snapshots}, pass flags ${score.passes}, coordinates ${score.coordinates ? "yes" : "no"}, Expedia ${score.expedia ? "yes" : "no"}, profile fields ${score.profile}), then the oldest id.`;
}

/**
 * @param {object[]} resorts
 * @param {{followers?: Map<string, number>, snapshots?: Map<string, number>, expedia?: Map<string, number>, followersKnown?: boolean}} [signals]
 */
export function classifyResorts(resorts, signals = {}) {
  const records = resorts.map((resort) => ({
    ...resort,
    id: resortIdOf(resort),
  }));
  const certainEdges = [];
  const reviewEdges = [];

  for (let i = 0; i < records.length; i += 1) {
    for (let j = i + 1; j < records.length; j += 1) {
      const verdict = classifyPair(records[i], records[j]);
      if (!verdict) continue;
      const edge = { i, j, ...verdict };
      if (verdict.confidence === "CERTAIN") certainEdges.push(edge);
      else reviewEdges.push(edge);
    }
  }

  const unions = new UnionFind(records.length);
  for (const edge of certainEdges) unions.union(edge.i, edge.j);

  const certainBuckets = new Map();
  for (let index = 0; index < records.length; index += 1) {
    const root = unions.find(index);
    if (!certainBuckets.has(root)) certainBuckets.set(root, []);
    certainBuckets.get(root).push(index);
  }

  const groups = [];
  for (const indexes of certainBuckets.values()) {
    if (indexes.length < 2) continue;
    const members = indexes.map((index) => records[index]);
    const kept = chooseKeptResort(members, signals);
    const dropped = members.filter((member) => member.id !== kept.id);
    const reasons = certainEdges
      .filter((edge) => indexes.includes(edge.i) && indexes.includes(edge.j))
      .map((edge) => edge.reason);
    groups.push(
      buildGroup({
        confidence: "CERTAIN",
        members,
        kept,
        dropped,
        reason: `${[...new Set(reasons)].join(" ")}${passFlagNote(members, kept).note}`,
        keeperReason: keeperReason(kept, members, signals),
        signals,
        applied: true,
      })
    );
  }

  const reviewSeen = new Set();
  for (const edge of reviewEdges) {
    if (unions.find(edge.i) === unions.find(edge.j)) continue;
    const key = [records[edge.i].id, records[edge.j].id].sort().join("|");
    if (reviewSeen.has(key)) continue;
    reviewSeen.add(key);
    const members = [records[edge.i], records[edge.j]];
    const kept = chooseKeptResort(members, signals);
    const dropped = members.filter((member) => member.id !== kept.id);
    groups.push(
      buildGroup({
        confidence: "REVIEW",
        members,
        kept,
        dropped,
        reason: edge.reason,
        keeperReason: `${keeperReason(kept, members, signals)} Suggestion only; REVIEW groups are not written.`,
        signals,
        applied: false,
      })
    );
  }

  groups.sort((a, b) => {
    if (a.confidence !== b.confidence) return a.confidence === "CERTAIN" ? -1 : 1;
    return a.kept.name.localeCompare(b.kept.name);
  });
  groups.forEach((group, index) => {
    group.group = index + 1;
  });

  const certain = groups.filter((group) => group.confidence === "CERTAIN");
  const review = groups.filter((group) => group.confidence === "REVIEW");
  return {
    resortCount: records.length,
    groups,
    certain,
    review,
    followersKnown: Boolean(signals.followersKnown),
    dropToKept: dropMap(certain),
  };
}

function buildGroup({
  confidence,
  members,
  kept,
  dropped,
  reason,
  keeperReason: whyKept,
  signals,
  applied,
}) {
  const displayName = chooseDisplayName([kept, ...dropped]);
  const reconciled = reconcilePassFlags(members, kept);
  return {
    confidence,
    applied,
    reason,
    keeperReason: whyKept,
    displayName,
    passes: reconciled.flags,
    passConflicts: reconciled.conflicts,
    passConfirm: reconciled.confirm,
    passStatus: reconciled.status || "",
    passSource: reconciled.source || "",
    kept: memberSummary(kept, signals),
    dropped: dropped.map((member) => memberSummary(member, signals)),
    members,
  };
}

function memberSummary(resort, signals) {
  const id = resortIdOf(resort);
  return {
    id,
    name: resort.resortName,
    state: resort.State,
    city: resort.City || "",
    followers: signals.followersKnown ? signalCount(signals.followers, id) : null,
    snapshots: signalCount(signals.snapshots, id),
    passes: passCount(resort),
    expedia: signalCount(signals.expedia, id),
  };
}

function dropMap(groups) {
  const map = new Map();
  for (const group of groups) {
    for (const dropped of group.dropped) map.set(dropped.id, group.kept.id);
  }
  return map;
}

export function certainDroppedIdSet() {
  if (!cachedHiddenIds) {
    const plan = classifyResorts(loadJoinedCatalog());
    cachedHiddenIds = new Set(
      plan.certain.flatMap((group) => group.dropped.map((dropped) => dropped.id))
    );
  }
  return cachedHiddenIds;
}

/** Off unless RESORT_DEDUPE_HIDE is exactly "true". Deploy does not hide ids. */
export function resortDedupeHideEnabled(env = process.env) {
  return String(env.RESORT_DEDUPE_HIDE ?? "").trim().toLowerCase() === "true";
}

export function harvestHiddenResortIds(env = process.env) {
  if (!resortDedupeHideEnabled(env)) return new Set();
  return certainDroppedIdSet();
}

let cachedAliases;

/** Dropped CERTAIN id → kept id. REVIEW ids are not aliases. */
export function resortAliasMap() {
  if (!cachedAliases) {
    cachedAliases = new Map();
    for (const group of catalogPlan().certain) {
      for (const dropped of group.dropped) {
        cachedAliases.set(dropped.id, group.kept.id);
      }
    }
  }
  return cachedAliases;
}

/** Old ids keep resolving after the dropped resort document is gone. */
export function resolveResortId(id) {
  const text = String(id ?? "").trim();
  if (!text) return text;
  return resortAliasMap().get(text.toLowerCase()) || resortAliasMap().get(text) || text;
}

export function resolveResortIdList(ids) {
  const resolved = [];
  const seen = new Set();
  for (const id of ids || []) {
    const next = resolveResortId(id);
    if (!next || seen.has(next)) continue;
    seen.add(next);
    resolved.push(next);
  }
  return resolved;
}

export function idKey(value) {
  if (value == null) return "";
  if (typeof value === "string" && /^[a-f0-9]{24}$/i.test(value)) {
    return value.toLowerCase();
  }
  if (typeof value === "object") {
    if (value.$oid && /^[a-f0-9]{24}$/i.test(String(value.$oid))) {
      return String(value.$oid).toLowerCase();
    }
    const text = typeof value.toHexString === "function" ? value.toHexString() : "";
    if (/^[a-f0-9]{24}$/i.test(text)) return text.toLowerCase();
  }
  return "";
}

function clone(value) {
  if (typeof structuredClone === "function") return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

/**
 * Remap exact resort ids in a plain document. Substrings inside SMS or email
 * copy are left alone because only a whole field value that is an id is replaced.
 */
export function remapDocumentIds(document, dropToKept, { castId } = {}) {
  const paths = [];
  const next = remapValue(clone(document), dropToKept, "", paths, castId);
  return { document: next, changed: paths.length > 0, paths };
}

function remapValue(value, dropToKept, path, paths, castId) {
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item, index) => {
      const child = remapValue(item, dropToKept, `${path}[${index}]`, paths, castId);
      if (child !== item) changed = true;
      return child;
    });
    if (!changed) return value;
    const deduped = DEDUPE_ARRAY_PATHS.has(path) ? dedupeIdArray(mapped) : mapped;
    if (!paths.includes(path)) paths.push(path);
    return deduped;
  }

  if (value && typeof value === "object") {
    if (idKey(value)) {
      return replaceIfDropped(value, dropToKept, path, paths, castId);
    }
    let changed = false;
    const next = {};
    const entries = Object.entries(value);
    const keptKeysFirst = [
      ...entries.filter(([key]) => !isDroppedKey(key, dropToKept)),
      ...entries.filter(([key]) => isDroppedKey(key, dropToKept)),
    ];
    for (const [key, child] of keptKeysFirst) {
      if (SKIP_WALK_KEYS.has(key)) {
        next[key] = child;
        continue;
      }
      const mappedKey = mappedObjectKey(key, dropToKept);
      const childPath = path ? `${path}.${key}` : key;
      const mapped = remapValue(child, dropToKept, childPath, paths, castId);
      if (mappedKey !== key || mapped !== child) changed = true;
      if (mappedKey !== key && Object.prototype.hasOwnProperty.call(next, mappedKey)) {
        continue;
      }
      next[mappedKey] = mapped;
    }
    if (changed && path && !paths.includes(path)) paths.push(path);
    return changed ? next : value;
  }

  return replaceIfDropped(value, dropToKept, path, paths, castId);
}

function isDroppedKey(key, dropToKept) {
  return /^[a-f0-9]{24}$/i.test(key) && dropToKept.has(key.toLowerCase());
}

function mappedObjectKey(key, dropToKept) {
  if (!isDroppedKey(key, dropToKept)) return key;
  return dropToKept.get(key.toLowerCase());
}

function replaceIfDropped(value, dropToKept, path, paths, castId) {
  const id = idKey(value);
  if (!id || !dropToKept.has(id)) return value;
  const kept = dropToKept.get(id);
  if (!paths.includes(path)) paths.push(path);
  return castId ? castId(kept, value) : kept;
}

function dedupeIdArray(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const id = idKey(value);
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    result.push(value);
  }
  return result;
}

export function planUniqueRemap(docs, dropToKept, keyFns) {
  const occupied = new Set();
  const moving = [];
  for (const doc of docs) {
    const resortId = idKey(doc.resortId) || String(doc.resortId ?? "");
    if (dropToKept.has(resortId)) {
      moving.push(doc);
      continue;
    }
    for (const keyFn of keyFns) occupied.add(keyFn(doc, resortId));
  }
  moving.sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const updates = [];
  const deletes = [];
  for (const doc of moving) {
    const current = idKey(doc.resortId) || String(doc.resortId);
    const next = dropToKept.get(current);
    const keys = keyFns.map((keyFn) => keyFn(doc, next));
    if (keys.some((key) => occupied.has(key))) {
      deletes.push(String(doc._id));
      continue;
    }
    updates.push({ id: String(doc._id), resortId: next });
    for (const key of keys) occupied.add(key);
  }
  return { updates, deletes };
}

export function snapshotIdentityKeys(doc, resortId) {
  const issued = doc.issuedAt instanceof Date ? doc.issuedAt.toISOString() : String(doc.issuedAt ?? "");
  return [
    ["source", resortId, issued, doc.targetDate].join("|"),
    ["run", resortId, doc.runDateMT, doc.targetDate, doc.source].join("|"),
  ];
}

export function planSnapshotRemap(docs, dropToKept) {
  return planUniqueRemap(docs, dropToKept, [
    (doc, resortId) => snapshotIdentityKeys(doc, resortId)[0],
    (doc, resortId) => snapshotIdentityKeys(doc, resortId)[1],
  ]);
}

export function planObsRemap(docs, dropToKept) {
  return planUniqueRemap(docs, dropToKept, [
    (doc, resortId) => [resortId, doc.source, doc.date].join("|"),
  ]);
}

export function planStormRemap(docs, dropToKept) {
  return planUniqueRemap(docs, dropToKept, [
    (doc, resortId) => {
      const start =
        doc.stormStart instanceof Date ? doc.stormStart.toISOString() : String(doc.stormStart ?? "");
      return [String(doc.userId), resortId, start].join("|");
    },
  ]);
}

export function planWeatherRemap(docs, dropToKept) {
  const groups = new Map();
  for (const doc of docs) {
    const current = idKey(doc.resortId) || String(doc.resortId ?? "");
    const target = dropToKept.get(current) || current;
    if (!groups.has(target)) groups.set(target, []);
    groups.get(target).push(doc);
  }
  const updates = [];
  const deletes = [];
  for (const [target, rows] of groups) {
    const involvesDrop = rows.some((row) =>
      dropToKept.has(idKey(row.resortId) || String(row.resortId ?? ""))
    );
    if (!involvesDrop) continue;
    if (rows.length === 1) {
      const onlyId = idKey(rows[0].resortId) || String(rows[0].resortId ?? "");
      if (onlyId !== target) updates.push({ id: String(rows[0]._id), resortId: target });
      continue;
    }
    const ranked = [...rows].sort((a, b) => compareWeather(a, b, target));
    const winner = ranked[0];
    const winnerId = idKey(winner.resortId) || String(winner.resortId ?? "");
    if (winnerId !== target) updates.push({ id: String(winner._id), resortId: target });
    for (const row of ranked.slice(1)) deletes.push(String(row._id));
  }
  return { updates, deletes };
}

function compareWeather(a, b, keptId) {
  const aTime = Date.parse(a.lastChecked) || 0;
  const bTime = Date.parse(b.lastChecked) || 0;
  if (aTime !== bTime) return bTime - aTime;
  const aOnKept = (idKey(a.resortId) || String(a.resortId)) === keptId ? 1 : 0;
  const bOnKept = (idKey(b.resortId) || String(b.resortId)) === keptId ? 1 : 0;
  if (aOnKept !== bOnKept) return bOnKept - aOnKept;
  return String(a._id).localeCompare(String(b._id));
}

export function planExpediaRemap(docs, dropToKept) {
  const groups = new Map();
  for (const doc of docs) {
    const current = idKey(doc.resortId) || String(doc.resortId ?? "");
    const target = dropToKept.get(current) || current;
    if (!groups.has(target)) groups.set(target, []);
    groups.get(target).push(doc);
  }
  const updates = [];
  const deletes = [];
  for (const [target, rows] of groups) {
    const involvesDrop = rows.some((row) =>
      dropToKept.has(idKey(row.resortId) || String(row.resortId ?? ""))
    );
    if (!involvesDrop) continue;
    const ranked = [...rows].sort((a, b) => {
      const aOnKept = (idKey(a.resortId) || String(a.resortId)) === target ? 0 : 1;
      const bOnKept = (idKey(b.resortId) || String(b.resortId)) === target ? 0 : 1;
      if (aOnKept !== bOnKept) return aOnKept - bOnKept;
      return String(a._id).localeCompare(String(b._id));
    });
    const winner = ranked[0];
    const links = [];
    const seen = new Set();
    for (const row of ranked) {
      for (const link of row.links || []) {
        if (!seen.has(link)) {
          seen.add(link);
          links.push(link);
        }
      }
    }
    const winnerId = idKey(winner.resortId) || String(winner.resortId ?? "");
    const linksChanged = JSON.stringify(winner.links || []) !== JSON.stringify(links);
    if (winnerId !== target || linksChanged) {
      updates.push({
        id: String(winner._id),
        resortId: target,
        links,
      });
    }
    for (const row of ranked.slice(1)) deletes.push(String(row._id));
  }
  return { updates, deletes };
}

function pushCounted(summary, collection, kind) {
  if (!summary[collection]) summary[collection] = { updated: 0, deleted: 0 };
  summary[collection][kind] += 1;
}

/**
 * Build the write operations for CERTAIN groups. REVIEW groups are ignored.
 * Running this on the dataset produced by applyOperationsLocal is a no-op.
 */
export function buildDedupeOperations(dataset, plan) {
  const ops = [];
  const summary = {};
  const errors = [];
  const resorts = dataset.resorts || [];
  const resortById = new Map(resorts.map((resort) => [resortIdOf(resort) || String(resort._id), resort]));
  const dropToKept = new Map();
  if (plan.dropToKept) {
    for (const [droppedId, keptId] of plan.dropToKept) {
      if (resortById.has(keptId)) dropToKept.set(droppedId, keptId);
    }
  }

  for (const group of plan.certain || []) {
    const kept = resortById.get(group.kept.id);
    if (!kept) {
      errors.push(
        `CERTAIN group ${group.group} kept id ${group.kept.id} is missing. Dropped ids were not deleted.`
      );
      continue;
    }
    for (const dropped of group.dropped) dropToKept.set(dropped.id, group.kept.id);
    const presentMembers = [
      kept,
      ...group.dropped.map((dropped) => resortById.get(dropped.id)).filter(Boolean),
    ];
    const displayName = chooseDisplayName(presentMembers);
    const passes = reconcilePassFlags(presentMembers, kept).flags;

    const set = {};
    if (displayName && kept.resortName !== displayName) set.resortName = displayName;
    for (const field of PASS_FIELDS) {
      const next = passes[field] === true;
      if (next !== (kept[field] === true)) set[field] = next;
    }
    if (Object.keys(set).length) {
      ops.push({ type: "update", collection: "resorts", id: group.kept.id, set });
      pushCounted(summary, "resorts", "updated");
    }
    for (const dropped of group.dropped) {
      if (!resortById.has(dropped.id)) continue;
      ops.push({ type: "delete", collection: "resorts", id: dropped.id });
      pushCounted(summary, "resorts", "deleted");
    }
  }

  let followersRemapped = 0;
  for (const user of dataset.users || []) {
    const before = user.resortPreference?.resorts || [];
    for (const resortId of before) {
      if (dropToKept.has(idKey(resortId) || String(resortId))) followersRemapped += 1;
    }
    const remapped = remapDocumentIds(user, dropToKept);
    if (!remapped.changed) continue;
    const set = {};
    if (remapped.paths.some((path) => path.startsWith("resortPreference.resorts"))) {
      set["resortPreference.resorts"] = remapped.document.resortPreference.resorts;
    }
    if (remapped.paths.some((path) => path === "alertThreshold" || path.startsWith("alertThreshold"))) {
      set.alertThreshold = remapped.document.alertThreshold;
    }
    for (const path of remapped.paths) {
      if (path.startsWith("resortPreference.resorts") || path.startsWith("alertThreshold")) {
        continue;
      }
      const top = path.split(".")[0].replace(/\[\d+\]/g, "");
      if (top && top !== "resortPreference") set[top] = remapped.document[top];
    }
    if (Object.keys(set).length) {
      ops.push({ type: "update", collection: "users", id: String(user._id), set });
      pushCounted(summary, "users", "updated");
    }
  }

  addUniqueOps(ops, summary, "forecastSnapshots", planSnapshotRemap(dataset.forecastSnapshots || [], dropToKept));
  addUniqueOps(ops, summary, "obsDaily", planObsRemap(dataset.obsDaily || [], dropToKept));
  addUniqueOps(ops, summary, "stormAlertStates", planStormRemap(dataset.stormAlertStates || [], dropToKept));
  addUniqueOps(ops, summary, "resortWeatherData", planWeatherRemap(dataset.resortWeatherData || [], dropToKept));

  const expedia = planExpediaRemap(dataset.expediaLinks || [], dropToKept);
  for (const update of expedia.updates) {
    ops.push({
      type: "update",
      collection: "expediaLinks",
      id: update.id,
      set: { resortId: update.resortId, links: update.links },
    });
    pushCounted(summary, "expediaLinks", "updated");
  }
  for (const id of expedia.deletes) {
    ops.push({ type: "delete", collection: "expediaLinks", id });
    pushCounted(summary, "expediaLinks", "deleted");
  }

  for (const doc of dataset.notifications || []) {
    const current = idKey(doc.resortId) || String(doc.resortId ?? "");
    if (!dropToKept.has(current)) continue;
    ops.push({
      type: "update",
      collection: "notifications",
      id: String(doc._id),
      set: { resortId: dropToKept.get(current) },
    });
    pushCounted(summary, "notifications", "updated");
  }

  for (const doc of dataset.forecastIngestRuns || []) {
    const remapped = remapDocumentIds(doc, dropToKept);
    if (!remapped.changed) continue;
    ops.push({
      type: "update",
      collection: "forecastIngestRuns",
      id: String(doc._id),
      set: { failedIds: remapped.document.failedIds },
    });
    pushCounted(summary, "forecastIngestRuns", "updated");
  }

  for (const [collection, docs] of Object.entries(dataset.extraByResortId || {})) {
    for (const doc of docs) {
      const current = idKey(doc.resortId) || String(doc.resortId ?? "");
      if (!dropToKept.has(current)) continue;
      ops.push({
        type: "update",
        collection,
        id: String(doc._id),
        set: { resortId: dropToKept.get(current) },
      });
      pushCounted(summary, collection, "updated");
    }
  }

  for (const doc of dataset.admin_audit || []) {
    const remapped = remapDocumentIds(doc, dropToKept);
    if (!remapped.changed) continue;
    ops.push({
      type: "update",
      collection: "admin_audit",
      id: String(doc._id),
      set: { filters: remapped.document.filters },
    });
    pushCounted(summary, "admin_audit", "updated");
  }

  return { ops, summary, errors, followersRemapped, dropToKept };
}

function addUniqueOps(ops, summary, collection, planned) {
  for (const update of planned.updates) {
    ops.push({
      type: "update",
      collection,
      id: update.id,
      set: { resortId: update.resortId },
    });
    pushCounted(summary, collection, "updated");
  }
  for (const id of planned.deletes) {
    ops.push({ type: "delete", collection, id });
    pushCounted(summary, collection, "deleted");
  }
}

function rowsFor(dataset, collection) {
  if (Array.isArray(dataset[collection])) return dataset[collection];
  if (Array.isArray(dataset.extraByResortId?.[collection])) {
    return dataset.extraByResortId[collection];
  }
  return null;
}

export function applyOperationsLocal(dataset, ops) {
  const next = clone(dataset);
  for (const op of ops) {
    const rows = rowsFor(next, op.collection);
    if (!rows) throw new Error(`Unknown collection ${op.collection}`);
    if (op.type === "delete") {
      const index = rows.findIndex((row) => String(row._id) === String(op.id));
      if (index >= 0) rows.splice(index, 1);
      continue;
    }
    const row = rows.find((item) => String(item._id) === String(op.id));
    if (!row) throw new Error(`Missing ${op.collection} ${op.id}`);
    for (const [field, value] of Object.entries(op.set || {})) {
      setPath(row, field, value);
    }
  }
  return next;
}

function setPath(target, path, value) {
  const parts = path.split(".");
  let cursor = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (cursor[part] == null || typeof cursor[part] !== "object") cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
}

export function emptyReferenceSummary() {
  return "not queried — prod dry-run required";
}

export function formatFollowers(group) {
  const parts = [
    `${group.kept.id} ${group.kept.name}: ${formatFollowerCount(group.kept.followers)}`,
    ...group.dropped.map(
      (dropped) =>
        `${dropped.id} ${dropped.name}: ${formatFollowerCount(dropped.followers)}`
    ),
  ];
  return parts.join("; ");
}

function formatFollowerCount(value) {
  if (value == null) return "unknown";
  return String(value);
}

export function formatReferenceSummary(summary) {
  const keys = Object.keys(summary || {}).sort();
  if (!keys.length) return "none";
  return keys
    .map((key) => {
      const row = summary[key];
      return `${key}: ${row.updated || 0} updated, ${row.deleted || 0} deleted`;
    })
    .join("; ");
}

export function renderMergeListCsv(plan, { referenceText } = {}) {
  const header = [
    "group",
    "kept_id",
    "kept_name",
    "dropped_ids",
    "dropped_names",
    "confidence",
    "reason",
    "followers_on_each_id",
    "followers_remapped",
    "other_references_remapped",
  ];
  const lines = [header.join(",")];
  for (const group of plan.groups) {
    const references =
      referenceText?.(group) ??
      (group.applied ? emptyReferenceSummary() : "not written (REVIEW)");
    const followersRemapped = plan.followersKnown
      ? String(group.followersRemapped ?? "")
      : "unknown — prod dry-run required";
    lines.push(
      [
        group.group,
        group.kept.id,
        group.kept.name,
        group.dropped.map((dropped) => dropped.id).join(" | "),
        group.dropped.map((dropped) => dropped.name).join(" | "),
        group.confidence,
        `${group.reason} ${group.keeperReason}`,
        formatFollowers(group),
        group.applied ? followersRemapped : "0 (not written)",
        references,
      ]
        .map(csvCell)
        .join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

function csvCell(value) {
  const text = String(value ?? "");
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function renderMergeListMarkdown(plan) {
  const certain = plan.certain.length;
  const review = plan.review.length;
  const lines = [];
  lines.push("# Resort dedupe merge list");
  lines.push("");
  lines.push(
    `Scanned ${plan.resortCount} resorts from the public harvest joined to \`data/resorts.json\` (name, state, city, website, coordinates, pass flags).`
  );
  lines.push("");
  lines.push(
    `**CERTAIN groups: ${certain}. REVIEW groups: ${review}.** Only CERTAIN groups are written by \`scripts/dedupeResorts.js --write\`. REVIEW groups are not merged.`
  );
  lines.push("");
  lines.push(
    "**Follower counts in this file are not production counts.** This environment has no Mongo read access. Every id below is `unknown`, and the keeper was chosen as if followers were tied. Colin needs to run the dry-run against production before `--write`. If a dropped id has more followers, the dry-run keeps that id instead and `--write` stops until `--accept-live-keepers`."
  );
  lines.push("");
  lines.push("## Columns");
  lines.push("");
  lines.push(
    "The CSV twin `docs/resort-dedupe-merge-list.csv` has: group, kept id, kept name, dropped ids, dropped names, confidence, reason, followers on each id, followers remapped, other references remapped by collection."
  );
  lines.push("");
  lines.push("## Groups");
  lines.push("");
  lines.push(
    "| group | kept id + name | dropped id(s) + name(s) | confidence | reason | followers on each id | followers remapped | other references remapped |"
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const group of plan.groups) {
    const references = group.applied
      ? "users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required."
      : "not written (REVIEW)";
    lines.push(
      `| ${group.group} | ${group.kept.id} ${escapeCell(group.kept.name)} | ${group.dropped
        .map((dropped) => `${dropped.id} ${escapeCell(dropped.name)}`)
        .join("<br>")} | ${group.confidence} | ${escapeCell(`${group.reason} ${group.keeperReason}`)} | ${escapeCell(formatFollowers(group))} | ${
        group.applied ? "unknown — prod dry-run required" : "0 (not written)"
      } | ${escapeCell(references)} |`
    );
  }
  lines.push("");
  lines.push("## Collections and fields the migration remaps");
  lines.push("");
  lines.push("| collection | field | what happens |");
  lines.push("| --- | --- | --- |");
  for (const row of REFERENCE_COLLECTIONS) {
    lines.push(`| ${row.collection} | \`${row.field}\` | ${row.note} |`);
  }
  lines.push("");
  lines.push(
    "Contest fields (`contestEnteredAt`, `entries`, `refCode`) and CRM rows do not store a resort id of their own. Followed resorts on the user are `resortPreference.resorts`. There is no game collection in this API. A dry-run also counts any other collection that has a `resortId` or `resortPreference.resorts` value in the dropped set, and remaps a plain `resortId` if one shows up."
  );
  lines.push("");
  lines.push("## Pass flags");
  lines.push("");
  lines.push(
    "Arapahoe Basin is set from the 2026-27 Ikon destination page. Lost Trail Indy is confirmed on the Indy partner list. Red River Ski Area is not on that directory, so Indy is set false. Any other blank-versus-flagged pair is a union. Stevens Pass already agrees (Epic on both rows)."
  );
  lines.push("");
  for (const group of plan.certain) {
    const flagged = group.members.filter((member) =>
      ["Ikon", "Epic", "Indy", "Mountain Collective"].some((field) => member[field] === true)
    );
    if (!flagged.length && !group.passStatus) continue;
    const detail = group.members
      .map((member) => `${member.resortName}: ${formatPassFlags(member)}`)
      .join("; ");
    const written = formatPassFlags(group.passes);
    let outcome = `Union result: ${written}.`;
    if (group.passStatus === "sourced") {
      outcome = `Written from ${group.passSource}: ${written}.`;
    } else if (group.passStatus === "indy-confirmed") {
      outcome = `Indy confirmed at ${group.passSource}. Written: ${written}.`;
    } else if (group.passStatus === "indy-not-listed") {
      outcome = `Indy set false. Not on ${group.passSource}. Enchanted Forest XC is the only Red River, NM partner (${INDY_ENCHANTED_FOREST_URL}). Written: ${written}.`;
    }
    lines.push(`- **${group.kept.name}:** ${detail}. ${outcome}`);
  }
  lines.push("");
  lines.push("## PowAlertClient catalog");
  lines.push("");
  lines.push(
    "`Powder-Hound/PowAlertClient` `src/data/resort-catalog.json` commits the same nine duplicate ids (Nordic Valley, Arapahoe Basin, Stevens Pass, Mount Baker, Red River, Sipapu, Lost Trail, Whiteface, Mt. Rose) plus the three REVIEW pairs (Alpental / The Summit at Snoqualmie, Big Bear Mountain Resort / Snow Summit, Boston Mills / Brandywine). The Arapahoe chips disagree there too: `arapahoe-basin` is MountainCollective+Indy, and `arapahoe-basin-colorado` is Ikon+MountainCollective. This PR does not edit that repo. The client file needs the same dedupe, or the app will keep offering both chips."
  );
  lines.push("");
  lines.push("## Aliases");
  lines.push("");
  lines.push(
    "Harvest and the full resort list hide CERTAIN dropped ids only when `RESORT_DEDUPE_HIDE` is exactly `true`. The default is off, so a deploy does not hide ids. `deleteResort` returns 409 for an alias id and does not delete the kept resort. CRM `followsResort`, createUser, and getUser resolve aliases. Notification create only swaps the stored resort id. It does not change alert copy, the alert cron, `stormAlertGate`, or `weatherAlertService`. REVIEW ids are not aliases. `--write` still rewrites stored ids."
  );
  lines.push("");
  lines.push("## Scanned and kept apart");
  lines.push("");
  lines.push(
    "These share a normalized name or sit near each other and are different resorts. They are not CERTAIN or REVIEW groups."
  );
  lines.push("");
  lines.push("- Crystal Mountain, Washington (`66eb1b97cbd1c8aacee63a9d`, Enumclaw) and Crystal Mountain, Michigan (`66eb1b97cbd1c8aacee63ae1`, Thompsonville). Same name, different states, different websites.");
  lines.push("- Alpine Valley Resort, Wisconsin; Alpine Valley, Ohio; Alpine Valley Ski Area, Michigan.");
  lines.push("- Magic Mountain, Vermont and Magic Mountain Ski Area, Idaho.");
  lines.push("- Powder Ridge Park, Connecticut and Powder Ridge Ski Area, Minnesota.");
  lines.push("- Jack Frost and Big Boulder, Pennsylvania, share jfbb.com and are separate hills about 6 km apart.");
  lines.push("- Alta and Snowbird, Deer Valley and Park City, Steamboat and Howelsen Hill, Solitude and Brighton, Holiday Valley and Holimont, Sugar Bowl and Donner Ski Ranch are neighbors with different names and websites.");
  lines.push("");
  lines.push("## Commands");
  lines.push("");
  lines.push("Dry-run (default, no writes). With `MONGODB_URI` this reads production and prints real follower and reference counts:");
  lines.push("");
  lines.push("```bash");
  lines.push("node scripts/dedupeResorts.js");
  lines.push("```");
  lines.push("");
  lines.push("Write, after the dry-run keeper ids match this list. Writes a JSON backup of affected documents first:");
  lines.push("");
  lines.push("```bash");
  lines.push("node scripts/dedupeResorts.js --write");
  lines.push("```");
  lines.push("");
  lines.push(
    "If the dry-run says a dropped id has more followers than the kept id in this list, `--write` exits without changes. Apply that live choice only after reviewing it:"
  );
  lines.push("");
  lines.push("```bash");
  lines.push("node scripts/dedupeResorts.js --write --accept-live-keepers");
  lines.push("```");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function escapeCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function memberKey(group) {
  return [group.kept.id, ...group.dropped.map((dropped) => dropped.id)]
    .sort()
    .join("|");
}

export function keeperDrift(committed, live) {
  const expected = new Map(
    (committed.certain || []).map((group) => [memberKey(group), group.kept.id])
  );
  const lines = [];
  for (const group of live.certain || []) {
    const key = memberKey(group);
    if (!expected.has(key)) {
      lines.push(
        `New CERTAIN group is not in docs/resort-dedupe-merge-list.md: keep ${group.kept.id} ${group.kept.name}; drop ${group.dropped
          .map((dropped) => `${dropped.id} ${dropped.name}`)
          .join(", ")}.`
      );
      continue;
    }
    if (expected.get(key) !== group.kept.id) {
      lines.push(
        `Keeper differs from the committed list for ${group.dropped
          .map((dropped) => dropped.name)
          .concat(group.kept.name)
          .join(" / ")}: list keeps ${expected.get(key)}, live data keeps ${group.kept.id} ${group.kept.name} (${group.kept.followers} followers).`
      );
    }
  }
  return lines;
}

export function catalogPlan(signals = {}) {
  return classifyResorts(loadJoinedCatalog(), {
    followersKnown: false,
    ...signals,
  });
}
