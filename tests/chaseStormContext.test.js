import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import express from 'express';
import { mountTripPlanner } from '../api/trips.routes.js';
import { ChaseStorm } from '../models/chaseStorm.model.js';
import {
  projectStormContext, publishStormContext, resolveStormContext,
} from '../services/trips/chase/stormContext.js';
import { buildStormMessages } from '../utils/stormRadar.js';
import { memoryHttp } from './helpers/memoryHttp.js';

const record = {
  _id: 'private-notification-id', userId: 'private-user-id', resortId: 'private-resort-id',
  phone: '+15550101010', email: 'private@example.test', message: 'private notification',
  stormStart: new Date('2027-01-15'), stormEnd: new Date('2027-01-16'),
  peakInches: 12, totalInches: 19, stormRole: 'new',
};
const options = {
  resortSlug: 'snowbird',
  forecastIssuedAt: '2027-01-14T20:00:00Z', forecastCheckedAt: '2027-01-14T20:15:00Z',
  forecastDays: [{ targetDate: '2027-01-15', snowCm: 30, windKph: 20 }, { targetDate: '2027-01-16', snowCm: 18 }],
};

function fixture(overrides = {}) {
  let time = Date.parse('2027-01-15T04:00:00Z');
  const rows = [];
  const refs = [];
  const store = {
    upsert(row) {
      if (rows.some((entry) => entry.stormKey === row.stormKey && entry.stormRevision === row.stormRevision)) return false;
      rows.push(row);
      return true;
    },
    addResortRef(ref) {
      const count = refs.filter(({ stormKey, stormRevision, window }) =>
        stormKey === ref.stormKey && stormRevision === ref.stormRevision && window === ref.window).length;
      if (count >= ref.limit) return false;
      refs.push(ref);
      return true;
    },
    findByDigest(digest, now) {
      const ref = refs.find(({ refDigest, expiresAt }) => refDigest === digest && expiresAt > now);
      if (!ref) return rows.find(({ refDigest }) => refDigest === digest);
      const row = rows.find(({ stormKey, stormRevision }) =>
        stormKey === ref.stormKey && stormRevision === ref.stormRevision);
      return row && { ...row, refDigest: digest, expiresAt: ref.expiresAt };
    },
    findLatest(key) {
      return rows.filter(({ stormKey }) => stormKey === key).reverse().sort((a, b) => b.observedAt - a.observedAt)[0];
    },
    findByResort(slug, now, today, limit) {
      return [...new Set(rows.filter(({ resortSlug }) => resortSlug === slug).map(({ stormKey }) => stormKey))]
        .map((key) => this.findLatest(key)).filter((row) => row.expiresAt > now && row.targetDates.end >= today)
        .slice(0, limit);
    },
    ...overrides,
  };
  const deps = { store, now: () => time };
  return {
    ...deps, rows, refs, advance: (ms) => { time += ms; },
    publish: (source = record, opts = options, ttlMs) => publishStormContext(source, opts, { ...deps, ttlMs }),
    resolve: (ref, hints) => resolveStormContext(ref, hints, deps),
  };
}

function assertPublic(context) {
  assert.deepEqual(Object.keys(context).sort(), [
    'alertRef', 'evidence', 'forecastCheckedAt', 'forecastIssuedAt', 'freshness', 'resortSlug',
    'schemaVersion', 'stormKey', 'stormRevision', 'targetDates', 'timezone',
  ]);
  assert.deepEqual(Object.keys(context.evidence).sort(), ['peakInches', 'stormRole', 'totalInches']);
  assert.deepEqual(Object.keys(context.targetDates).sort(), ['end', 'peak', 'start']);
  for (const field of ['_id', 'userId', 'resortId', 'phone', 'email', 'message']) {
    assert.ok(!JSON.stringify(context).includes(record[field]));
  }
}

