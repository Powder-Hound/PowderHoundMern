import assert from 'node:assert/strict';
import { memoryHttp } from './helpers/memoryHttp.js';
import { after, test } from 'node:test';
import express from 'express';
import { mountTripPlanner } from '../api/trips.routes.js';
import { catalog, resortSummary } from '../data/trips/resorts.v1.js';
import { chooseDates, passFit, planTrip, scoreResort } from '../services/trips/planner.js';
import { parseApproval } from '../scripts/approve-trip-lodging.js';
import { lodgingSeed, publicLodgingLinks } from '../services/trips/lodging.js';
import { MockDuffelStaysAdapter, TestDuffelStaysAdapter } from '../services/trips/duffel.js';

const fetchBefore = globalThis.fetch;
globalThis.fetch = () => { throw new Error('Network is disabled in trip planner tests'); };
after(() => { globalThis.fetch = fetchBefore; });

const generatedAt = '2026-12-03T00:00:00.000Z';
const dates = { startDate: '2027-01-14', endDate: '2027-01-16' };
const drive = {
  ...dates, resortSlug: 'snowbird', origin: { type: 'drive', city: 'Salt Lake City' },
  party: [{ role: 'adult', sport: 'ski', ability: 'intermediate' }], passes: ['ikon'], budget: 'mid',
};
const find = (slug) => catalog.find((row) => row.slug === slug);
const approved = { resortSlug: 'snowbird', status: 'approved', url: 'https://expedia.com/affiliate/SYNTHETIC' };
const enabled = { TRIP_PLANNER_ENABLED: 'true' };

test('pilot catalog has unique slugs, season evidence, and a pending lodging seed for every resort', () => {
  assert.equal(catalog.length, 14);
  assert.equal(new Set(catalog.map(({ slug }) => slug)).size, 14);
  assert.deepEqual(lodgingSeed.map(({ resortSlug }) => resortSlug), catalog.map(({ slug }) => slug));
  assert.ok(lodgingSeed.every(({ status, url }) => status === 'pending-remint' && url === null));
  for (const row of catalog) {
    assert.equal(resortSummary(row).season, '2026-27');
    assert.equal(Object.keys(row.passes).length, 4);
    for (const fact of [...Object.values(row.passes), ...Object.values(row.facts)]) {
      assert.equal(new URL(fact.sourceUrl).protocol, 'https:');
      assert.equal(typeof fact.verified, 'boolean');
      assert.ok(fact.verified ? Number.isFinite(Date.parse(fact.verifiedAt)) : fact.verifiedAt === null);
    }
  }
});

test('pass family membership is conditional and outside-season access remains a check', () => {
  assert.equal(passFit(find('snowbird'), ['ikon'], [dates.startDate]).status, 'limited');
  assert.equal(passFit(find('snowbird'), ['none'], [dates.startDate]).status, 'not-covered');
  assert.equal(passFit(find('snowbird'), ['ikon'], ['2028-01-15']).status, 'check');
  assert.equal(passFit(find('snowbird'), ['indy'], [dates.startDate]).status, 'check');
});

test('date flexibility reaches a ski day and leaves distant storms outside the hold', () => {
  const fly = { ...drive, origin: { type: 'fly', airport: 'LAX' }, flexDays: 2 };
  assert.deepEqual(chooseDates({ ...fly, stormDate: '2027-01-17' }), {
    start: '2027-01-16', end: '2027-01-18', powderDay: '2027-01-17', holdDate: '2027-01-17',
  });
  assert.equal(chooseDates({ ...fly, stormDate: '2027-01-18' }).powderDay, undefined);
});

test('rankings are deterministic, respect snowboard policy and favor a fit for kids', () => {
  const requestBody = { ...drive, resortSlug: undefined };
  const plan = planTrip(requestBody, { generatedAt });
  assert.deepEqual(planTrip(requestBody, { generatedAt }), plan);
  assert.ok(plan.alternatives.length <= 2);
  const board = { ...requestBody, party: [{ ...drive.party[0], sport: 'board' }] };
  assert.equal(scoreResort(find('alta'), board, chooseDates(board)).feasible, false);
  const family = {
    ...drive, origin: { type: 'drive', city: 'Denver' }, passes: ['epic'],
    party: [{ role: 'child', ageBand: '6-12', sport: 'ski', ability: 'beginner' }],
  };
  assert.equal(scoreResort(find('breckenridge'), family, chooseDates(family)).childLessons, true);
  assert.ok(scoreResort(find('breckenridge'), family, chooseDates(family)).score >
    scoreResort(find('vail'), family, chooseDates(family)).score);
});

