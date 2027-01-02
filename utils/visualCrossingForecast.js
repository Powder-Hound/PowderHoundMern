/**
 * Visual Crossing Timeline mapping.
 * Live rows keep the historical || 0 / || null coercion.
 * Archive rows store a missing number as null, including snow.
 * datetime is always returned by the Timeline API and is not an element.
 */

export const VISUAL_CROSSING_TIMELINE_URL =
  "https://weather.visualcrossing.com/VisualCrossingWebServices/rest/services/timeline";

/** Every field mapLiveForecastDay reads, except datetime. */
export const VISUAL_CROSSING_ELEMENTS = [
  "tempmax",
  "tempmin",
  "temp",
  "snow",
  "snowdepth",
  "precip",
  "precipprob",
  "preciptype",
  "windspeed",
  "windgust",
  "winddir",
  "humidity",
  "conditions",
].join(",");

/**
 * Japan ski latitudes/longitudes. Visual Crossing Timeline dates are
 * interpreted in the location timezone, so the request window has to be
 * the resort's local calendar, not the server clock.
 */
export function timezoneForCoordinates(lat, lon) {
  const latitude = Number(lat);
  const longitude = Number(lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (
    latitude >= 24 &&
    latitude <= 46.5 &&
    longitude >= 122 &&
    longitude <= 146
  ) {
    return "Asia/Tokyo";
  }
  return null;
}

export function calendarDateInTimeZone(now, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function addCalendarDays(ymd, days) {
  const [year, month, day] = String(ymd).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function visualCrossingDateWindow(now = new Date(), timeZone = null) {
  if (timeZone) {
    const today = calendarDateInTimeZone(now, timeZone);
    return {
      startDate: addCalendarDays(today, -1),
      endDate: addCalendarDays(today, 14),
    };
  }
  const startDate = new Date(now);
  startDate.setDate(now.getDate() - 1);
  const endDate = new Date(now);
  endDate.setDate(now.getDate() + 14);
  return {
    startDate: startDate.toISOString().split("T")[0],
    endDate: endDate.toISOString().split("T")[0],
  };
}

export function buildVisualCrossingTimelineUrl({
  lat,
  long,
  startDate,
  endDate,
  apiKey,
}) {
  return `${VISUAL_CROSSING_TIMELINE_URL}/${lat},${long}/${startDate}/${endDate}?unitGroup=metric&key=${apiKey}&include=days&elements=${VISUAL_CROSSING_ELEMENTS}`;
}

export function forecastValidTime(day, index, now) {
  const derivedDate = new Date(now);
  derivedDate.setDate(now.getDate() + index - 1);
  return day.datetime || derivedDate.toISOString().split("T")[0];
}

export function mapLiveForecastDay(day, index, now) {
  return {
    validTime: forecastValidTime(day, index, now),
    snow: { value: day.snow || 0, snowDepth: day.snowdepth || 0 },
    temperature: {
      max: day.tempmax || null,
      min: day.tempmin || null,
      avg: day.temp || null,
    },
    wind: {
      speed: day.windspeed || null,
      gust: day.windgust || null,
      direction: day.winddir || null,
    },
    precipitation: {
      value: day.precip || null,
      type: day.preciptype || [],
      prob: day.precipprob || null,
    },
    humidity: day.humidity || null,
    conditions: day.conditions || "Unknown",
  };
}

export function mapLiveForecastDays(days, now = new Date()) {
  return days.map((day, index) => mapLiveForecastDay(day, index, now));
}

/** Missing or blank becomes null. Numeric 0 stays 0. */
export function numberOrNull(value) {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function precipTypes(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === "string" && item !== "");
  }
  if (typeof value === "string" && value !== "") return [value];
  return [];
}

export function conditionText(value) {
  if (value == null || value === "") return null;
  return String(value);
}

export function mapArchiveDay(day, index, now) {
  return {
    targetDate: forecastValidTime(day, index, now),
    snowCm: numberOrNull(day.snow),
    precipMm: numberOrNull(day.precip),
    precipProb: numberOrNull(day.precipprob),
    precipType: precipTypes(day.preciptype),
    tMaxC: numberOrNull(day.tempmax),
    tMinC: numberOrNull(day.tempmin),
    tAvgC: numberOrNull(day.temp),
    windKph: numberOrNull(day.windspeed),
    gustKph: numberOrNull(day.windgust),
    windDir: numberOrNull(day.winddir),
    humidity: numberOrNull(day.humidity),
    conditions: conditionText(day.conditions),
  };
}

export function mapArchiveDays(days, now = new Date()) {
  return days.map((day, index) => mapArchiveDay(day, index, now));
}
