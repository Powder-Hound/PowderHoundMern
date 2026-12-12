import { Buffer } from 'node:buffer';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { catalog, resortSummary } from '../../../data/trips/resorts.v1.js';

export const CREW_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const CREW_CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
export const CREW_VOTES = ['in', 'maybe', 'out'];
export const CREW_OPTION = 'trip';
export const MAX_CREW_VOTES = 200;

const credential = () => randomBytes(32).toString('base64url');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const matches = (stored, expected) => typeof stored === 'string' && /^[a-f0-9]{64}$/.test(stored) &&
  timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(expected, 'hex'));
const refresh = '/api/trips/chase/context';
const freshnessNote = 'Dates are frozen. Check the current storm before making plans.';

function snapshotOf(plan) {
  const resort = catalog.find(({ slug }) => slug === plan.resort.slug);
  const { slug, name } = resortSummary(resort);
  const { start, end, skiDays } = plan.chase.dates;
  const { forecastIssuedAt, forecastCheckedAt, freshness, timezone } = plan.chase;
  return {
    schemaVersion: 1,
    resort: { slug, name }, dates: { start, end, skiDays: [...skiDays] },
    timezone, generatedAt: plan.generatedAt, forecastIssuedAt, forecastCheckedAt, freshness,
  };
}

function publicCrew(row) {
  const { resort, dates, timezone, generatedAt, forecastIssuedAt, forecastCheckedAt, freshness } = row.snapshot;
  const { counts, sourceRevision, expiresAt } = row;
  return {
    snapshot: {
      schemaVersion: 1, resort: { slug: resort.slug, name: resort.name },
      dates: { start: dates.start, end: dates.end, skiDays: [...dates.skiDays] },
      timezone, generatedAt, forecastIssuedAt, forecastCheckedAt, freshness,
    },
    sourceRevision, expiresAt,
    options: [{ id: CREW_OPTION, counts: { in: counts.in, maybe: counts.maybe, out: counts.out } }],
    freshnessNote, refresh,
    rsvpNote: 'Counts represent adult browser responses.',
  };
}

export function createCrewService({ store, now }) {
  const active = (row) => row?.expiresAt > new Date(now());

  async function find(token) {
    const tokenDigest = digest(token);
    const row = await store.findByDigest(tokenDigest, now);
    return active(row) && matches(row.tokenDigest, tokenDigest) ? row : null;
  }

  return {
    async create(plan) {
      const token = credential();
      const ownerKey = credential();
      const row = {
        shareId: credential(), tokenDigest: digest(token), ownerDigest: digest(ownerKey),
        snapshot: snapshotOf(plan), sourceRevision: plan.chase.stormRevision,
        expiresAt: new Date(now() + CREW_LIFETIME_MS), optionId: CREW_OPTION,
        counts: { in: 0, maybe: 0, out: 0 },
      };
      await store.create(row);
      return { ...publicCrew(row), token, shareId: row.shareId, ownerKey, sharePath: `/go/crew#${token}` };
    },

    async resolve(token) {
      const row = await find(token);
      return active(row) ? publicCrew(row) : null;
    },

    async rsvp({ token, voterKey, optionId, vote }) {
      const row = await find(token);
      if (!row || row.optionId !== optionId) return null;
      const responseDigest = digest(`${row.tokenDigest}:${voterKey}`);
      const updated = await store.vote(row, { responseDigest, optionId, vote, expiresAt: row.expiresAt }, now);
      return active(updated) ? publicCrew(updated) : null;
    },

    async revoke({ shareId, ownerKey }) {
      const row = await store.findById(shareId, now);
      const ownerDigest = digest(ownerKey);
      return active(row) && matches(row.ownerDigest, ownerDigest) && await store.revoke(row, now);
    },
  };
}