test('closed roads block legs and offer alternatives with official status checks', () => {
  const plan = planTrip(drive, { generatedAt, roadStatuses: { snowbird: 'closed' } });
  assert.deepEqual(plan.travel.legs, []);
  assert.match(plan.checks[0].label, /closed/i);
  assert.match(plan.checks[0].sourceUrl, /udot/);
  assert.ok(plan.alternatives.length);
});

test('flight links are direct and transfers have road checks', () => {
  const plan = planTrip({
    ...drive, resortSlug: 'palisades-tahoe', origin: { type: 'fly', airport: 'LAX' },
  }, { generatedAt });
  assert.equal(plan.travel.legs[0].to, 'RNO');
  const flights = plan.travel.links.filter(({ kind }) => kind === 'flight');
  assert.equal(flights.length, 2);
  for (const flight of flights) {
    assert.equal(flight.compensated, false);
    assert.equal(flight.commissionNote, 'No commission');
    assert.match(flight.url, /2027-01-14/);
    assert.match(flight.url, /2027-01-16/);
    assert.doesNotMatch(flight.url, /affiliate|utm_|affilid/i);
  }
  assert.ok(plan.travel.links.some(({ kind }) => kind === 'road'));
});

test('operator links require a verified source and add the regional avalanche check', () => {
  const plan = planTrip({ ...drive, wants: ['cat'] }, { generatedAt });
  assert.equal(plan.onMountain.guides[0].kind, 'operator');
  assert.ok(plan.checks.some(({ kind }) => kind === 'avalanche'));
  const other = planTrip({ ...drive, resortSlug: 'vail', wants: ['heli'] }, { generatedAt });
  assert.deepEqual(other.onMountain.guides, []);
});

test('approval and a live flag are both required to expose an Expedia URL', () => {
  assert.equal(publicLodgingLinks([approved]).find((row) => row.status === 'approved').url, undefined);
  for (const row of [{ ...approved, status: 'pending-remint' }, { ...approved, status: 'retired' },
    { ...approved, url: 'https://expedia.com.attacker.example/affiliate/a' }]) {
    assert.ok(publicLodgingLinks([row], true).every((item) => !Object.hasOwn(item, 'url')));
  }
  const options = { generatedAt, lodgingLinks: [approved] };
  assert.equal(planTrip(drive, options).lodging.link, undefined);
  assert.equal(planTrip(drive, { ...options, fixture: true, lodgingLinksLive: true }).lodging.link, undefined);
  const { lodging } = planTrip(drive, { ...options, lodgingLinksLive: true });
  assert.equal(lodging.link.url, approved.url);
  assert.equal(lodging.link.compensated, true);
  assert.equal(lodging.disclosure, 'PowAlert may earn a commission if you book.');
});

const staySearch = { coordinates: [40.584, -111.658], radiusKm: 3, checkIn: dates.startDate,
  checkOut: dates.endDate, adults: 2, rooms: 1 };
const confirm = (quote) => ({ quoteId: quote.id, confirm: true, guest: { synthetic: true } });

test('mock stays search radius and occupancy, rates, booking retry and cancellation', () => {
  const adapter = new MockDuffelStaysAdapter();
  assert.deepEqual(adapter.search({ ...staySearch, coordinates: [0, 0] }), []);
  assert.deepEqual(adapter.search({ ...staySearch, adults: 3 }), []);
  const [offer] = adapter.search(staySearch);
  const [rate] = adapter.rates(offer.id);
  assert.equal(rate.total_amount, '456.00');
  const quote = adapter.quote(rate.id);
  assert.throws(() => adapter.book({ ...confirm(quote), confirm: false }), { code: 'confirmation_required' });
  const booking = adapter.book(confirm(quote));
  assert.deepEqual(adapter.book(confirm(quote)), booking);
  assert.throws(() => adapter.book({ ...confirm(quote), idempotencyKey: 'second' }), { code: 'quote_already_booked' });
  const otherQuote = adapter.quote(rate.id);
  assert.throws(() => adapter.book({ ...confirm(otherQuote), idempotencyKey: quote.id }), { code: 'idempotency_conflict' });
  assert.equal(adapter.cancel(booking.id).status, 'cancelled');
  assert.equal(adapter.getBooking(booking.id).status, 'cancelled');
});

