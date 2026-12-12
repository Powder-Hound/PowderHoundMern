import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import express from 'express';
import { mountTripPlanner } from '../api/trips.routes.js';
import { publishStormContext } from '../services/trips/chase/stormContext.js';
import { buildChasePlan } from '../services/trips/chase/plan.js';
import { memoryHttp } from './helpers/memoryHttp.js';

const initialTime = Date.parse('2027-01-14T22:00:00Z');
const enabled = { TRIP_PLANNER_ENABLED: 'true', CHASE_ENGINE_ENABLED: 'true' };
const affiliateLive = {
  CHASE_AFFILIATE_LIVE: 'true', LODGING_LINKS_LIVE: 'true',
  CHASE_AFFILIATE_ENVIRONMENT: 'fixture', CHASE_AFFILIATE_SIGNING_KEY: 'f'.repeat(64),
};
const member = 'a'.repeat(24);
const party = [{ role: 'adult', sport: 'ski', ability: 'intermediate' },
  { role: 'child', ageBand: '6-12', sport: 'board', ability: 'beginner' }];
const preferences = { airport: 'jfk', airportConfirmed: true, party, passes: ['ikon'] };

async function fixture(env = enabled, affiliateStore) {
  const sessions = new Map();
  const accounts = new Map();
  let time = initialTime;
  const now = () => time;
  let storm;
  const stormStore = {
    upsert: (row) => { storm = row; return true; },
    findByDigest: (digest) => storm.refDigest === digest ? storm : null,
    findLatest: () => storm,
    findByResort: () => [],
  };
  const context = await publishStormContext({
    stormStart: '2027-01-15', stormEnd: '2027-01-18', peakInches: 9, totalInches: 12,
  }, { resortSlug: 'snowbird', forecastCheckedAt: new Date(time).toISOString() }, { store: stormStore, now });
  const visitorStore = {
    createSession: (digest, expiresAt) => sessions.set(digest, { expiresAt }),
    // Mimic a TTL sweep that has not deleted an expired document yet.
    findSession: (digest) => sessions.get(digest),
    updateSession(digest, at, airport) {
      const row = sessions.get(digest);
      if (!row || row.expiresAt <= at) return false;
      row.airport = airport;
      return true;
    },
    findPreferences: (id) => accounts.get(id) ?? {},
    updatePreferences: (id, value) => accounts.set(id, value),
  };
  const app = express();
  app.set('trust proxy', 1);
  mountTripPlanner(app, env, {
    stormStore, now, visitorStore, affiliateStore,
    authenticateVisitor(req, res, next) {
      if (req.get('Authorization') !== 'Bearer synthetic') return res.status(403).end();
      req.userID = member;
      return next();
    },
  });
  const send = memoryHttp(app);
  const call = (path, method, body, headers = {}) => send(`/api/trips/${path}`, {
    method, body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers },
  });
  const planInput = {
    origin: { type: 'fly', airport: 'JFK' }, startDate: '2027-01-15', endDate: '2027-01-18',
    party, passes: ['ikon'], budget: 'mid', resortSlug: 'snowbird',
    chase: { schemaVersion: 1, alertRef: context.alertRef, expectedRevision: context.stormRevision },
  };
  return { call, context, planInput, sessions, accounts, advance: (ms) => { time += ms; } };
}

test('confirmed preferences use the existing client shape and only return allowlisted fields', async () => {
  const f = await fixture();
  const headers = { Authorization: 'Bearer synthetic' };
  const read = () => f.call('chase/preferences', 'GET', undefined, headers);
  const put = (value) => f.call('chase/preferences', 'PUT', value, headers);
  assert.deepEqual(await (await read()).json(), { tripPreferences: {} });
  const response = await put(preferences);
  const saved = { ...preferences, airport: 'JFK' };
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { tripPreferences: saved });
  f.accounts.set(member, { ...saved, privateId: member, party: party.map((row) => ({ ...row, name: 'private' })) });
  assert.deepEqual(await (await read()).json(), { tripPreferences: saved });
  for (const change of [
    { airport: 'ZZZ' }, { airport: 'JFKJFK' }, { airportConfirmed: false }, { passes: ['unknown'] },
    { party: Array(21).fill(party[0]) }, { party: [party[0], { ...party[1], ageBand: 'unknown' }] },
    { party: [{ ...party[0], name: 'private' }] }, { email: 'private@example.test' },
  ]) assert.equal((await put({ ...preferences, ...change })).status, 400);
  assert.equal((await put(' '.repeat(4097))).status, 413);
  assert.equal((await f.call('chase/preferences', 'GET', undefined, { Authorization: 'Bearer invalid' })).status, 403);
  assert.equal((await f.call('chase/preferences', 'GET')).status, 404);
});

