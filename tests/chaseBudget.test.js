import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createMongoUsageStore } from '../models/chaseUsage.model.js';
import { createChaseBudget, createMemoryUsageStore, hashBudgetIp, readBudgetEnv, usageScope } from
  '../services/trips/chase/budget.js';
import { createChaseEnrichment, createMemoryBriefJobStore, ResponsesFailure } from
  '../services/trips/chase/enrichment.js';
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
  const budgetFor = (projectId = 'pilot', orgId = 'powalert', ledger = store) =>
    createChaseBudget({ store: ledger, orgId, projectId, env, policy: () => settings, clock: () => new Date(now) });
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

test('Chase has exactly one network call inside the explicit Responses adapter', async () => {
  const directory = new URL('../services/trips/chase/', import.meta.url);
  const bannedModule = /^(?:node:)?(?:https?|http2|net|tls|dgram|openai|node-fetch|undici|axios|got|ws)(?:\/|$)/i;
  const bannedIdentifier = /^(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)$/;
  let adapterCalls = 0;
  function inspect(node, file, inAdapter = false) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'StringLiteral') assert.doesNotMatch(node.value, bannedModule, file);
    if (file === 'enrichment.js' && node.type === 'FunctionDeclaration' &&
        node.id?.name === 'createResponsesTransport') inAdapter = true;
    if (inAdapter && node.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
        !node.callee.computed && node.callee.object.name === 'globalThis' && node.callee.property.name === 'fetch') {
      assert.equal(node.arguments[0].value, 'https://api.openai.com/v1/responses');
      assert.equal(node.arguments.length, 2);
      adapterCalls += 1;
      inspect(node.arguments[1], file, inAdapter);
      return;
    }
    if (node.type === 'Identifier') assert.doesNotMatch(node.name, bannedIdentifier, file);
    if (node.type === 'MemberExpression' && node.computed && node.property.type === 'StringLiteral') {
      assert.doesNotMatch(node.property.value, bannedIdentifier, file);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach((child) => inspect(child, file, inAdapter));
      else if (value?.type) inspect(value, file, inAdapter);
    }
  }
  for (const file of await readdir(directory, { recursive: true })) {
    if (!/\.[cm]?js$/.test(file)) continue;
    inspect(parse(await readFile(new URL(file, directory), 'utf8'), { sourceType: 'module' }), file);
  }
  const sweep = new URL('../scripts/run-chase-pregen.js', import.meta.url);
  inspect(parse(await readFile(sweep, 'utf8'), { sourceType: 'module' }), 'run-chase-pregen.js');
  assert.equal(adapterCalls, 1);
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

const enrichmentTime = Date.parse('2026-12-11');
const enrichmentPlan = {
  resort: { slug: 'snowbird' },
  origin: { airport: 'JFK' },
  userId: 'private-user', email: 'private@example.com', phone: '+15555550123',
  chase: {
    ruleVersion: 'fake-v1', forecastCheckedAt: new Date(enrichmentTime).toISOString(),
    stormRevision: 'revision', freshness: 'fresh', alertRef: 'private-alert', crewToken: 'private-crew',
    targetDates: { start: '2026-12-11', end: '2026-12-12' },
    dates: { start: '2026-12-11', end: '2026-12-12' },
    passMatches: [{ family: 'ikon' }],
    actions: [{ actionId: 'private-action', subId: 'private-sub', url: 'https://private.example' }],
  },
};
const choices = [
  { factId: 'start', phraseId: 'begins', text: 'The storm window begins on 2026-12-11.' },
  { factId: 'end', phraseId: 'through', text: 'The storm window runs through 2026-12-12.' },
];
const providerResult = (value = { choices }, content = { type: 'output_text', text: JSON.stringify(value) }) => ({
  providerRequestId: 'synthetic-response',
  body: {
    status: 'completed',
    output: [{ type: 'message', content: [content] }],
    usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 100 }, output_tokens: 40 },
  },
});

function phrasingHarness(create = () => providerResult()) {
  const h = harness();
  h.settings.pricing.rates[0].maxInputTokens = 2_000;
  h.settings.funding.stormShare = 10;
  const budget = h.budgetFor();
  const store = createMemoryBriefJobStore();
  const requests = [];
  const delays = [];
  let now = enrichmentTime;
  const deps = {
    env: h.env, budget, store, model: 'fake', clock: () => now,
    sleep: async (ms) => { delays.push(ms); now += ms; },
    transport: { create(request) { requests.push(request); return create(request, requests.length); } },
  };
  const enrich = createChaseEnrichment(deps);
  const storm = { stormRevision: 'revision', expiresAt: new Date(now + 86_400_000) };
  const args = {
    stormKey: 'snowbird:2026-12-11',
    readActiveStorm: async () => storm,
    admission: h.request('enrichment'),
  };
  return {
    ...h, budget, deps, args, requests, delays, storm,
    run: (options) => enrich(enrichmentPlan, { ...args, ...options }),
    jobs: () => h.store.listJobs(usageScope('powalert', 'pilot')),
    advance: (ms) => { now += ms; },
  };
}

