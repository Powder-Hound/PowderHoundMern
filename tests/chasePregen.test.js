import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runChasePregen } from '../scripts/run-chase-pregen.js';
import { createFakeUsageAdapter, reconcileChaseUsage } from '../scripts/reconcile-chase-usage.js';
import { createChaseBudget, createMemoryUsageStore, usageScope } from '../services/trips/chase/budget.js';
import { createChaseEnrichment, createMemoryBriefJobStore } from '../services/trips/chase/enrichment.js';
import { enrichChasePlan } from '../services/trips/chase/plan.js';

const epoch = Date.parse('2026-12-11');
const orgId = 'test-org';
const projectId = 'test-project';
const scope = usageScope(orgId, projectId);
const choices = [
  { factId: 'start', phraseId: 'begins', text: 'The storm window begins on 2026-12-13.' },
  { factId: 'end', phraseId: 'through', text: 'The storm window runs through 2026-12-14.' },
];
const response = (custom_id, text = JSON.stringify({ choices })) => ({
  custom_id, providerRequestId: 'fake-response',
  body: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 200, output_tokens: 40, input_tokens_details: { cached_tokens: 100 } } },
});

function harness() {
  let now = epoch;
  const batches = new Map();
  const provider = new Map();
  const calls = [];
  const usage = createMemoryUsageStore();
  const store = createMemoryBriefJobStore();
  const env = { TRIP_PLANNER_ENABLED: 'true', CHASE_ENGINE_ENABLED: 'true',
    CHASE_LLM_MODE: 'batch', CHASE_POOL_USD: '100', CHASE_PREGEN_ENABLED: 'true' };
  const config = { model: 'fake', providerApproved: true, minLeadMs: 1, minStableMs: 1, minDemand: 5,
    maxJobs: 30, maxReserveMicros: 20_000 };
  const settings = {
    funding: { availableMicros: 100_000_000, startsAt: '2026-12-01', endsAt: '2027-06-01', pregenShare: 20 },
    pricing: { version: 'fake', verifiedAt: '2026-12-01', expiresAt: '2027-06-01',
      rates: [{ model: 'fake', tier: 'batch', input: 500_000, cached: 500_000,
        output: 2_500_000, maxInputTokens: 2000 }] },
    reconciledAt: '2026-12-01', reconciliationExpiresAt: '2027-06-01',
  };
  const budget = createChaseBudget({ store: usage, env, orgId, projectId, policy: () => settings,
    clock: () => new Date(now) });
  const active = new Map();
  const storms = [];
  function addStorm(id, { demand = 5, lead = 172_800_000, stability = 100 } = {}) {
    const stormKey = 'storm-' + id;
    const plan = { resort: { slug: 'test-' + id }, email: 'private@example.test', chase: {
      stormRevision: 'r1', forecastCheckedAt: new Date(epoch).toISOString(), freshness: 'fresh',
      targetDates: { start: '2026-12-13', end: '2026-12-14' }, alertRef: 'private-ref',
    } };
    active.set(stormKey, { stormRevision: 'r1', expiresAt: new Date(epoch + 172_800_000) });
    const hub = { resorts: [{ plan, verified: true }] };
    storms.push({ stormKey, stormRevision: 'r1', startsAt: epoch + lead,
      stableSince: epoch - stability, demand, hubs: [hub, hub] });
    return plan;
  }
  Object.assign(store, {
    createBatch(row) { batches.set(row.id, structuredClone(row)); },
    listBatches(requestedScope) {
      return [...batches.values()].filter((row) => row.scope === requestedScope && row.state !== 'done')
        .map((row) => structuredClone(row));
    },
    transitionBatch(id, state, patch) {
      const row = batches.get(id);
      if (row?.state !== state) return false;
      Object.assign(row, structuredClone(patch));
      return true;
    },
    async publishBatchResult(key, row) {
      const existing = await store.read(key, new Date(now));
      if (existing) return existing.owner === row.owner;
      return await store.claim(key, row, new Date(now)) &&
        await store.finish(key, row.owner, row.result, new Date(now));
    },
    markBatchUsed(id, key) {
      const row = batches.get(id);
      if (row?.state !== 'done' || row.outcomes?.[key]?.status !== 'available') return false;
      row.used = [...new Set([...(row.used ?? []), key])];
      return true;
    },
  });
  const transport = {
    createBatch({ id, completionWindow, jsonl }) {
      assert.equal(completionWindow, '24h');
      calls.push('create');
      provider.set(id, { status: 'running', manifest: jsonl.trimEnd().split('\n').map(JSON.parse) });
    },
    getBatch(id) { calls.push('get'); return provider.get(id); },
    readResults(id) { calls.push('read'); return provider.get(id).results; },
    cancelBatch(id) { calls.push('cancel'); provider.get(id).status = 'cancelling'; },
  };
  const readActiveStorm = (key) => active.get(key);
  const clock = () => now;
  const enrich = createChaseEnrichment({ env, store, budget, model: config.model, clock });
  const args = {
    env, config, store, budget, transport, orgId, projectId, clock, write: true,
    admission: { actorKey: 'batch-worker', ipHash: 'a'.repeat(64) },
    listStorms: () => storms, readActiveStorm,
  };
  return { args, calls, active, provider, transport, addStorm, batches,
    advance: (ms) => { now += ms; }, jobs: () => usage.listJobs(scope),
    serve: (plan, id) => enrichChasePlan(plan, { env, enrich, stormKey: 'storm-' + id, readActiveStorm }),
    run: (options) => runChasePregen({ ...args, ...options }),
    reconcile: (rows) => reconcileChaseUsage({ orgId, projectId, store: usage,
      batches: [...batches.values()], adapter: createFakeUsageAdapter(rows) }),
  };
}

