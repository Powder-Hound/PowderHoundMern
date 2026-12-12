import process from 'node:process';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { chaseBriefJobStore } from '../models/chaseBriefJob.model.js';
import { usageScope } from '../services/trips/chase/budget.js';
import { batchPhrasing, batchResult, BATCH_TIER, pregenEnabled } from '../services/trips/chase/enrichment.js';

// SPEC §4. The first rollout uses one generic party and no pass assumption.
const MAX_STORMS = 3;
const MAX_HUBS = 5;
const MAX_RESORTS = 2;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const terminal = new Set(['completed', 'failed', 'cancelled', 'expired', 'rejected']);
const positive = (value) => Number.isSafeInteger(value) && value > 0;

function configured(config) {
  return config?.providerApproved === true && typeof config.model === 'string' && !!config.model &&
    [config.minLeadMs, config.minStableMs, config.minDemand, config.maxJobs, config.maxReserveMicros]
      .every(positive) && [config.maxStorms ?? MAX_STORMS, config.maxHubs ?? MAX_HUBS,
      config.maxResorts ?? MAX_RESORTS].every(positive);
}

async function currentExpiry(line, readActiveStorm, now) {
  const storm = await readActiveStorm(line.stormKey);
  const expiresAt = Math.min(line.expiresAt, Date.parse(storm?.expiresAt));
  return storm?.stormRevision === line.revision && expiresAt > now() ? expiresAt : 0;
}

function candidates(storms, config, now) {
  const seen = new Set();
  const selected = new Set();
  const lines = [];
  const ranked = storms.filter((storm) => Number.isFinite(storm.startsAt) &&
    Number.isFinite(storm.stableSince) && Number.isFinite(storm.demand) &&
    storm.startsAt - now >= config.minLeadMs && now - storm.stableSince >= config.minStableMs &&
    storm.demand >= config.minDemand).sort((a, b) => b.demand - a.demand || a.startsAt - b.startsAt);
  for (const storm of ranked) {
    if (selected.has(storm.stormKey)) continue;
    selected.add(storm.stormKey);
    if (selected.size > Math.min(config.maxStorms ?? MAX_STORMS, MAX_STORMS)) break;
    for (const hub of storm.hubs.slice(0, Math.min(config.maxHubs ?? MAX_HUBS, MAX_HUBS))) {
      for (const candidate of hub.resorts.filter(({ verified }) => verified === true).slice(0, Math.min(config.maxResorts ?? MAX_RESORTS, MAX_RESORTS))) {
        const { plan } = candidate;
        const line = batchPhrasing(plan, storm.stormKey, config.model, now);
        if (!line || plan.chase.stormRevision !== storm.stormRevision || seen.has(line.key)) continue;
        seen.add(line.key);
        lines.push({ ...line, stormKey: storm.stormKey, revision: storm.stormRevision });
      }
    }
  }
  return lines;
}