test('phrasing reserves before fake transport, settles usage, caches and redacts the request', async () => {
  const h = phrasingHarness(async () => {
    assert.equal((await h.jobs())[0].status, 'unknown');
    return providerResult();
  });
  assert.deepEqual(await h.run(), { choices });
  assert.deepEqual(await h.run(), { choices });
  assert.equal(h.requests.length, 1);
  const request = h.requests[0];
  assert.equal(request.store, false);
  assert.equal(request.max_output_tokens, 600);
  assert.equal(request.text.format.strict, true);
  assert.deepEqual(JSON.parse(request.input).facts, [
    { id: 'start', date: '2026-12-11' }, { id: 'end', date: '2026-12-12' },
  ]);
  assert.doesNotMatch(JSON.stringify(request), /private|JFK|snowbird|ikon|actor|https?:/i);
  const [job] = await h.jobs();
  assert.equal(job.status, 'settled');
  assert.equal(job.actualMicros, 310);
  assert.equal(job.providerRequestId, 'synthetic-response');
  h.settings.killSwitch = true;
  assert.deepEqual(await h.run(), { reason: 'circuit_open' });
});

test('phrasing falls back on caps and on a switch engaged before dispatch', async () => {
  const capped = phrasingHarness();
  const reservation = capped.request('preexisting', { stormKey: capped.args.stormKey });
  assert.equal((await capped.budget.reserve(reservation)).admitted, true);
  assert.deepEqual(await capped.run(), { reason: 'storm_cap' });
  assert.equal(capped.requests.length, 0);

  const killed = phrasingHarness();
  const reserve = killed.budget.reserve;
  killed.budget.reserve = async (request) => {
    const outcome = await reserve(request);
    killed.settings.killSwitch = true;
    return outcome;
  };
  assert.deepEqual(await killed.run(), { reason: 'circuit_open' });
  assert.equal((await killed.jobs())[0].status, 'released');
  assert.equal(killed.requests.length, 0);
});

test('phrasing retries confirmed rate rejections with fake backoff and releases exhaustion', async () => {
  const rejected = () => new ResponsesFailure('provider_error', { confirmedRejected: true, retryable: true });
  const recovered = phrasingHarness((_request, count) => {
    if (count < 3) throw rejected();
    return providerResult();
  });
  assert.deepEqual(await recovered.run(), { choices });
  assert.deepEqual(recovered.delays, [100, 200]);
  assert.equal((await recovered.jobs())[0].status, 'settled');

  const exhausted = phrasingHarness(() => { throw rejected(); });
  assert.deepEqual(await exhausted.run(), { reason: 'provider_error' });
  assert.equal(exhausted.requests.length, 3);
  assert.equal((await exhausted.jobs())[0].status, 'released');
});

test('an ambiguous timeout never retries and retains the reservation for reconciliation', async () => {
  const h = phrasingHarness(() => { throw new ResponsesFailure('timeout'); });
  assert.deepEqual(await h.run(), { reason: 'timeout' });
  assert.deepEqual(await h.run(), { reason: 'timeout' });
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.delays, []);
  assert.equal((await h.jobs())[0].status, 'unknown');
});

test('refusal, malformed schemas, invented references and unapproved text settle but fall back', async () => {
  const change = (entry) => ({ choices: [{ ...choices[0], ...entry }, choices[1]] });
  const cases = [
    ['refusal', providerResult(null, { type: 'refusal', refusal: 'synthetic' })],
    ['schema_mismatch', providerResult(null, { type: 'output_text', text: '{' })],
    ['schema_mismatch', providerResult({ choices, extra: true })],
    ['schema_mismatch', providerResult(change({ extra: true }))],
    ['schema_mismatch', providerResult({ choices: [choices[0]] })],
    ['invalid_reference', providerResult(change({ factId: 'unknown' }))],
    ['invalid_reference', providerResult(change({ phraseId: 'through' }))],
    ['invalid_reference', providerResult({ choices: [choices[1], choices[0]] })],
    ...['2027-01-01', '99 inches', '$600', 'https://example.org', 'Ikon', 'Snowbird', 'Unlock', '—', 'x'.repeat(81)]
      .map((text) => ['invalid_copy', providerResult(change({ text }))]),
  ];
  for (const [reason, response] of cases) {
    const h = phrasingHarness(() => response);
    assert.deepEqual(await h.run(), { reason });
    assert.equal((await h.jobs())[0].status, 'settled');
  }
});