test('signed-out sessions persist only the airport, mark provisional context and plan, and enforce TTL', async () => {
  const f = await fixture();
  const session = await f.call('chase/session', 'POST', {});
  assert.equal(session.status, 201);
  const issued = await session.json();
  assert.deepEqual(Object.keys(issued).sort(), ['expiresAt', 'provisional', 'token']);
  assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.provisional, true);
  assert.equal(Date.parse(issued.expiresAt), initialTime + 86_400_000);
  const digest = createHash('sha256').update(issued.token).digest('hex');
  const headers = { 'X-Chase-Session': issued.token };
  const read = () => f.call('chase/preferences', 'GET', undefined, headers);
  const put = (value) => f.call('chase/preferences', 'PUT', value, headers);
  const context = () => f.call('chase/context', 'POST', { alertRef: f.context.alertRef }, headers);
  const plan = () => f.call('plan', 'POST', { ...f.planInput, origin: { type: 'fly' } }, headers);
  assert.deepEqual(await (await read()).json(), { tripPreferences: { provisional: true } });
  assert.equal((await plan()).status, 400);
  assert.equal((await put({ ...preferences })).status, 400);
  assert.deepEqual(await (await put({ airport: 'jfk', party })).json(),
    { tripPreferences: { airport: 'JFK', provisional: true, party } });
  assert.deepEqual(f.sessions.get(digest), { airport: 'JFK', expiresAt: new Date(issued.expiresAt) });
  assert.equal(f.sessions.has(issued.token), false);
  assert.deepEqual(await (await read()).json(), { tripPreferences: { airport: 'JFK', provisional: true } });
  assert.deepEqual(await (await context()).json(), { status: 'ok', context: { ...f.context, provisional: true } });
  const result = await plan();
  assert.equal(result.status, 200);
  const payload = await result.text();
  assert.equal(JSON.parse(payload).plan.chase.provisional, true);
  assert.equal(JSON.parse(payload).plan.chase.flightWindows[0].origin, 'JFK');
  assert.ok(!payload.includes(issued.token) && !payload.includes(digest));
  assert.equal((await f.call('chase/preferences?session=synthetic', 'GET')).status, 404);
  f.advance(86_400_000);
  assert.equal((await read()).status, 404);
  assert.equal((await put({ airport: 'LAX' })).status, 404);
  assert.equal((await plan()).status, 404);
  assert.deepEqual(await (await context()).json(), { status: 'fallback' });
});

test('visitor and resolver endpoints fail closed with flags off and enforce independent IP limits', async () => {
  for (const flags of [{}, { TRIP_PLANNER_ENABLED: 'true' }, { CHASE_ENGINE_ENABLED: 'true' }]) {
    const f = await fixture(flags);
    for (const [path, method] of [
      ['chase/session', 'POST'], ['chase/preferences', 'GET'], ['chase/preferences', 'PUT'], ['chase/context', 'POST'],
    ]) assert.equal((await f.call(path, method, undefined)).status, 404);
    assert.equal(f.sessions.size, 0);
  }
  const f = await fixture();
  assert.equal((await f.call('chase/session', 'POST', { name: 'private' })).status, 400);
  assert.equal((await f.call('chase/session', 'POST', '{')).status, 400);
  for (let i = 0; i < 3; i += 1) assert.equal((await f.call('chase/session', 'POST')).status, 201);
  const limited = await f.call('chase/session', 'POST');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.equal((await f.call('chase/session', 'POST', {}, { 'X-Forwarded-For': '192.0.2.1' })).status, 201);
  assert.equal((await f.call('chase/context', 'POST', { resortSlug: 'x'.repeat(1000) })).status, 400);
  assert.equal((await f.call('chase/context', 'POST', ' '.repeat(4097))).status, 413);
  for (let i = 0; i < 28; i += 1) {
    assert.deepEqual(await (await f.call('chase/context', 'POST', { resortSlug: 'snowbird' })).json(),
      { status: 'fallback' });
  }
  assert.equal((await f.call('chase/context', 'POST', {})).status, 429);
  f.advance(60_000);
  assert.equal((await f.call('chase/session', 'POST')).status, 201);
});