// Adapter contract: all methods address a stable application batch ID, including after an
// ambiguous create. getBatch returns { status } or null for unknown, never implicit rejection.
// readResults returns a complete terminal snapshot of { custom_id, body, providerRequestId,
// unbilled }. Terminal snapshots are immutable. unbilled explicitly confirms zero charge.
// cancelBatch is idempotent and preserves terminal billing results.
export async function runChasePregen({
  env = process.env, write = false, config, transport, budget, admission, orgId, projectId,
  store = chaseBriefJobStore, listStorms, readActiveStorm, clock = Date.now, cancel = false,
} = {}) {
  const noop = (reason) => ({ status: 'no-op', reason });
  if (!write) return noop('dry run (pass --write to enable writes)');
  if (!pregenEnabled(env)) return noop('Chase batch pre-generation is disabled');
  if (!configured(config) || !budget || !admission || !listStorms || !readActiveStorm ||
      !orgId || !projectId || !['createBatch', 'getBatch', 'readResults', 'cancelBatch']
        .every((method) => typeof transport?.[method] === 'function')) return noop('missing approved batch composition');

  const scope = usageScope(orgId, projectId);
  const enabled = () => pregenEnabled(env) && !budget.isKilled();
  const release = (key, batchId) => budget.finalize(key, { batchId, confirmedRejected: true });
  const summary = { status: 'ok', submitted: 0, reservedMicros: 0, reconciled: 0, unknown: 0 };

  async function abandon(batch) {
    if (batch.state === 'draft' &&
        !await store.transitionBatch(batch.id, 'draft', { state: 'abandoned' })) return;
    const releases = await Promise.all(batch.lines.map(({ key }) => release(key, batch.id)));
    if (releases.every(({ job, reason }) => job || reason === 'missing_job')) {
      await store.transitionBatch(batch.id, 'abandoned', { state: 'done' });
    }
  }

  async function ingest(batch, status, discard) {
    if (status !== 'rejected' && !pregenEnabled(env)) return;
    const rows = status === 'rejected' ? [] : await transport.readResults(batch.id);
    const results = new Map();
    const orphans = new Set();
    const keys = new Set(batch.submitted);
    for (const row of rows) {
      if (!keys.has(row?.custom_id)) {
        // Only persist a digest-shaped ID. Never record an unknown result body or arbitrary text.
        orphans.add(/^[a-f0-9]{64}$/.test(row?.custom_id) ? row.custom_id : 'invalid_custom_id');
      } else {
        const entries = results.get(row.custom_id) ?? [];
        entries.push(row);
        results.set(row.custom_id, entries);
      }
    }

    const outcomes = {};
    const releases = await Promise.all(batch.lines.filter(({ key }) => !keys.has(key))
      .map(({ key }) => release(key, batch.id)));
    let unresolved = releases.some(({ job, reason }) => !job && reason !== 'missing_job');
    for (const line of batch.lines.filter(({ key }) => keys.has(key))) {
      const entries = results.get(line.key) ?? [];
      const [row] = entries;
      if (entries.length > 1 || (!row && status !== 'rejected')) {
        outcomes[line.key] = { status: entries.length > 1 ? 'duplicate_result' : 'missing_result' };
        unresolved = true;
        continue;
      }
      const decoded = row?.body && batchResult(row.body, line.facts);
      const resolution = decoded ? await budget.finalize(line.key, {
        batchId: batch.id, usage: decoded.usage, providerRequestId: row.providerRequestId,
      }) : row?.unbilled === true || status === 'rejected' ? await release(line.key, batch.id) : {};
      if (!resolution.job) {
        if (row && resolution.reason === 'missing_job') orphans.add(line.key);
        outcomes[line.key] = { status: 'unresolved_usage' };
        unresolved = true;
        continue;
      }

      const expiresAt = await currentExpiry(line, readActiveStorm, clock);
      let outcome = 'released';
      if (decoded) {
        outcome = discard || status !== 'completed' || !enabled() || clock() >= batch.deadline ? 'discarded' :
          !expiresAt ? 'stale_revision' : decoded.phrasing.reason ?? 'available';
        if (outcome === 'available' && !await store.publishBatchResult(line.key, {
          owner: batch.id, leaseUntil: new Date(expiresAt), expiresAt: new Date(expiresAt), result: decoded.phrasing,
        })) outcome = 'discarded';
      }
      outcomes[line.key] = { status: outcome, actualMicros: resolution.job.actualMicros };
    }
    if (!enabled() || clock() >= batch.deadline) {
      for (const outcome of Object.values(outcomes)) {
        if (outcome.status === 'available') outcome.status = 'discarded';
      }
    }
    await store.transitionBatch(batch.id, batch.state, {
      ...(unresolved ? {} : { state: 'done' }), outcomes, orphans: [...orphans],
    });
    if (unresolved) summary.unknown += 1;
    else summary.reconciled += 1;
  }

  for (const batch of await store.listBatches(scope)) {
    if (!pregenEnabled(env)) return summary;
    if (batch.state === 'draft' || batch.state === 'abandoned') {
      if (batch.state === 'abandoned' || clock() >= batch.deadline) await abandon(batch);
      continue;
    }

    let discard = batch.state === 'discard';
    if (!discard && (cancel || !enabled() || clock() >= batch.deadline)) {
      if (!await store.transitionBatch(batch.id, batch.state, { state: 'discard' })) continue;
      batch.state = 'discard';
      discard = true;
    }
    const result = await transport.getBatch(batch.id);
    if (!terminal.has(result?.status)) {
      if (discard && result && pregenEnabled(env)) await transport.cancelBatch(batch.id);
      summary.unknown += 1;
      continue;
    }
    if (batch.state === 'submitted') {
      if (!await store.transitionBatch(batch.id, 'submitted', { state: 'ingest' })) continue;
      batch.state = 'ingest';
    }
    await ingest(batch, result.status, discard);
  }

  if (cancel || !enabled()) return summary;
  const lines = candidates(await listStorms(), config, clock());
  if (!lines.length || !enabled()) return summary;
  const batch = { id: randomUUID(), scope, state: 'draft', deadline: clock() + WINDOW_MS,
    lines: lines.map(({ key, facts, expiresAt, stormKey, revision }) =>
      ({ key, facts, expiresAt, stormKey, revision })), submitted: [] };
  await store.createBatch(batch);
  const manifest = [];
  let reservations = 0;
  for (const line of lines) {
    if (reservations >= config.maxJobs || !enabled() || clock() >= batch.deadline) break;
    if (!await currentExpiry(line, readActiveStorm, clock)) continue;
    if (!enabled() || clock() >= batch.deadline) break;
    const reserved = await budget.reserve({
      ...admission, batchId: batch.id, jobId: line.key, stormKey: line.stormKey,
      model: config.model, tier: BATCH_TIER, kind: 'pregen', approved: true,
      inputTokens: Buffer.byteLength(JSON.stringify(line.request)),
      maxReserveMicros: config.maxReserveMicros - summary.reservedMicros,
    });
    if (!reserved.admitted) continue;
    if (clock() >= batch.deadline) {
      await release(line.key, batch.id);
      break;
    }
    reservations += 1;
    summary.reservedMicros += reserved.job.estimatedMicros;
    const ready = await budget.beginSubmit(line.key);
    if (!ready.admitted) {
      await release(line.key, batch.id);
      continue;
    }
    manifest.push({ custom_id: line.key, method: 'POST', url: '/v1/responses', body: line.request });
  }
  // Re-check revisions and gates immediately before persisting the dispatch intent.
  const ready = [];
  const byKey = new Map(lines.map((line) => [line.key, line]));
  for (const row of manifest) {
    if (await currentExpiry(byKey.get(row.custom_id), readActiveStorm, clock)) ready.push(row);
    else await release(row.custom_id, batch.id);
  }
  if (!ready.length || !enabled() || clock() >= batch.deadline) {
    await abandon(batch);
    return summary;
  }

  batch.submitted = ready.map(({ custom_id }) => custom_id);
  if (!await store.transitionBatch(batch.id, 'draft', { state: 'submitted', submitted: batch.submitted })) {
    return summary;
  }
  batch.state = 'submitted';
  if (!enabled() || clock() >= batch.deadline) {
    await ingest(batch, 'rejected', true);
    return summary;
  }
  try {
    await transport.createBatch({ id: batch.id, completionWindow: '24h',
      jsonl: ready.map((row) => JSON.stringify(row)).join('\n') + '\n' });
    summary.submitted = ready.length;
  } catch (error) {
    if (error?.confirmedRejected === true) await ingest(batch, 'rejected', true);
    else summary.unknown += 1;
  }
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runChasePregen({ write: process.argv.includes('--write') });
  console.log(`Chase pre-generation ${report.status}: ${report.reason}`);
}
