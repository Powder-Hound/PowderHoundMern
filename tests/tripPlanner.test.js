import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildChasePlan } from '../services/trips/chase/plan.js';
import { publishStormContext } from '../services/trips/chase/stormContext.js';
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

const chaseNow = () => Date.parse('2027-01-14T22:00:00Z');
const chaseAt = new Date(chaseNow()).toISOString();
const chaseFly = {
  ...drive, endDate: '2027-01-17', origin: { type: 'fly', airport: 'JFK' }, lodgingStyle: 'walk-to-lift',
  chase: { schemaVersion: 1, alertRef: 'synthetic_fixture_alert_ref' },
};
const chaseContext = {
  resortSlug: 'snowbird', stormRevision: '1'.repeat(64), timezone: 'America/Denver',
  targetDates: { start: '2027-01-15', end: '2027-01-17', peak: '2027-01-17' },
  forecastIssuedAt: chaseAt, forecastCheckedAt: chaseAt, freshness: 'fresh',
};
const buildChase = (request = chaseFly, options) =>
  buildChasePlan(request, chaseContext, { generatedAt: chaseAt, ...options });

test('Phase 1 flight fixture matches exactly without the Chase namespace', async () => {
  const expected = JSON.parse(await readFile(new URL('./fixtures/trip-plan-legacy.json', import.meta.url)));
  const request = { ...chaseFly };
  delete request.chase;
  Object.assign(request, { stormDate: '2027-01-15', wants: ['rentals'],
    party: [...drive.party, { ...drive.party[0], ability: 'advanced' }] });
  assert.deepEqual(planTrip(request, { generatedAt, fixture: true, staySearchAvailable: true }), expected.plan);
  const on = serve({ ...enabled, CHASE_ENGINE_ENABLED: 'true', DUFFEL_MODE: 'mock' },
    { now: () => Date.parse(generatedAt), loadLodging: () => [] });
  assert.deepEqual((await on('/plan', request)).body, { plan: { ...expected.plan, fixture: false } });
});

test('Chase is opt-in and validates private pass inputs before resolving storms', async () => {
  const off = serve(enabled, { loadLodging: () => [] });
  assert.equal((await off('/plan', chaseFly)).status, 404);
  const on = serve({ ...enabled, CHASE_ENGINE_ENABLED: 'true' }, {
    stormStore: { findByDigest: () => assert.fail('invalid requests must not look up a storm') },
  });
  for (const chase of [null, {}, { ...chaseFly.chase, person: 'private' },
    { ...chaseFly.chase, passProducts: [{ slot: 1, family: 'ikon', variant: 'base', season: '2026-27' }] }]) {
    assert.equal((await on('/plan', { ...chaseFly, chase })).status, 400);
  }
});

test('Chase resolves the resort and revision and keeps lodging approvals out of the plan', async () => {
  let row;
  const stormStore = { upsert: (next) => { row = next; return true; },
    findByDigest: (digest) => digest === row.refDigest ? row : null, findLatest: () => row };
  const published = await publishStormContext({
    stormStart: '2027-01-15', stormEnd: '2027-01-17', peakDate: '2027-01-17', peakInches: 9, totalInches: 12,
  }, { resortSlug: 'snowbird', forecastIssuedAt: chaseAt, forecastCheckedAt: chaseAt,
    forecastDays: [{ targetDate: '2027-01-15', windKph: 21, gustKph: 40, windDir: 270 }] },
  { store: stormStore, now: chaseNow });
  const on = serve({ ...enabled, CHASE_ENGINE_ENABLED: 'true', LODGING_LINKS_LIVE: 'true' }, {
    stormStore, now: chaseNow, loadLodging: () => assert.fail('Chase must not load lodging approvals'),
  });
  const noProducts = await on('/plan', { ...chaseFly, chase: { schemaVersion: 1, alertRef: published.alertRef } });
  assert.equal(noProducts.status, 200);
  const request = { ...chaseFly, chase: { ...chaseFly.chase, alertRef: published.alertRef,
    passProducts: [{ slot: 0, family: 'ikon', variant: 'base', season: '2026-27' }] } };
  const response = await on('/plan', request);
  assert.equal(response.status, 200);
  assert.equal(response.body.plan.chase.stormRevision, published.stormRevision);
  assert.equal(response.body.plan.chase.terrainCalls[0].dailyWind.windKph, 21);
  assert.equal(response.body.plan.chase.passMatches[0].status, 'check');
  assert.ok(!JSON.stringify(response.body).includes(published.alertRef));
  const changed = await on('/plan', { ...request, chase: { ...request.chase, expectedRevision: '0'.repeat(64) } });
  assert.deepEqual(changed.body, { error: 'storm_revised', chase: {
    stormRevision: published.stormRevision, refresh: '/api/trips/chase/context',
  } });
  assert.equal(changed.status, 409);
  assert.equal((await on('/plan', { ...request, resortSlug: 'alta' })).status, 404);
});