test('eligible lodging actions redeem through the existing redirect and keep approval data private', async () => {
  const approval = {
    offerId: 'f'.repeat(32), scope: 'chase', kind: 'lodging', environment: 'fixture',
    status: 'approved', source: 'approved', redirectAllowed: true, partner: 'fixture-partner',
    network: 'fixture-network', placement: 'fixture-review', market: 'fixture-market', revision: 1, retentionDays: 30,
    evidence: 'Synthetic evidence', approvedAt: new Date(initialTime - 1000), expiresAt: new Date(initialTime + 60_000),
    url: 'https://partner.example.test/offer', allowedHosts: ['partner.example.test'],
    subIdMode: 'query', subIdField: 'fixture_tag',
  };
  const lookups = [];
  const clicks = [];
  let row = approval;
  const store = {
    findLodgingApproval: (slug) => { lookups.push(slug); return row; },
    findApproval: (id, lodging) => lodging && id === approval.offerId ? row : null,
    recordClick: (click) => clicks.push(click),
  };
  const f = await fixture({ ...enabled, ...affiliateLive }, store);
  const baseline = JSON.stringify({ plan: buildChasePlan(f.planInput, f.context, {
    generatedAt: new Date(initialTime).toISOString(),
  }) });
  const request = () => f.call('plan', 'POST', f.planInput);
  const response = await request();
  assert.equal(response.status, 200);
  const text = await response.text();
  const result = JSON.parse(text);
  const handoff = result.plan.chase.actions.pop();
  assert.deepEqual(Object.keys(handoff).sort(), ['kind', 'method', 'path']);
  assert.equal(handoff.kind, 'lodging');
  assert.equal(handoff.method, 'GET');
  assert.match(handoff.path, /^\/api\/trips\/chase\/out\/l\.[a-f0-9]{32}\.\d{13}\.[a-f0-9]{64}\.[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(result), baseline);
  assert.ok(!/fixture-partner|fixture-network|fixture_tag|partner\.example\.test|Synthetic evidence/.test(text));
  assert.deepEqual(lookups, ['snowbird']);
  assert.deepEqual(clicks, []);
  const navigate = () => f.call(handoff.path.slice('/api/trips/'.length), 'GET', undefined, {
    'Sec-Fetch-User': '?1', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Site': 'same-origin',
  });
  assert.equal((await navigate()).status, 302);
  assert.equal(clicks.length, 1);
  for (const unavailable of [null, { ...approval, revokedAt: new Date(initialTime) },
    { ...approval, expiresAt: new Date(initialTime) }, { ...approval, source: 'fixture' }]) {
    row = unavailable;
    assert.equal(await (await request()).text(), baseline);
    assert.equal((await navigate()).status, 404);
  }
  row = approval;
  f.advance(60_000);
  assert.equal((await navigate()).status, 404);
  lookups.length = 0;
  for (const gates of [{}, { ...affiliateLive, CHASE_AFFILIATE_LIVE: 'false' },
    { ...affiliateLive, LODGING_LINKS_LIVE: 'false' }]) {
    const off = await fixture({ ...enabled, ...gates }, store);
    assert.equal(await (await off.call('plan', 'POST', { ...off.planInput, chase: f.planInput.chase })).text(),
      JSON.stringify({ error: 'chase_unavailable' }));
    assert.equal(await (await off.call('plan', 'POST', off.planInput)).text(), baseline);
  }
  assert.deepEqual(lookups, []);
});

test('with all flags off the non-trip JSON parser matches the pre-crew middleware order', async () => {
  const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(source, /app\.use\("\/api\/deals\/feed", express\.json\(\{ limit: "256kb" \}\)\);[\s\S]*mountTripPlanner\(app, process\.env\);\s*app\.use\(express\.json\(\)\);/);
  function harness(mountBeforeParser) {
    const app = express();
    app.use('/api/deals/feed', express.json({ limit: '256kb' }));
    if (mountBeforeParser) mountTripPlanner(app, {});
    app.use(express.json());
    if (!mountBeforeParser) mountTripPlanner(app, {});
    app.post(['/api/non-trip', '/api/deals/feed'], (req, res) => res.json({ parsed: Boolean(req.body) }));
    // eslint-disable-next-line no-unused-vars -- Preserve Express error middleware arity.
    app.use((error, _req, res, _next) =>
      res.status(error.status).json({ success: false, message: error.message }));
    return memoryHttp(app);
  }
  const before = harness(false);
  const after = harness(true);
  for (const [path, body, status] of [
    ['/api/non-trip', '{"invalid":}', 400],
    ['/api/non-trip', JSON.stringify({ data: 'x'.repeat(110 * 1024) }), 413],
    ['/api/deals/feed', JSON.stringify({ data: 'x'.repeat(110 * 1024) }), 200],
  ]) {
    const options = { method: 'POST', body, headers: { 'Content-Type': 'application/json' } };
    const [old, current] = await Promise.all([before(path, options), after(path, options)]);
    assert.equal(old.status, status);
    assert.equal(current.status, status);
    assert.equal(await current.text(), await old.text());
  }
});