test('projects only public fields from a qualified private record and persists only the digest', async () => {
  const f = fixture();
  const context = await f.publish();
  assertPublic(context);
  assert.equal(context.schemaVersion, 1);
  assert.equal(context.stormKey, 'snowbird:2027-01-15');
  assert.deepEqual(context.targetDates, { start: '2027-01-15', end: '2027-01-16', peak: null });
  assert.equal(context.timezone, 'America/Denver');
  assert.equal(context.freshness, 'fresh');
  assert.match(context.alertRef, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(f.rows[0].refDigest, createHash('sha256').update(context.alertRef).digest('hex'));
  assert.ok(!JSON.stringify(f.rows).includes(context.alertRef));
  assert.notEqual(projectStormContext(record, options).alertRef, context.alertRef);
  assert.equal(projectStormContext({ ...record, stormStart: undefined }, options), null);
  assert.equal(projectStormContext({ ...record, peakInches: 0 }, options), null);
  assert.equal(projectStormContext(record, { resortSlug: 'snowbird' }).freshness, 'unknown');

  f.rows[0].userId = record.userId;
  f.rows[0].evidence.email = record.email;
  const resolved = await f.resolve(context.alertRef);
  assert.equal(resolved.status, 'ok');
  assertPublic(resolved.context);
});

test('re-ingest dedupes normalized content and same-day changes resolve to the latest revision', async () => {
  const f = fixture();
  const [first, duplicate] = await Promise.all([
    f.publish(),
    f.publish({ ...record, stormRole: 'checkpoint' }, {
      ...options, forecastIssuedAt: '2027-01-14T21:00:00Z', forecastDays: [...options.forecastDays].reverse(),
    }),
  ]);
  assert.equal(duplicate, null);
  const revised = await f.publish(record, {
    ...options, forecastIssuedAt: '2027-01-14T23:00:00Z',
    forecastDays: [{ ...options.forecastDays[0], windKph: 25 }, options.forecastDays[1]],
  });
  assert.equal(f.rows.length, 2);
  assert.equal(revised.stormKey, first.stormKey);
  assert.notEqual(revised.stormRevision, first.stormRevision);
  const current = { ...revised, alertRef: first.alertRef };
  assert.deepEqual(await f.resolve(first.alertRef), { status: 'revised', context: current, refresh: true });
  assert.deepEqual(await f.resolve(first.alertRef, { expectedRevision: revised.stormRevision }),
    { status: 'ok', context: current });
  const resort = await f.resolve(undefined, { resortSlug: 'snowbird' });
  assert.equal(resort.context.stormRevision, revised.stormRevision);
  assert.notEqual(resort.context.alertRef, revised.alertRef);
  assert.deepEqual(await f.resolve(resort.context.alertRef), resort);
});

test('unknown, mismatched and expired references all fall back', async () => {
  const f = fixture();
  const context = await f.publish(record, options, 500);
  const fallback = { status: 'fallback' };
  assert.deepEqual(await f.resolve('x'.repeat(32)), fallback);
  assert.deepEqual(await f.resolve(context.alertRef, { resortSlug: 'alta' }), fallback);
  const mismatched = fixture({ findByDigest: () => f.rows[0] });
  assert.deepEqual(await mismatched.resolve('x'.repeat(32)), fallback);
  f.advance(499);
  assert.equal((await f.resolve(context.alertRef)).status, 'ok');
  f.advance(1);
  assert.deepEqual(await f.resolve(context.alertRef), fallback);
  assert.deepEqual(await f.resolve(undefined, { resortSlug: 'snowbird' }), fallback);
});

test('resort picker returns distinct public options and recomputes stale freshness', async () => {
  const f = fixture();
  await f.publish();
  await f.publish({ ...record, peakInches: 13 }, {
    ...options, forecastIssuedAt: '2027-01-14T23:00:00Z',
  });
  await f.publish({ ...record, stormStart: '2027-01-19', stormEnd: '2027-01-20' });
  f.advance(20 * 60 * 60 * 1000);
  const app = express();
  app.use(express.json());
  mountTripPlanner(app, { TRIP_PLANNER_ENABLED: 'true', CHASE_ENGINE_ENABLED: 'true' },
    { now: f.now, stormStore: f.store });
  const reply = await memoryHttp(app)('/api/trips/chase/context', {
    method: 'POST', body: JSON.stringify({ resortSlug: 'snowbird' }), headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(reply.status, 200);
  const result = await reply.json();
  assert.equal(result.status, 'choose');
  assert.equal(result.options.length, 2);
  for (const context of result.options) {
    assertPublic(context);
    assert.match(context.alertRef, /^[A-Za-z0-9_-]{32}$/);
    assert.deepEqual(await f.resolve(context.alertRef), { status: 'ok', context });
    assert.equal(context.freshness, 'stale');
  }
  assert.equal(result.options[0].evidence.peakInches, 13);
});

test('resort-local midnight expires a past window without shifting its stored labels', async () => {
  const f = fixture();
  const context = await f.publish({ ...record, stormStart: '2027-01-14', stormEnd: '2027-01-14' });
  assert.equal((await f.resolve(context.alertRef)).context.targetDates.start, '2027-01-14');
  f.advance(3 * 60 * 60 * 1000);
  assert.deepEqual(await f.resolve(context.alertRef), { status: 'fallback' });
});

test('verified web hint and generic SMS arrival formats fall back without a capability', async () => {
  const f = fixture();
  await f.publish();
  const { sms } = buildStormMessages({ triggered: [{
    resortName: 'Snowbird', start: record.stormStart, end: record.stormEnd, peakInches: record.peakInches,
  }] });
  const smsUrl = sms.match(/https:\/\/\S+/)?.[0];
  assert.equal(smsUrl, 'https://powalert.com/dashboard');
  for (const path of ['/go', '/go?from=share&hill=snowbird',
    '/go?resort=snowbird&storm=2027-01-15', '/go?resort=snowbird&day=2027-01-15',
    '/go?passes=ikon&hills=Snowbird', smsUrl]) {
    const arrival = new URL(path, 'https://powalert.com');
    const ref = arrival.searchParams.get('alertRef') ?? undefined;
    assert.deepEqual(await f.resolve(ref), { status: 'fallback' });
  }
});

test('Chase storage indexes expiry and storm revisions without an alertRef field', () => {
  assert.equal(ChaseStorm.schema.path('alertRef'), undefined);
  assert.ok(ChaseStorm.schema.indexes().some(([keys, opts]) => keys.expiresAt === 1 && opts.expireAfterSeconds === 0));
  assert.ok(ChaseStorm.schema.indexes()
    .some(([keys, opts]) => keys.stormKey === 1 && keys.stormRevision === 1 && opts.unique));
});

test('alert and SMS modules do not import Chase context or storage', async () => {
  for (const path of ['services/weatherAlertService.js', 'utils/smsUtils.js', 'utils/stormRadar.js', 'utils/twilioService.js']) {
    const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /(?:trips\/chase|chaseStorm\.model)/);
  }
});

test('resort references store digests, cap writes per revision window and expire before publication references', async () => {
  const f = fixture();
  const published = await f.publish();
  const lookup = () => f.resolve(undefined, { resortSlug: 'snowbird' });
  const { context } = await lookup();
  assert.equal(f.refs[0].refDigest, createHash('sha256').update(context.alertRef).digest('hex'));
  assert.ok(!JSON.stringify(f.refs).includes(context.alertRef));
  for (let i = 1; i < f.refs[0].limit; i += 1) assert.equal((await lookup()).status, 'ok');
  assert.deepEqual(await lookup(), { status: 'fallback' });
  f.advance(60_000);
  assert.equal((await lookup()).status, 'ok');
  const revised = await f.publish({ ...record, peakInches: 13 }, {
    ...options, forecastIssuedAt: '2027-01-14T23:00:00Z',
  });
  assert.equal((await f.resolve(context.alertRef)).status, 'revised');
  assert.equal((await f.resolve(context.alertRef)).context.stormRevision, revised.stormRevision);
  f.advance(14 * 60_000);
  assert.deepEqual(await f.resolve(context.alertRef), { status: 'fallback' });
  assert.equal((await f.resolve(published.alertRef)).status, 'revised');
});
