/**
 * Daily SNOTEL/SCAN new-snow estimates.
 * Port of powalert-accuracy/scripts/collect_actuals.py and common.py:
 * AWDB DAILY SNWD for date D is the midnight reading that ends day D, so
 * new snow on D is the change from D-1. Today is incomplete and is not emitted.
 * Missing stays null. A negative depth change is clipped to 0 and flagged.
 * snwd_delta under-counts when the pack settles or melts, so every estimate
 * from that method carries a lower-bound flag.
 */

export const OBS_TIME_ZONE = "America/Denver";
export const OBS_ROLLING_DAYS = 20;
export const OBS_SOURCE = "snotel";

export const SNWD_DELTA_LOWER_BOUND_FLAG =
  "snwd_delta lower bound (settling/melt under-count)";

export function numberOrNull(value) {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return n === 0 ? 0 : n;
}

/** Python round(..., ndigits), half to even. */
export function pythonRound(value, digits) {
  if (!Number.isFinite(value)) return null;
  const text = new Intl.NumberFormat("en-US", {
    useGrouping: false,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    roundingMode: "halfEven",
    signDisplay: "never",
  }).format(Math.abs(value));
  const magnitude = Number(text);
  if (magnitude === 0) return 0;
  return value < 0 ? -magnitude : magnitude;
}

/** Python f"{value:+.0f}". */
export function formatPythonSignedInches(value) {
  return new Intl.NumberFormat("en-US", {
    signDisplay: "always",
    maximumFractionDigits: 0,
    minimumFractionDigits: 0,
    useGrouping: false,
    roundingMode: "halfEven",
  }).format(value).replace("−", "-");
}

export function depthFellFlag(rawInches) {
  return `depth fell ${formatPythonSignedInches(rawInches)}in (settling/melt) -> 0`;
}

export function sweFlag(rawInches) {
  return `SWE x10 assumed ratio${rawInches < 0 ? " (SWE fell)" : ""}`;
}

export function addDays(isoDate, days) {
  const [year, month, day] = isoDate.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  utc.setUTCDate(utc.getUTCDate() + days);
  return utc.toISOString().slice(0, 10);
}

export function mountainDate(now = new Date(), timeZone = OBS_TIME_ZONE) {
  const value = now instanceof Date ? now : new Date(now);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * Fetch begin..end inclusive (end is today). Emit firstObs..lastObs, which
 * excludes today. daysBack=20 yields 20 observation days.
 */
export function observationWindow(
  now = new Date(),
  daysBack = OBS_ROLLING_DAYS,
  timeZone = OBS_TIME_ZONE
) {
  const end = mountainDate(now, timeZone);
  const begin = addDays(end, -(daysBack + 1));
  return {
    begin,
    end,
    firstObs: addDays(begin, 1),
    lastObs: addDays(end, -1),
    daysBack,
  };
}

export function eachDate(start, endInclusive) {
  const dates = [];
  if (!start || !endInclusive || start > endInclusive) return dates;
  for (let date = start; date <= endInclusive; date = addDays(date, 1)) {
    dates.push(date);
  }
  return dates;
}

export function computeObsForDate({ method, today, yesterday }) {
  const snwdIn = numberOrNull(today?.SNWD);
  const wteqIn = numberOrNull(today?.WTEQ);
  const prevSnwd = numberOrNull(yesterday?.SNWD);
  const prevWteq = numberOrNull(yesterday?.WTEQ);

  if (method === "snwd_delta") {
    if (snwdIn == null || prevSnwd == null) {
      return { snwdIn, wteqIn, newSnowIn: null, flags: ["missing SNWD"] };
    }
    const raw = snwdIn - prevSnwd;
    const flags = [SNWD_DELTA_LOWER_BOUND_FLAG];
    if (raw < 0) flags.push(depthFellFlag(raw));
    return { snwdIn, wteqIn, newSnowIn: raw < 0 ? 0 : raw, flags };
  }

  if (method === "swe_x10") {
    if (wteqIn == null || prevWteq == null) {
      return { snwdIn, wteqIn, newSnowIn: null, flags: ["missing WTEQ"] };
    }
    const raw = wteqIn - prevWteq;
    return {
      snwdIn,
      wteqIn,
      newSnowIn: pythonRound(Math.max(0, raw) * 10, 1),
      flags: [sweFlag(raw)],
    };
  }

  throw new Error(`Unknown observation method ${method}`);
}

export function indexAwdbPayload(payload) {
  const values = new Map();
  for (const station of payload || []) {
    const triplet = station?.stationTriplet;
    if (!triplet) continue;
    for (const element of station.data || []) {
      const code = element?.stationElement?.elementCode;
      if (!code) continue;
      for (const point of element.values || []) {
        const date = String(point?.date || "").slice(0, 10);
        if (!date) continue;
        const key = `${triplet}|${date}`;
        const bucket = values.get(key) || {};
        bucket[code] = point?.value == null ? null : point.value;
        values.set(key, bucket);
      }
    }
  }
  return values;
}

export function indexSnotelRows(rows) {
  const values = new Map();
  for (const row of rows || []) {
    values.set(`${row.triplet}|${row.date}`, {
      SNWD: row.snwdIn ?? null,
      WTEQ: row.wteqIn ?? null,
    });
  }
  return values;
}

export function buildObsRows({ resort, values, firstObs, lastObs, fetchedAt }) {
  return eachDate(firstObs, lastObs).map((date) => {
    const computed = computeObsForDate({
      method: resort.method,
      today: values.get(`${resort.triplet}|${date}`),
      yesterday: values.get(`${resort.triplet}|${addDays(date, -1)}`),
    });
    return {
      resortId: String(resort.resortId),
      source: OBS_SOURCE,
      triplet: resort.triplet,
      date,
      snwdIn: computed.snwdIn,
      wteqIn: computed.wteqIn,
      newSnowIn: computed.newSnowIn,
      method: resort.method,
      match: resort.match,
      flags: computed.flags,
      fetchedAt,
    };
  });
}

export function obsKey(row) {
  return `${row.resortId}|${row.source}|${row.date}`;
}

/** Upsert one resort-day in place. A later fetch replaces values and flags. */
export function buildObsBulkOp(row) {
  return {
    updateOne: {
      filter: {
        resortId: row.resortId,
        source: row.source,
        date: row.date,
      },
      update: {
        $set: {
          triplet: row.triplet,
          snwdIn: row.snwdIn,
          wteqIn: row.wteqIn,
          newSnowIn: row.newSnowIn,
          method: row.method,
          match: row.match,
          flags: row.flags,
          fetchedAt: row.fetchedAt,
        },
      },
      upsert: true,
    },
  };
}

export function applyObsBulkOps(store, ops) {
  for (const op of ops) {
    const filter = op.updateOne.filter;
    const key = obsKey(filter);
    const prev = store.get(key);
    store.set(key, {
      ...(prev || {}),
      ...filter,
      ...op.updateOne.update.$set,
    });
  }
  return store;
}
