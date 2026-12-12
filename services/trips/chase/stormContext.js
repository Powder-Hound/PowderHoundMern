import { Buffer } from 'node:buffer';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { catalog } from '../../../data/trips/resorts.v1.js';
import { STALE_AFTER_MS } from '../../../utils/forecastFreshness.js';
import { isIsoDate } from '../../../utils/forecastSnapshotDocs.js';

export const DEFAULT_STORM_TTL_MS = 72 * 60 * 60 * 1000;
export const ALERT_REF_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;
export const STORM_REVISION_PATTERN = /^[a-f0-9]{64}$/;
export const MAX_STORM_OPTIONS = 8;
const REF_WINDOW_MS = 60_000;
const RESORT_REF_TTL_MS = 15 * REF_WINDOW_MS;
const RESORT_REF_LIMIT = 120;

const timezones = new Map(catalog.map(({ slug, facts }) => [slug, facts.timezone.value]));
const roles = new Set(['new', 'checkpoint', 'upgrade', 'monitoring']);
const forecastFields = ['snowCm', 'precipMm', 'precipProb', 'tMaxC', 'tMinC', 'tAvgC',
  'windKph', 'gustKph', 'windDir', 'humidity'];
const digest = (value) => createHash('sha256').update(value).digest('hex');
const number = (value) => Number.isFinite(value) ? value : null;

function timestamp(value) {
  if (!(value instanceof Date) && typeof value !== 'string') return null;
  const ms = Date.parse(value instanceof Date ? value.toJSON() : value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// Alert Dates encode the forecast's local calendar labels as UTC midnight.
function calendarDate(value) {
  const day = (value instanceof Date ? value.toJSON() : value)?.slice?.(0, 10);
  return isIsoDate(day) ? day : null;
}

function localToday(timezone, now) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const part = (type) => parts.find((entry) => entry.type === type).value;
  return [part('year'), part('month'), part('day')].join('-');
}

function publicContext(row, alertRef, now) {
  const checked = Date.parse(row.forecastCheckedAt);
  return {
    schemaVersion: 1,
    alertRef,
    stormKey: row.stormKey,
    stormRevision: row.stormRevision,
    resortSlug: row.resortSlug,
    targetDates: { start: row.targetDates.start, end: row.targetDates.end, peak: row.targetDates.peak },
    timezone: row.timezone,
    forecastIssuedAt: row.forecastIssuedAt,
    forecastCheckedAt: row.forecastCheckedAt,
    freshness: !Number.isFinite(checked) || checked > now ? 'unknown' :
      now - checked > STALE_AFTER_MS ? 'stale' : 'fresh',
    evidence: { peakInches: row.evidence.peakInches, totalInches: row.evidence.totalInches, stormRole: row.evidence.stormRole },
  };
}

function normalizedDays(forecastDays, start, end) {
  // Snapshot rows use metric units and already carry resort-local target dates.
  return forecastDays.filter(({ targetDate }) => isIsoDate(targetDate) && targetDate >= start && targetDate <= end)
    .sort((a, b) => a.targetDate.localeCompare(b.targetDate))
    .map((day) => [
      day.targetDate, ...forecastFields.map((field) => number(day[field])),
      [...new Set(Array.isArray(day.precipType) ? day.precipType.filter((value) => typeof value === 'string') : [])].sort(),
      typeof day.conditions === 'string' ? day.conditions.trim() : null,
      number(day.point?.lat), number(day.point?.lon), number(day.point?.elevM),
    ]);
}

export function projectStormContext(record, {
  resortSlug, forecastIssuedAt, forecastCheckedAt, forecastDays = [], now = Date.now,
} = {}) {
  const timezone = timezones.get(resortSlug);
  const start = calendarDate(record.stormStart);
  const end = calendarDate(record.stormEnd);
  const peak = calendarDate(record.peakDate);
  const { peakInches, totalInches } = record;
  const stormRole = record.stormRole ?? record.lastTrigger;
  if (!timezone || !start || !end || end < start || (peak && (peak < start || peak > end)) ||
      !Number.isFinite(peakInches) || peakInches <= 0 || !Number.isFinite(totalInches) || totalInches < peakInches) {
    return null;
  }

  const days = normalizedDays(forecastDays, start, end);

  // Start anchors identity even when the forecast shifts the peak within the window.
  const stormKey = `${resortSlug}:${start}`;
  const stormRevision = digest(JSON.stringify([stormKey, end, peak, peakInches, totalInches, days]));
  return publicContext({
    stormKey, stormRevision, resortSlug, targetDates: { start, end, peak }, timezone,
    forecastIssuedAt: timestamp(forecastIssuedAt), forecastCheckedAt: timestamp(forecastCheckedAt),
    evidence: { peakInches, totalInches, stormRole: roles.has(stormRole) ? stormRole : null },
  }, randomBytes(24).toString('base64url'), Number(now()));
}

// The store returns true only for the writer that publishes this storm/revision.
export async function publishStormContext(record, opts, { store, now = Date.now, ttlMs = DEFAULT_STORM_TTL_MS }) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError('Invalid Chase storm TTL');
  const time = Number(now());
  const context = projectStormContext(record, { ...opts, now: () => time });
  if (!context || context.targetDates.end < localToday(context.timezone, time)) return null;

  const { alertRef } = context;
  const fields = { ...context };
  delete fields.alertRef;
  delete fields.freshness;
  const observedAt = new Date(context.forecastIssuedAt ?? context.forecastCheckedAt ?? time);
  const inserted = await store.upsert({
    ...fields,
    dailyWind: normalizedDays(opts.forecastDays ?? [], context.targetDates.start, context.targetDates.end)
      .map(([date, , , , , , , windKph, gustKph, windDir, , , , lat, lon, elevM]) =>
        ({ date, windKph, gustKph, windDir, point: { lat, lon, elevM } })),
    refDigest: digest(alertRef), expiresAt: new Date(time + ttlMs), observedAt,
  });
  return inserted ? context : null;
}