test('changes and expiry issue a fresh quote that still needs confirmation', () => {
  let clock = Date.parse(generatedAt);
  let price;
  const adapter = new MockDuffelStaysAdapter({
    now: () => clock,
    currentTerms: (rate) => ({ ...rate, total_amount: price ?? rate.total_amount }),
  });
  const [offer] = adapter.search(staySearch);
  const quote = adapter.quote(offer.rates[0].id);
  price = '500.00';
  let changed;
  assert.throws(() => adapter.book(confirm(quote)), (error) => {
    changed = error.quote;
    return error.code === 'quote_changed' && changed.total_amount === price && changed.id !== quote.id;
  });
  assert.throws(() => adapter.book(confirm(quote)), { code: 'quote_changed' });
  clock = Date.parse(changed.expires_at);
  let fresh;
  assert.throws(() => adapter.book(confirm(changed)), (error) => {
    fresh = error.quote;
    return error.code === 'quote_expired' && fresh.id !== changed.id;
  });
  assert.equal(adapter.book(confirm(fresh)).status, 'confirmed');
});

test('startup rejects live tokens even with planner disabled and validates test-mode credentials', () => {
  assert.throws(() => mountTripPlanner(express(), { DUFFEL_ACCESS_TOKEN: 'duffel_live_example' }), /Live Duffel/);
  assert.throws(() => new TestDuffelStaysAdapter({ DUFFEL_MODE: 'mock' }), /test token/);
  assert.throws(() => mountTripPlanner(express(), { ...enabled, DUFFEL_MODE: 'test' }), /test token/);
  const stub = new TestDuffelStaysAdapter({ DUFFEL_MODE: 'test', DUFFEL_ACCESS_TOKEN: 'duffel_test_example' });
  assert.throws(() => stub.search(staySearch), { code: 'stays_unavailable' });
});

function serve(env, options) {
  const app = express();
  app.use(express.json());
  mountTripPlanner(app, env, options);
  const send = memoryHttp(app);
  return async (path, data, headers = {}) => {
    const response = await send(`/api/trips${path}`, data && {
      method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json', ...headers },
    });
    const body = response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text();
    return { status: response.status, headers: response.headers, body };
  };
}

test('planner is 404 when off and stays are 404 in default mode', async () => {
  const off = serve({ TRIP_PLANNER_ENABLED: '1', DUFFEL_MODE: 'mock' });
  assert.equal((await off('/resorts')).status, 404);
  assert.equal((await off('/plan', drive)).status, 404);
  const on = serve(enabled);
  assert.equal((await on('/resorts')).body.resorts.length, 14);
  assert.equal((await on('/plan', drive)).status, 200);
  assert.equal((await on('/stays/search', {})).status, 404);
});

test('signed-out routes validate bodies and apply the same lodging gate', async () => {
  const loadLodging = () => [approved];
  const on = serve({ ...enabled, LODGING_LINKS_LIVE: 'true' }, { loadLodging });
  assert.ok((await on('/lodging-links')).body.links.some((row) => row.url === approved.url));
  const planned = await on('/plan', { ...drive, unrelated: 'ignore' });
  assert.equal(planned.status, 200);
  assert.equal(planned.body.plan.lodging.link.url, approved.url);
  assert.equal(planned.body.plan.id, (await on('/plan', drive)).body.plan.id);
  const off = serve(enabled, { loadLodging });
  assert.ok((await off('/lodging-links')).body.links.every((row) => !row.url));
  assert.equal((await off('/plan', drive)).body.plan.lodging.link, undefined);
  for (const bad of [{ ...drive, origin: { type: 'fly', airport: '12!' } },
    { ...drive, startDate: '2027-02-30' }, { ...drive, startDate: dates.endDate, endDate: dates.startDate },
    { ...drive, flexDays: '2' }, { ...drive, party: [] }, { ...drive, party: [null] }]) {
    assert.equal((await on('/plan', bad)).status, 400);
  }
});

test('mock endpoints use an explicit confirmation and return a stable retry', async () => {
  const call = serve({ ...enabled, DUFFEL_MODE: 'mock' });
  const { body } = await call('/stays/search', {
    resortSlug: 'snowbird', checkIn: dates.startDate, checkOut: dates.endDate, adults: 2, rooms: 1,
  });
  assert.equal(body.mode, 'mock');
  const quoted = await call('/stays/quote', { rateId: body.results[0].rateId });
  assert.equal(quoted.body.quote.totalAmount, '456.00');
  const order = confirm(quoted.body.quote);
  assert.equal((await call('/stays/book', { ...order, confirm: 'true' })).status, 400);
  assert.equal((await call('/stays/book', { ...order, guest: { firstName: 'Someone' } })).status, 400);
  const [first, second] = await Promise.all([
    call('/stays/book', order, { 'Idempotency-Key': 'test-key' }),
    call('/stays/book', order, { 'Idempotency-Key': 'test-key' }),
  ]);
  assert.equal(first.status, 200);
  assert.deepEqual(second.body, first.body);
});