test('dry run, disabled switches and unknown approvals or thresholds leave plan and transport untouched', async () => {
  const h = harness();
  const plan = h.addStorm('one');
  for (const options of [{ write: false }, { env: {} }, { env: { ...h.args.env, CHASE_LLM_MODE: 'live' } },
    { env: { ...h.args.env, CHASE_PREGEN_ENABLED: undefined } }, { config: { ...h.args.config, minDemand: undefined } },
    { config: { ...h.args.config, providerApproved: false } }, { transport: undefined }]) {
    assert.equal((await h.run(options)).status, 'no-op');
  }
  assert.equal(await h.serve(plan, 'one'), plan);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(await h.jobs(), []);
});

test('sweep filters triggers, collapses hub duplicates and enforces line count and reserve ceilings', async () => {
  for (const [config, count] of [[{ maxJobs: 1 }, 1], [{ maxReserveMicros: 5000 }, 2], [{}, 3]]) {
    const h = harness();
    h.addStorm('low', { demand: 4 });
    h.addStorm('unstable', { stability: 0 });
    h.addStorm('short', { lead: 0 });
    for (let i = 0; i < 4; i += 1) h.addStorm(i);
    const report = await h.run({ config: { ...h.args.config, ...config } });
    const [batch] = h.provider.values();
    assert.equal(report.submitted, count);
    assert.equal(report.reservedMicros, count * 2500);
    assert.equal(batch.manifest.length, count);
    assert.equal(new Set(batch.manifest.map((row) => row.custom_id)).size, count);
    for (const row of batch.manifest) {
      assert.equal(row.method, 'POST');
      assert.equal(row.url, '/v1/responses');
      assert.equal(row.body.store, false);
      assert.equal(row.body.text.format.strict, true);
      assert.deepEqual(JSON.parse(row.body.input).facts, [
        { id: 'start', date: '2026-12-13' }, { id: 'end', date: '2026-12-14' },
      ]);
      assert.doesNotMatch(JSON.stringify(row), /private|email|alertRef|storm-/);
    }
    assert.deepEqual((await h.jobs()).map((job) => [job.status, job.estimatedMicros]),
      Array.from({ length: count }, () => ['unknown', 2500]));
  }
});

test('parallel sweeps submit a line once and hold ambiguous submits until reconciliation', async () => {
  const h = harness();
  h.addStorm('one');
  const create = h.transport.createBatch;
  const transport = { ...h.transport, createBatch(request) { create(request); throw new Error('fake timeout'); } };
  await Promise.all([h.run({ transport }), h.run({ transport })]);
  assert.equal(h.calls.filter((call) => call === 'create').length, 1);
  const [job] = await h.jobs();
  assert.equal(job.status, 'unknown');
  assert.equal((await h.reconcile([])).batch.drift[0].reason, 'unresolved_batch_reservation');
  await h.run();
  assert.equal(h.calls.filter((call) => call === 'create').length, 1);
  const [batch] = h.provider.values();
  Object.assign(batch, { status: 'completed', results: [response(job.jobId)] });
  await h.run();
  assert.equal((await h.jobs())[0].status, 'settled');
});