test('identical concurrent work shares a request and reservation across workers', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const h = phrasingHarness(() => {
    started.resolve();
    return finish.promise;
  });
  const first = h.run();
  await started.promise;
  const shared = h.run();
  assert.deepEqual(await h.run({ wait: false }), { reason: 'pending' });
  const other = createChaseEnrichment(h.deps);
  assert.deepEqual(await other(enrichmentPlan, h.args), { reason: 'pending' });
  finish.resolve(providerResult());
  assert.deepEqual(await Promise.all([first, shared]), [{ choices }, { choices }]);
  assert.deepEqual(await other(enrichmentPlan, h.args), { choices });
  assert.equal(h.requests.length, 1);
  assert.equal((await h.jobs()).length, 1);
});

test('late and cached results are discarded when the storm revision changes', async () => {
  const late = phrasingHarness(() => {
    late.storm.stormRevision = 'revised';
    return providerResult();
  });
  assert.deepEqual(await late.run(), { reason: 'stale_revision' });
  assert.equal((await late.jobs())[0].status, 'settled');
  assert.deepEqual(await late.run(), { reason: 'stale_revision' });
  assert.equal(late.requests.length, 1);

  const cached = phrasingHarness();
  assert.deepEqual(await cached.run(), { choices });
  cached.storm.stormRevision = 'revised';
  assert.deepEqual(await cached.run(), { reason: 'stale_revision' });
  assert.equal(cached.requests.length, 1);
});

test('an expired job lease fences late publication and cannot submit a reserved key twice', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const h = phrasingHarness(() => {
    started.resolve();
    return finish.promise;
  });
  const first = h.run();
  await started.promise;
  h.advance(30_001);
  const other = createChaseEnrichment(h.deps);
  assert.deepEqual(await other(enrichmentPlan, h.args), { reason: 'unknown_submit' });
  finish.resolve(providerResult());
  assert.deepEqual(await first, { reason: 'lease_expired' });
  assert.equal(h.requests.length, 1);
});

test('off, batch and zero pool bypass jobs and the fake transport', async () => {
  const h = phrasingHarness();
  for (const mode of [undefined, 'off', 'batch']) {
    h.env.CHASE_LLM_MODE = mode;
    assert.deepEqual(await h.run(), { reason: 'disabled' });
  }
  h.env.CHASE_LLM_MODE = 'live';
  h.env.CHASE_POOL_USD = '0';
  assert.deepEqual(await h.run(), { reason: 'disabled' });
  assert.equal(h.requests.length, 0);
  assert.deepEqual(await h.jobs(), []);
});

test('retry rechecks the budget kill switch before a second provider attempt', async () => {
  const h = phrasingHarness(() => {
    h.settings.killSwitch = true;
    throw new ResponsesFailure('provider_error', { confirmedRejected: true, retryable: true });
  });
  assert.deepEqual(await h.run(), { reason: 'circuit_open' });
  assert.equal(h.requests.length, 1);
  assert.equal((await h.jobs())[0].status, 'released');
});

test('enrichment expires at the evidence deadline even before store cleanup', async () => {
  const h = phrasingHarness();
  h.storm.expiresAt = new Date(enrichmentTime + 60_000);
  assert.deepEqual(await h.run(), { choices });
  h.advance(60_000);
  assert.deepEqual(await h.run(), { reason: 'stale_revision' });
  assert.equal(h.requests.length, 1);
});

test('Mongo ledger coalesces supported topology probes and rechecks capability at cache expiry', async () => {
  const h = harness();
  let probes = 0;
  let writes = 0;
  let time = 0;
  let topology = true;
  const model = { db: { transaction() { writes += 1; return { admitted: true }; } } };
  const store = createMongoUsageStore(model, {
    probe: async () => { probes += 1; return topology; },
    now: () => time, probeTtlMs: 10,
  });
  const budget = h.budgetFor('pilot', 'powalert', store);
  const results = await Promise.all([budget.reserve(h.request('first')), budget.reserve(h.request('second'))]);
  assert.ok(results.every(({ admitted }) => admitted));
  assert.equal(probes, 1);
  assert.equal(writes, 2);
  topology = false;
  time = 10;
  assert.deepEqual(await budget.reserve(h.request('third')), { admitted: false, reason: 'txn_unsupported' });
  assert.deepEqual(await budget.reserve(h.request('fourth')), { admitted: false, reason: 'txn_unsupported' });
  assert.equal(probes, 2);
  assert.equal(writes, 2);
});

test('Mongo ledger denies standalone, unknown and failed probes before opening a transaction', async () => {
  const h = harness();
  for (const probe of [
    undefined,
    () => undefined,
    () => { throw new Error('synthetic probe error'); },
  ]) {
    const model = { db: {
      readyState: 1, db: { admin: () => ({ command: async () => ({
        isWritablePrimary: true, maxWireVersion: 21, logicalSessionTimeoutMinutes: 30,
      }) }) },
      transaction: () => assert.fail('transaction must fail closed'),
    } };
    const budget = h.budgetFor('pilot', 'powalert', createMongoUsageStore(model, { probe }));
    assert.deepEqual(await budget.reserve(h.request('blocked')), { admitted: false, reason: 'txn_unsupported' });
  }
});
