import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createChaseBudget, createMemoryUsageStore, hashBudgetIp, readBudgetEnv, usageScope } from
  '../services/trips/chase/budget.js';
import { createFakeUsageAdapter, reconcileChaseUsage } from '../scripts/reconcile-chase-usage.js';

function harness() {
  const store = createMemoryUsageStore();
  const env = { TRIP_PLANNER_ENABLED: 'true', CHASE_ENGINE_ENABLED: 'true',
    CHASE_LLM_MODE: 'live', CHASE_POOL_USD: '1' };
  const settings = {
    funding: { availableMicros: 1_000_000, startsAt: '2026-12-01', endsAt: '2027-06-01' },
    pricing: { version: 'fake-v1', verifiedAt: '2026-12-01', expiresAt: '2027-06-01',
      rates: [{ model: 'fake', tier: 'standard', input: 1_000_000, cached: 100_000,
        output: 5_000_000, maxInputTokens: 1_000 }] },
    reconciledAt: '2026-12-01',
    reconciliationExpiresAt: '2027-06-01',
  };
  let now = '2026-12-11';
  const budgetFor = (projectId = 'pilot', orgId = 'powalert') =>
    createChaseBudget({ store, orgId, projectId, env, policy: () => settings, clock: () => new Date(now) });
  const request = (jobId, extra = {}) => ({
    jobId, stormKey: 'storm', actorKey: 'actor-' + jobId, ipHash: hashBudgetIp('fake', now, jobId),
    model: 'fake', tier: 'standard', inputTokens: 700, kind: 'live', ...extra,
  });
  return { store, env, settings, budgetFor, request, clockTo: (date) => { now = date; } };
}

test('defaults deny and malformed environment values fail closed', async () => {
  const h = harness();
  assert.deepEqual(readBudgetEnv({}), { enabled: false, mode: 'off', poolMicros: 0 });
  const budget = h.budgetFor();
  for (const value of [undefined, '', '-1', 'NaN', 'Infinity', '1e3', '0x10', '1 USD', ' 1', '1\n',
    '1.0000001', '9007199254.740992']) {
    h.env.CHASE_POOL_USD = value;
    assert.equal(readBudgetEnv(h.env).poolMicros, 0);
    assert.equal((await budget.reserve(h.request('attempt'))).reason, 'disabled');
  }
  h.env.CHASE_POOL_USD = '5.320001';
  for (const mode of [undefined, 'LIVE', 'mock', ' live']) {
    h.env.CHASE_LLM_MODE = mode;
    assert.equal(readBudgetEnv(h.env).mode, 'off');
    assert.equal((await budget.reserve(h.request('attempt'))).reason, 'disabled');
  }
  assert.equal(readBudgetEnv(h.env).poolMicros, 5_320_001);
});

test('atomic admission shares day caps across workers and rolls back denied transactions', async () => {
  const h = harness();
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    h.budgetFor().reserve(h.request('job-' + i, { stormKey: 'storm-' + i }))));
  assert.equal(results.filter(({ admitted }) => admitted).length, 3);
  assert.equal(results.filter(({ reason }) => reason === 'day_cap').length, 17);
  const competing = await Promise.all([h.budgetFor('other').reserve(h.request('same')),
    h.budgetFor('other').reserve(h.request('same'))]);
  assert.equal(competing.filter(({ admitted }) => admitted).length, 1);
  assert.equal(competing.find(({ reason }) => reason)?.reason, 'duplicate_job');
  assert.equal((await h.budgetFor('pilot', 'different-org').reserve(h.request('another'))).admitted, true);
});

test('pricing reserves cold token ceilings, settles cached tokens and releases failures', async () => {
  const h = harness();
  const budget = h.budgetFor();
  const { job } = await budget.reserve(h.request('job'));
  assert.equal(job.estimatedMicros, 4000);
  assert.equal(job.maxOutputTokens, 600);
  assert.equal((await budget.reserve(h.request('blocked'))).reason, 'storm_cap');
  await budget.beginSubmit('job');
  const resolution = { usage: { inputTokens: 700, cachedTokens: 600, outputTokens: 10 }, providerRequestId: 'fake-id' };
  assert.equal((await budget.finalize('job', resolution)).job.actualMicros, 210);
  assert.equal((await budget.finalize('job', resolution)).applied, false);
  assert.equal((await budget.reserve(h.request('still-blocked'))).reason, 'storm_cap');
  const next = h.request('preflight', { stormKey: 'other' });
  assert.equal((await budget.reserve(next)).admitted, true);
  assert.equal((await budget.finalize('preflight', {})).job.status, 'released');
  assert.equal((await budget.reserve({ ...next, jobId: 'replacement' })).admitted, true);
  assert.equal((await budget.reserve(h.request('large', { inputTokens: 1001 }))).reason, 'oversize_prompt');
});