test('Chase plan API preserves exact deterministic bytes with phrasing off or a zero pool', async () => {
  let row;
  let calls = 0;
  const stormStore = { upsert: (next) => { row = next; return true; },
    findByDigest: () => row, findLatest: () => row };
  const published = await publishStormContext({
    stormStart: '2027-01-15', stormEnd: '2027-01-17', peakDate: '2027-01-17', peakInches: 9, totalInches: 12,
  }, { resortSlug: 'snowbird', forecastIssuedAt: chaseAt, forecastCheckedAt: chaseAt },
  { store: stormStore, now: chaseNow });
  const request = { ...chaseFly, chase: { ...chaseFly.chase, alertRef: published.alertRef } };
  const env = { ...enabled, CHASE_ENGINE_ENABLED: 'true' };
  const options = { stormStore, now: chaseNow };
  const app = express();
  mountTripPlanner(app, env, options);
  const response = await memoryHttp(app)('/api/trips/plan', {
    method: 'POST', body: JSON.stringify(request), headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(response.status, 200);
  const baseline = await response.text();
  const enrichChase = async (_plan, { wait, stormKey, readActiveStorm }) => {
    calls += 1;
    assert.equal(wait, false);
    assert.equal((await readActiveStorm(stormKey)).stormRevision, published.stormRevision);
    return { reason: 'pending' };
  };
  for (const flags of [{}, { CHASE_LLM_MODE: 'off', CHASE_POOL_USD: '1' },
    { CHASE_LLM_MODE: 'live', CHASE_POOL_USD: '0' }]) {
    const candidate = express();
    mountTripPlanner(candidate, { ...env, ...flags }, { ...options, enrichChase });
    const actual = await memoryHttp(candidate)('/api/trips/plan', {
      method: 'POST', body: JSON.stringify(request), headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(actual.status, 200);
    assert.equal(await actual.text(), baseline);
  }
  assert.equal(calls, 0);
  const live = serve({ ...env, CHASE_LLM_MODE: 'live', CHASE_POOL_USD: '1' }, { ...options, enrichChase });
  const { body, status } = await live('/plan', request);
  assert.equal(status, 200);
  assert.deepEqual(body.plan.chase.enrichment, { reason: 'pending' });
  delete body.plan.chase.enrichment;
  assert.equal(JSON.stringify(body), baseline);
  assert.equal(calls, 1);
});

test('Chase shifts dates within explicit flexibility and keeps user storm-date edits', () => {
  const shifted = buildChase({ ...chaseFly, flexDays: 1 });
  assert.equal(shifted.chase.dates.shifted, true);
  assert.equal(shifted.chase.flightWindows[0].outboundDate, '2027-01-15');
  assert.equal(shifted.chase.flightWindows[0].returnDate, '2027-01-18');
  const edited = buildChase({ ...chaseFly, stormDate: '2027-01-15', flexDays: 1 });
  assert.equal(edited.chase.dates.shifted, false);
  assert.equal(edited.chase.dates.stormDateSource, 'request');
  assert.equal(buildChase().chase.dates.shifted, false);
});

test('Chase suppresses unpaid search URLs and omits actions in replay or for unknown airports', () => {
  const live = buildChase();
  assert.equal(live.chase.flightWindows[0].status, 'searchOnly');
  assert.equal(live.chase.flightWindows[0].actions.length, 2);
  assert.ok(live.chase.flightWindows[0].actions.every((action) =>
    !action.compensated && action.status === 'unavailable' && !action.url));
  assert.ok(!live.travel.links.some(({ kind }) => kind === 'flight'));
  for (const plan of [buildChase(chaseFly, { fixture: true }),
    buildChase({ ...chaseFly, origin: { type: 'fly', airport: 'ZZZ' } }),
    buildChase({ ...chaseFly, origin: { type: 'fly' } })]) {
    assert.equal(plan.chase.flightWindows[0].actions.length, 0);
    assert.ok(!plan.travel.links.some(({ kind }) => kind === 'flight'));
  }
  assert.equal(buildChase({ ...chaseFly, origin: { type: 'fly', airport: 'ZZZ' } }).chase.flightWindows[0].status, 'check');
});

const chaseFact = (id, value) => ({
  id, value, verified: true, verifiedAt: chaseAt, sourceUrl: 'https://example.test/evidence',
  startDate: '2027-01-01', endDate: '2027-01-31',
});

test('Chase accounts for blackout dates and shared pass usage per slot and ski day', () => {
  const product = { family: 'ikon', variant: 'base', season: '2026-27', slot: 0, usedDays: 4 };
  const rule = { ...chaseFact('base-pass', {
    family: 'ikon', variant: 'base', included: true, reservationRequired: false,
    blackoutDates: ['2027-01-15'], sharedLimit: 5, resortLimit: null,
  }), season: '2026-27' };
  const request = { ...chaseFly, endDate: '2027-01-18', chase: { ...chaseFly.chase, passProducts: [product] } };
  const result = buildChase(request, { evidence: { passRules: [rule] } }).chase.passMatches;
  assert.deepEqual(result.map(({ status }) => status), ['uncovered', 'covered', 'uncovered']);
  assert.equal(result[0].restriction, 'blackout');
  assert.deepEqual(result[2].sharedDays, { remaining: 0 });
  const noUsage = { ...request, chase: { ...request.chase, passProducts: [{ ...product, usedDays: undefined }] } };
  assert.equal(buildChase(noUsage, { evidence: { passRules: [rule] } }).chase.passMatches[1].status, 'check');
});

test('Chase leaves daily wind gaps on check and blocks a verified closure', () => {
  const point = { lat: 40, lon: -111, elevM: 2000 };
  const sector = chaseFact('sector', { name: 'Fixture sector', aspect: 270,
    exposure: { point, directions: [270], gustKph: 45 } });
  const dailyWind = [
    { date: '2027-01-15', windKph: 30, gustKph: 50, windDir: 270, point },
    { date: '2027-01-16', windKph: 30, gustKph: null, windDir: 270, point },
  ];
  const open = buildChase(chaseFly, { dailyWind, evidence: { sectors: [sector] } });
  assert.deepEqual(open.chase.terrainCalls.map(({ status }) => status), ['wind-exposure', 'check']);
  assert.equal(open.chase.terrainCalls[1].dailyWind, undefined);
  const road = chaseFact('road-closure', { scope: 'road', closed: true });
  const closed = buildChase(chaseFly, { dailyWind, evidence: { sectors: [sector], closures: [road] } });
  assert.ok(closed.chase.terrainCalls.every(({ blocked }) => blocked));
  assert.equal(closed.chase.flightWindows[0].actions.length, 0);
  assert.deepEqual(closed.travel.legs, []);
  assert.equal(closed.dates.holdDate, undefined);
});

test('Chase requires winter route evidence for lodging fit and keeps resort-direct checks', () => {
  const noRoute = chaseFact('listing', { property: 'Example lodge', base: 'Example base', style: 'walk-to-lift' });
  const plan = buildChase(chaseFly, { evidence: { lodgingAccess: [noRoute] } });
  assert.equal(plan.chase.lodgingFit.status, 'check');
  assert.deepEqual(plan.chase.lodgingFit.fits, []);
  assert.ok(!plan.why.some((reason) => reason.includes('lodging')));
  assert.equal(plan.lodging.directLink?.compensated, false);
});

test('every crew action fails closed when any one of the three flags is off', async () => {
  const flags = { ...enabled, CHASE_ENGINE_ENABLED: 'true', CHASE_SHARE_LINKS_ENABLED: 'true' };
  for (const flag of ['TRIP_PLANNER_ENABLED', 'CHASE_ENGINE_ENABLED', 'CHASE_SHARE_LINKS_ENABLED']) {
    const env = { ...flags };
    delete env[flag];
    const call = serve(env, {
      crewStore: new Proxy({}, { get: () => assert.fail('Crew storage must be disabled') }),
    });
    for (const action of ['create', 'resolve', 'rsvp', 'revoke']) {
      assert.equal((await call(`/chase/crew/${action}`, {})).status, 404, `${flag}: ${action}`);
    }
    if (flag === 'CHASE_SHARE_LINKS_ENABLED') {
      assert.equal((await call('/plan', drive)).status, 200);
      assert.deepEqual((await call('/chase/context', {})).body, { status: 'fallback' });
    }
  }
});