test('partial failures and orphan results reconcile settled cost per used result', async () => {
  const h = harness();
  const plan = h.addStorm('good');
  h.addStorm('invalid');
  h.addStorm('unbilled');
  await h.run();
  const [batch] = h.provider.values();
  const [good, invalid, unbilled] = batch.manifest.map((line) => line.custom_id);
  const orphan = '0'.repeat(64);
  Object.assign(batch, { status: 'completed', results: [
    response(good), response(invalid, '{}'), { custom_id: unbilled, unbilled: true }, response(orphan),
  ] });
  await h.run();
  assert.deepEqual((await h.serve(plan, 'good')).chase.enrichment.choices, choices);
  h.args.env.CHASE_LLM_MODE = 'live';
  assert.deepEqual((await h.serve(plan, 'good')).chase.enrichment.choices, choices);
  h.args.env.CHASE_LLM_MODE = 'off';
  assert.equal(await h.serve(plan, 'good'), plan);
  const jobs = await h.jobs();
  assert.deepEqual(jobs.map((job) => [job.status, job.actualMicros]),
    [['settled', 200], ['settled', 200], ['released', 0]]);
  const report = await h.reconcile([good, invalid].map((jobId) => ({
    scope, jobId, actualMicros: 200, providerRequestId: 'fake-response',
  })));
  assert.deepEqual(report.batch, { settledMicros: 400, usedResults: 1, costPerUsedResultMicros: 400,
    drift: [], orphans: [{ batchId: jobs[0].batchId, jobId: orphan }] });
  assert.deepEqual(report.drift, []);
});

test('revision changes settle billing and discard phrasing', async () => {
  const h = harness();
  const plan = h.addStorm('one');
  await h.run();
  const [batch] = h.provider.values();
  h.active.get('storm-one').stormRevision = 'r2';
  Object.assign(batch, { status: 'completed', results: [response(batch.manifest[0].custom_id)] });
  await h.run({ listStorms: () => [] });
  const [job] = await h.jobs();
  assert.deepEqual(h.batches.get(job.batchId).outcomes[job.jobId], { status: 'stale_revision', actualMicros: 200 });
  assert.equal(await h.serve(plan, 'one'), plan);
});

test('cancel and 24h expiry hold until confirmed and discard late billable results', async () => {
  for (const cancel of [true, false]) {
    const h = harness();
    const plan = h.addStorm('one');
    await h.run();
    const [batch] = h.provider.values();
    if (!cancel) h.advance(86_400_000);
    await h.run({ cancel });
    assert.ok(h.calls.includes('cancel'));
    assert.equal((await h.jobs())[0].status, 'unknown');
    Object.assign(batch, { status: 'cancelled', results: [response(batch.manifest[0].custom_id)] });
    await h.run();
    assert.equal((await h.jobs())[0].actualMicros, 200);
    assert.equal(await h.serve(plan, 'one'), plan);
  }
});

test('unknown transport lookup retains the reserve through expiry until explicit rejection', async () => {
  const h = harness();
  h.addStorm('one');
  const rejected = new Error('confirmed fake rejection');
  rejected.confirmedRejected = true;
  const ambiguous = { ...h.transport, createBatch() { throw new Error('fake disconnect'); } };
  assert.equal((await h.run({ transport: ambiguous })).unknown, 1);
  h.advance(86_400_000);
  await h.run();
  assert.equal((await h.jobs())[0].status, 'unknown');
  assert.ok(!h.calls.includes('cancel'));
  const [journal] = h.batches.values();
  h.provider.set(journal.id, { status: 'rejected' });
  await h.run();
  assert.equal((await h.jobs())[0].status, 'released');

  const other = harness();
  other.addStorm('one');
  await other.run({ transport: { ...other.transport, createBatch() { throw rejected; } } });
  assert.equal((await other.jobs())[0].status, 'released');
});