test('ambiguous submissions stay held across retries and process restarts until confirmed', async () => {
  const h = harness();
  const budget = h.budgetFor();
  await budget.reserve(h.request('job'));
  const raced = await Promise.all([budget.beginSubmit('job'), h.budgetFor().beginSubmit('job')]);
  assert.equal(raced.filter(({ admitted }) => admitted).length, 1);
  const restarted = h.budgetFor();
  assert.equal((await restarted.reserve(h.request('job'))).reason, 'unknown_submit');
  assert.equal((await restarted.finalize('job', {})).reason, 'unresolved_submit');
  assert.equal((await restarted.reserve(h.request('other'))).reason, 'storm_cap');
  assert.equal((await restarted.finalize('job', { confirmedRejected: true })).job.status, 'released');
  assert.equal((await restarted.reserve(h.request('replacement'))).admitted, true);
});

test('pricing expires before reservation and before queued dispatch', async () => {
  const h = harness();
  const budget = h.budgetFor();
  h.settings.pricing.expiresAt = '2026-12-11T00:00:01Z';
  await budget.reserve(h.request('job'));
  h.clockTo('2026-12-11T00:00:01Z');
  assert.equal((await budget.beginSubmit('job')).reason, 'pricing_unavailable');
  assert.equal((await budget.reserve(h.request('next'))).reason, 'pricing_unavailable');
  assert.equal((await budget.finalize('job', {})).applied, true);
});

test('lowering limits blocks new work and existing reservations settle under their original terms', async () => {
  const h = harness();
  const budget = h.budgetFor();
  await budget.reserve(h.request('job'));
  h.env.CHASE_POOL_USD = '0.01';
  assert.equal((await budget.reserve(h.request('new'))).reason, 'cache_or_template');
  assert.equal((await budget.beginSubmit('job')).admitted, true);
  const result = await budget.finalize('job', { usage: { inputTokens: 0, outputTokens: 1, cachedTokens: 0 } });
  assert.equal(result.job.actualMicros, 5);
  h.env.CHASE_POOL_USD = '1';
  assert.equal((await budget.reserve(h.request('other', { stormKey: 'different' }))).admitted, true);
});

test('monthly and pool alert crossings count reservations and change admission behavior', async () => {
  const h = harness();
  Object.assign(h.settings.funding, { monthShares: { '2026-12': 100 },
    dayShare: 100, poolDayShare: 100, stormShare: 100, poolStormShare: 100 });
  h.env.CHASE_POOL_USD = '0.02';
  const budget = h.budgetFor();
  const reserve = (id, extra) => budget.reserve(h.request(id, extra));
  for (let i = 0; i < 2; i++) await reserve(String(i));
  for (const [id, threshold] of [['third', 50], ['fourth', 75]]) {
    assert.deepEqual((await reserve(id)).alerts.map((alert) => alert.threshold), [threshold, threshold]);
  }
  assert.equal((await reserve('speculative', { speculative: true })).reason, 'speculative_paused');
  assert.deepEqual((await reserve('fifth')).alerts.map((alert) => alert.threshold), [90, 90]);
  assert.equal((await reserve('sixth')).reason, 'cache_or_template');
});

test('batch is approval and allocation gated, and disabling Chase stops queued work', async () => {
  const h = harness();
  const budget = h.budgetFor();
  h.env.CHASE_LLM_MODE = 'batch';
  const batch = { kind: 'pregen', approved: true };
  assert.equal((await budget.reserve(h.request('live'))).reason, 'disabled');
  assert.equal((await budget.reserve(h.request('batch', { kind: 'pregen' }))).reason, 'disabled');
  assert.equal((await budget.reserve(h.request('batch', batch))).reason, 'pregen_cap');
  h.settings.funding.pregenShare = 10;
  assert.equal((await budget.reserve(h.request('batch', batch))).admitted, true);
  h.settings.killSwitch = true;
  assert.equal((await budget.beginSubmit('batch')).reason, 'circuit_open');
  h.settings.killSwitch = false;
  h.env.CHASE_ENGINE_ENABLED = 'false';
  assert.equal((await budget.beginSubmit('batch')).reason, 'disabled');
  h.env.CHASE_ENGINE_ENABLED = 'true';
  h.env.CHASE_LLM_MODE = 'off';
  assert.equal((await budget.beginSubmit('batch')).reason, 'disabled');
  h.env.CHASE_LLM_MODE = 'batch';
  h.settings.reconciliationExpiresAt = '2026-12-11';
  assert.equal((await budget.beginSubmit('batch')).reason, 'circuit_open');
});