export async function resolveStormContext(alertRef, { expectedRevision, resortSlug } = {}, { store, now = Date.now, includeDailyWind = false }) {
  const fallback = { status: 'fallback' };
  if (resortSlug !== undefined && !timezones.has(resortSlug)) return fallback;
  const time = Number(now());
  const active = (row) => row && new Date(row.expiresAt).getTime() > time &&
    row.targetDates.end >= localToday(row.timezone, time);

  if (alertRef !== undefined) {
    if (typeof alertRef !== 'string' || !ALERT_REF_PATTERN.test(alertRef)) return fallback;
    const refDigest = digest(alertRef);
    const matched = await store.findByDigest(refDigest, new Date(time));
    if (!matched || !STORM_REVISION_PATTERN.test(matched.refDigest) ||
        !timingSafeEqual(Buffer.from(refDigest, 'hex'), Buffer.from(matched.refDigest, 'hex')) ||
        !active(matched) || (resortSlug && matched.resortSlug !== resortSlug)) return fallback;
    const row = await store.findLatest(matched.stormKey);
    if (!active(row)) return fallback;
    expectedRevision ??= matched.stormRevision;
    const context = publicContext(row, alertRef, time);
    return expectedRevision !== context.stormRevision
      ? { status: 'revised', context, refresh: true }
      : { status: 'ok', context, ...(includeDailyWind && { dailyWind: row.dailyWind ?? [] }) };
  }

  if (!resortSlug) return fallback;
  try {
    const today = localToday(timezones.get(resortSlug), time);
    const choices = await store.findByResort(resortSlug, new Date(time), today, MAX_STORM_OPTIONS);
    const eligible = choices.filter(active);
    if (!eligible.length) return fallback;
    const window = Math.floor(time / REF_WINDOW_MS);
    const options = [];
    for (const choice of eligible) {
      const ref = randomBytes(24).toString('base64url');
      const expiresAt = new Date(Math.min(new Date(choice.expiresAt).getTime(),
        window * REF_WINDOW_MS + RESORT_REF_TTL_MS));
      if (!await store.addResortRef({
        stormKey: choice.stormKey, stormRevision: choice.stormRevision, window, expiresAt,
        refDigest: digest(ref), limit: RESORT_REF_LIMIT,
      })) return fallback;
      options.push(publicContext(choice, ref, time));
    }
    if (options.length > 1) return { status: 'choose', options };
    const [context] = options;
    return expectedRevision && expectedRevision !== context.stormRevision
      ? { status: 'revised', context, refresh: true }
      : { status: 'ok', context, ...(includeDailyWind && { dailyWind: eligible[0].dailyWind ?? [] }) };
  } catch {
    return fallback;
  }
}