test('trip requests share a bounded IP rate limit', async () => {
  let clock = 0;
  const call = serve(enabled, { now: () => clock });
  for (let i = 0; i < 60; i++) assert.equal((await call('/resorts')).status, 200);
  const limited = await call('/resorts');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  clock = 60_000;
  assert.equal((await call('/resorts')).status, 200);
});

test('lodging approval CLI defaults to offline dry run and refuses a URI without apply', () => {
  const args = ['--resort', 'snowbird', '--url', approved.url, '--approved-by', 'Sample Admin'];
  assert.equal(parseApproval(args).apply, undefined);
  assert.throws(() => parseApproval([...args, '--uri', 'mongodb://127.0.0.1/trip_test']), /explicit --apply/);
  assert.throws(() => parseApproval([...args, '--apply', '--uri', 'mongodb://example.org/trip_test']), /local Mongo URI/);
});


test('fly plans need two nights, and verified gateway plans have ski days', async () => {
  const send = serve(enabled);
  const fly = { ...drive, stormDate: '2027-01-15', origin: { type: 'fly', airport: 'JFK' } };
  for (const endDate of [dates.startDate, '2027-01-15']) {
    const response = await send('/plan', { ...fly, endDate });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body.fields, ['endDate']);
  }
  const { body: { plan } } = await send('/plan', fly);
  assert.equal(plan.travel.legs[0].to, 'SLC');
  assert.equal(plan.days[1].title, 'Ski Snowbird');
  assert.ok(plan.days[1].links.some(({ label }) => label === 'Snowbird lift and trail report'));
  assert.equal(plan.passFit.label, 'Ikon lists Snowbird');
  assert.ok(plan.alternatives.every(({ reason }) => reason));
});

test('the night before a drive trip keeps the storm day available to ski', () => {
  const stormDate = '2027-01-15';
  const plan = planTrip({ ...drive, origin: { type: 'drive' }, stormDate, endDate: stormDate });
  assert.equal(plan.dates.holdDate, stormDate);
  assert.deepEqual(plan.days.map(({ title }) => title), ['Travel day', 'Ski Snowbird and head home']);
  assert.deepEqual(plan.travel.legs.map(({ label }) => label), ['Drive to Snowbird', 'Drive home']);
  assert.deepEqual(plan.why, []);
});

test('catalog distinguishes documented pass memberships from unknowns', () => {
  assert.equal(find('loveland').passes.indy.value, true);
  assert.equal(find('snowbird').passes.epic.verified, false);
  for (const slug of ['arapahoe-basin', 'palisades-tahoe']) {
    assert.equal(find(slug).passes['mountain-collective'].value, false);
    assert.equal(find(slug).passes['mountain-collective'].verified, true);
  }
});

test('Chase context requires both flags and leaves the enabled Phase 1 plan available', async () => {
  const chase = { CHASE_ENGINE_ENABLED: 'true' };
  assert.equal((await serve(chase)('/chase/context', {})).status, 404);
  for (const value of [undefined, 'false', '1']) {
    const call = serve({ ...enabled, CHASE_ENGINE_ENABLED: value }, { loadLodging: () => [] });
    assert.equal((await call('/chase/context', {})).status, 404);
    assert.equal((await call('/plan', drive)).status, 200);
  }
});

test('Chase route validates its body and delegates only valid lookups to the injected store', async () => {
  const alertRef = 'a'.repeat(32);
  const lookups = [];
  const call = serve({ ...enabled, CHASE_ENGINE_ENABLED: 'true' }, {
    stormStore: {
      findByDigest(digest) {
        lookups.push(digest);
        return null;
      },
    },
  });
  for (const body of [[], { alertRef: {} }, { alertRef: '!' }, { alertRef: 'a'.repeat(65) },
    { expectedRevision: 'a'.repeat(65) }, { expectedRevision: 'z'.repeat(64) },
    { resortSlug: 'n'.repeat(128) }, { resortSlug: 'unknown' }, { alertRef, userId: 'private' }]) {
    assert.equal((await call('/chase/context', body)).status, 400);
  }
  assert.equal(lookups.length, 0);
  assert.deepEqual((await call('/chase/context', {})).body, { status: 'fallback' });
  const reply = await call('/chase/context', { alertRef, resortSlug: 'snowbird' });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.deepEqual(reply.body, { status: 'fallback' });
  assert.match(lookups[0], /^[a-f0-9]{64}$/);
});