test('UTC day miss limits and stable storm limits survive revisions', async () => {
  const h = harness();
  const budget = h.budgetFor();
  Object.assign(h.settings.funding, { dayShare: 100, poolDayShare: 100 });
  for (let i = 0; i < 10; i++) {
    const request = h.request(String(i), { stormKey: String(i), ipHash: 'a'.repeat(64),
      actorKey: String(Math.floor(i / 3)) });
    assert.equal((await budget.reserve(request)).admitted, true);
    await budget.finalize(request.jobId, {});
  }
  assert.equal((await budget.reserve(h.request('actor', { actorKey: '0' }))).reason, 'actor_cap');
  assert.equal((await budget.reserve(h.request('ip', { ipHash: 'a'.repeat(64) }))).reason, 'ip_cap');
  await budget.reserve(h.request('original'));
  h.clockTo('2026-12-12');
  assert.equal((await budget.reserve(h.request('revision', { stormRevision: 'new' }))).reason, 'storm_cap');
  assert.equal((await budget.reserve(h.request('reset', { stormKey: 'new', actorKey: '0',
    ipHash: 'a'.repeat(64) }))).admitted, true);
});

test('an actual charge over the reserve is recorded and freezes subsequent dispatch', async () => {
  const h = harness();
  const budget = h.budgetFor();
  await budget.reserve(h.request('job'));
  await budget.beginSubmit('job');
  const { job } = await budget.finalize('job', { usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 601 } });
  assert.equal(job.actualMicros, 4005);
  assert.equal((await budget.reserve(h.request('other'))).reason, 'circuit_open');
});

test('reconciliation reports scoped drift without releasing unknown jobs', async () => {
  const h = harness();
  const budget = h.budgetFor();
  await budget.reserve(h.request('unknown'));
  await budget.beginSubmit('unknown');
  await budget.reserve(h.request('settled', { stormKey: 'second' }));
  await budget.beginSubmit('settled');
  await budget.finalize('settled', { usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 0 } });
  const scope = usageScope('powalert', 'pilot');
  const adapter = createFakeUsageAdapter([
    { scope, jobId: 'unknown', actualMicros: 20 },
    { scope, jobId: 'settled', actualMicros: 2 },
    { scope, jobId: 'unmatched', actualMicros: 4 },
    { scope: usageScope('other', 'pilot'), jobId: 'excluded', actualMicros: 5 },
  ]);
  const report = await reconcileChaseUsage({ store: h.store, adapter, orgId: 'powalert', projectId: 'pilot' });
  assert.equal(report.dryRun, true);
  assert.deepEqual(report.drift.map(({ reason }) => reason),
    ['unsettled_provider_charge', 'usage_mismatch', 'unmatched_provider_usage']);
  assert.equal((await h.store.listJobs(scope)).find(({ jobId }) => jobId === 'unknown').status, 'unknown');
});

test('Chase service files have no provider or network clients', async () => {
  const directory = new URL('../services/trips/chase/', import.meta.url);
  const bannedModule = /^(?:node:)?(?:https?|http2|net|tls|dgram|openai|node-fetch|undici|axios|got|ws)(?:\/|$)/i;
  const bannedIdentifier = /^(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)$/;
  function inspect(node, file) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'StringLiteral') assert.doesNotMatch(node.value, bannedModule, file);
    if (node.type === 'Identifier') assert.doesNotMatch(node.name, bannedIdentifier, file);
    if (node.type === 'MemberExpression' && node.computed && node.property.type === 'StringLiteral') {
      assert.doesNotMatch(node.property.value, bannedIdentifier, file);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach((child) => inspect(child, file));
      else if (value?.type) inspect(value, file);
    }
  }
  for (const file of await readdir(directory, { recursive: true })) {
    if (!/\.[cm]?js$/.test(file)) continue;
    inspect(parse(await readFile(new URL(file, directory), 'utf8'), { sourceType: 'module' }), file);
  }
});

test('an open circuit permits only one approved probe after cooldown', async () => {
  const h = harness();
  const budget = h.budgetFor();
  h.settings.circuitOpen = true;
  h.settings.probe = { id: 'cooldown-1', approved: true,
    after: '2026-12-12', expiresAt: '2026-12-13' };
  const request = (id) => h.request(id, { stormKey: id, probeId: 'cooldown-1' });
  assert.equal((await budget.reserve(request('early'))).reason, 'circuit_open');
  h.clockTo('2026-12-12');
  assert.equal((await budget.reserve(h.request('ordinary'))).reason, 'circuit_open');
  const results = await Promise.all([budget.reserve(request('a')), budget.reserve(request('b'))]);
  assert.equal(results.filter(({ admitted }) => admitted).length, 1);
  assert.equal(results.find(({ reason }) => reason)?.reason, 'probe_used');
  assert.equal((await budget.beginSubmit(results.find(({ admitted }) => admitted).job.jobId)).admitted, true);
});
