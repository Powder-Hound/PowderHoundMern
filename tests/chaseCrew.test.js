import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { mountTripPlanner } from '../api/trips.routes.js';
import { ChaseCrew } from '../models/chaseCrew.model.js';
import { publishStormContext } from '../services/trips/chase/stormContext.js';
import { CREW_LIFETIME_MS } from '../services/trips/chase/crew.js';
import { memoryHttp } from './helpers/memoryHttp.js';

const START = Date.parse('2027-01-14T22:00:00Z');
const voterKey = 'A'.repeat(43);
const sha = (value) => createHash('sha256').update(value).digest('hex');

async function setup() {
  let time = START;
  let storm;
  const rows = new Map();
  const now = () => time;
  const stormStore = {
    upsert: (row) => { storm = row; return true; },
    findByDigest: (digest) => storm.refDigest === digest ? storm : null,
    findLatest: () => storm,
  };
  const { alertRef, stormRevision } = await publishStormContext({
    stormStart: '2027-01-15', stormEnd: '2027-01-17', peakDate: '2027-01-17', peakInches: 9, totalInches: 12,
  }, { resortSlug: 'snowbird', forecastCheckedAt: new Date(time).toISOString() }, { store: stormStore, now });
  const plan = {
    resortSlug: 'snowbird', origin: { type: 'fly', airport: 'JFK' },
    startDate: '2027-01-15', endDate: '2027-01-18', passes: ['ikon'], budget: 'mid',
    party: [{ role: 'child', sport: 'ski', ability: 'intermediate', ageBand: '6-12' },
      { role: 'adult', sport: 'ski', ability: 'intermediate' }],
    chase: { schemaVersion: 1, alertRef, expectedRevision: stormRevision },
  };
  const crewStore = {
    create: (row) => rows.set(row.shareId, { ...row, votes: new Map() }),
    // Deliberately return expired rows, as with an outstanding TTL sweep.
    findByDigest: (digest) => [...rows.values()].find((row) => row.tokenDigest === digest),
    findById: (id) => rows.get(id),
    vote: async (row, response, clock) => {
      await crewStore.beforeVote?.();
      const current = rows.get(row.shareId);
      if (!current || current.expiresAt <= new Date(clock())) return null;
      current.votes.set(response.responseDigest, response);
      current.counts = { in: 0, maybe: 0, out: 0 };
      for (const { vote } of current.votes.values()) current.counts[vote]++;
      return current;
    },
    revoke: (row, clock) => row.expiresAt > new Date(clock()) && rows.delete(row.shareId),
  };
  const app = express();
  const env = { TRIP_PLANNER_ENABLED: 'true', CHASE_ENGINE_ENABLED: 'true', CHASE_SHARE_LINKS_ENABLED: 'true' };
  mountTripPlanner(app, env, { now, stormStore, crewStore });
  const send = memoryHttp(app);
  const call = async (action, data, ownerKey) => {
    const response = await send(`/api/trips/chase/crew/${action}`, {
      method: 'POST', body: typeof data === 'string' ? data : JSON.stringify(data),
      headers: { 'Content-Type': 'application/json', ...(ownerKey && { Authorization: `Bearer ${ownerKey}` }) },
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const create = async () => {
    const response = await call('create', plan);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body;
  };
  const rsvp = (token, changes = {}) => call('rsvp', { token, voterKey, optionId: 'trip', vote: 'in', adult: true, ...changes });
  return { call, create, plan, rsvp, rows, crewStore, env, setTime: (value) => { time = value; } };
}

test('crew snapshots freeze the brief and schema and responses scrub private data', async () => {
  const { call, create, rows, setTime } = await setup();
  const { token, shareId, ownerKey, sharePath, snapshot } = await create();
  assert.equal(sharePath, `/go/crew#${token}`);
  assert.deepEqual(snapshot.resort, { slug: 'snowbird', name: 'Snowbird' });
  assert.deepEqual(snapshot.dates, { start: '2027-01-15', end: '2027-01-18', skiDays: ['2027-01-16', '2027-01-17'] });
  const row = rows.get(shareId);
  assert.equal(row.tokenDigest, sha(token));
  assert.equal(row.ownerDigest, sha(ownerKey));
  const privateFields = { airport: 'JFK', email: 'private@example.test', phone: '5551234', userId: 'member',
    name: 'Private person', ageBand: '6-12' };
  const doc = new ChaseCrew({ ...row, ...privateFields, token, votes: [],
    snapshot: { ...row.snapshot, ...privateFields, resort: { ...row.snapshot.resort, airport: 'JFK' } } });
  assert.equal(doc.validateSync(), undefined);
  assert.deepEqual(doc.toObject().snapshot, row.snapshot);
  assert.equal(doc.toObject().token, undefined);
  Object.assign(row.snapshot, privateFields);
  row.snapshot.resort.airport = 'JFK';
  setTime(START + 86_400_000);
  const resolved = await call('resolve', { token });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.headers.get('cache-control'), 'no-store');
  assert.equal(resolved.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(resolved.headers.get('x-robots-tag'), 'noindex, noarchive');
  assert.deepEqual(resolved.body.snapshot, snapshot);
  const publicJson = JSON.stringify(resolved.body);
  for (const value of [token, ownerKey, shareId, row.tokenDigest, row.ownerDigest, ...Object.values(privateFields)]) {
    assert.ok(!publicJson.includes(value), value);
  }
});

test('crew links expire at seven days even while storage still contains them', async () => {
  const { call, create, rsvp, rows, setTime } = await setup();
  const { token, shareId, ownerKey, expiresAt } = await create();
  const expiry = START + 7 * 86_400_000;
  assert.equal(Date.parse(expiresAt), expiry);
  setTime(expiry - 1);
  assert.equal((await call('resolve', { token })).status, 200);
  assert.equal((await rsvp(token)).status, 200);
  setTime(expiry);
  assert.equal((await call('resolve', { token })).status, 404);
  assert.equal((await rsvp(token)).status, 404);
  assert.equal((await call('revoke', { shareId }, ownerKey)).status, 404);
  assert.ok(rows.has(shareId));
});

test('only the matching owner session can revoke a link immediately', async () => {
  const { call, create, rsvp } = await setup();
  const { token, shareId, ownerKey } = await create();
  const other = await create();
  for (const wrongKey of [undefined, token, other.ownerKey]) {
    assert.equal((await call('revoke', { shareId }, wrongKey)).status, 404);
  }
  assert.equal((await call('resolve', { token })).status, 200);
  assert.equal((await call('revoke', { shareId }, ownerKey)).status, 200);
  assert.equal((await call('resolve', { token })).status, 404);
  assert.equal((await rsvp(token)).status, 404);
  assert.equal((await call('resolve', { token: other.token })).status, 200);
});

test('concurrent browser retries count once and a changed vote replaces the previous vote', async () => {
  const { create, rsvp, rows } = await setup();
  const { token, shareId } = await create();
  const retries = await Promise.all([rsvp(token), rsvp(token), rsvp(token)]);
  for (const retry of retries) {
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.body.options, [{ id: 'trip', counts: { in: 1, maybe: 0, out: 0 } }]);
  }
  const changed = await rsvp(token, { vote: 'maybe' });
  assert.deepEqual(changed.body.options, [{ id: 'trip', counts: { in: 0, maybe: 1, out: 0 } }]);
  const distinct = await rsvp(token, { voterKey: 'B'.repeat(43), vote: 'out' });
  assert.deepEqual(distinct.body.options, [{ id: 'trip', counts: { in: 0, maybe: 1, out: 1 } }]);
  const responses = [...rows.get(shareId).votes.values()];
  assert.equal(responses.length, 2);
  assert.notEqual(responses[0].responseDigest, voterKey);
  assert.equal(JSON.stringify(distinct.body).includes(responses[0].responseDigest), false);
});

test('an RSVP that loses a race with expiry or revoke cannot write', async () => {
  for (const expire of [true, false]) {
    const { call, create, rsvp, crewStore, rows, setTime } = await setup();
    const { token, shareId, ownerKey } = await create();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const row = rows.get(shareId);
    crewStore.beforeVote = () => { entered.resolve(); return release.promise; };
    const pending = rsvp(token);
    await entered.promise;
    if (expire) setTime(START + CREW_LIFETIME_MS);
    else assert.equal((await call('revoke', { shareId }, ownerKey)).status, 200);
    release.resolve();
    assert.equal((await pending).status, 404);
    assert.equal(row.votes.size, 0);
  }
});

test('crew payloads are bounded and allowlisted, and voting requires adult attestation', async () => {
  const { call, create, plan, rsvp, rows, env } = await setup();
  assert.equal((await call('create', { ...plan, snapshot: {} })).status, 400);
  assert.equal((await call('create', { ...plan, origin: { ...plan.origin, name: 'private' } })).status, 400);
  assert.equal((await call('create', { ...plan, chase: { ...plan.chase, expectedRevision: '0'.repeat(64) } })).status, 409);
  assert.equal((await call('resolve', { token: 'x'.repeat(5000) })).status, 413);
  const malformed = await call('resolve', '{"token":"sensitive",');
  assert.deepEqual(malformed.body, { error: 'invalid_input' });
  const { token, shareId } = await create();
  for (const extra of [{ adult: false }, { phone: '555' }, { vote: 'yes' }, { optionId: 'other' }, { voterKey: 'short' }]) {
    assert.equal((await rsvp(token, extra)).status, 400);
  }
  assert.equal((await call('resolve?token=private', {})).status, 400);
  assert.equal(rows.get(shareId).votes.size, 0);
  env.CHASE_SHARE_LINKS_ENABLED = 'false';
  assert.equal((await call('resolve', { token })).status, 404);
});
