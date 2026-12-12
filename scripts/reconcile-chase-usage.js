import process from 'node:process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { usageScope } from '../services/trips/chase/budget.js';

export function createFakeUsageAdapter(rows) {
  const snapshot = structuredClone(rows);
  return {
    listUsage: (scope) => structuredClone(snapshot.filter((row) => row.scope === scope)),
  };
}

export async function reconcileChaseUsage({ store, adapter, orgId, projectId, batches = [] }) {
  const scope = usageScope(orgId, projectId);
  const [jobs, usage] = await Promise.all([store.listJobs(scope), adapter.listUsage(scope)]);
  const reports = new Map();
  for (const row of usage) {
    const rows = reports.get(row.jobId) ?? [];
    rows.push(row);
    reports.set(row.jobId, rows);
  }

  const drift = [];
  for (const job of jobs) {
    const rows = reports.get(job.jobId) ?? [];
    reports.delete(job.jobId);
    const [row] = rows;
    if (rows.length > 1) {
      drift.push({ jobId: job.jobId, reason: 'duplicate_provider_usage' });
    } else if (!row) {
      if (job.status === 'unknown' || job.status === 'settled') {
        drift.push({ jobId: job.jobId, reason: 'missing_provider_usage', status: job.status });
      }
    } else if (!Number.isSafeInteger(row.actualMicros) || row.actualMicros < 0) {
      drift.push({ jobId: job.jobId, reason: 'invalid_provider_usage' });
    } else if (job.status !== 'settled') {
      drift.push({ jobId: job.jobId, reason: 'unsettled_provider_charge', status: job.status,
        actualMicros: row.actualMicros, estimatedMicros: job.estimatedMicros });
    } else if (row.actualMicros !== job.actualMicros ||
        (job.providerRequestId && row.providerRequestId !== job.providerRequestId)) {
      drift.push({ jobId: job.jobId, reason: 'usage_mismatch',
        ledgerMicros: job.actualMicros, providerMicros: row.actualMicros });
    }
  }
  for (const jobId of reports.keys()) drift.push({ jobId, reason: 'unmatched_provider_usage' });
  const report = { scope, dryRun: true, ledgerJobs: jobs.length, providerRows: usage.length, drift };
  const batchJobs = jobs.filter((job) => job.kind === 'pregen' && job.batchId);
  const journals = batches.filter((batch) => batch.scope === scope);
  if (!journals.length && !batchJobs.length) return report;

  const byId = new Map(journals.map((batch) => [batch.id ?? batch._id, batch]));
  const ledger = new Map(batchJobs.map((job) => [job.jobId, job]));
  const batchDrift = [];
  const orphans = [];
  let usedResults = 0;
  let settledMicros = 0;
  for (const job of batchJobs) {
    const journal = byId.get(job.batchId);
    if (job.status === 'settled') settledMicros += job.actualMicros;
    if (!journal) batchDrift.push({ jobId: job.jobId, reason: 'missing_batch_journal' });
    else if (job.status === 'unknown' || (journal.state === 'done' && job.status === 'reserved')) {
      batchDrift.push({ jobId: job.jobId, reason: 'unresolved_batch_reservation' });
    }
  }
  for (const [batchId, journal] of byId) {
    for (const jobId of journal.orphans ?? []) orphans.push({ batchId, jobId });
    for (const jobId of journal.submitted ?? []) {
      const job = ledger.get(jobId);
      const outcome = journal.outcomes?.[jobId];
      if (job?.batchId !== batchId || (journal.state === 'done' &&
          (!outcome || outcome.actualMicros !== job.actualMicros))) {
        batchDrift.push({ batchId, jobId, reason: 'batch_result_ledger_mismatch' });
      } else if (job.status === 'settled' && outcome?.status === 'available' && journal.used?.includes(jobId)) {
        usedResults += 1;
      }
    }
  }
  return { ...report, batch: { settledMicros, usedResults,
    costPerUsedResultMicros: usedResults ? settledMicros / usedResults : null, drift: batchDrift, orphans } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , fixture, option] = process.argv;
    if (!fixture || (option !== undefined && option !== '--dry-run') || process.argv.length > 4) {
      throw new Error('Usage: node scripts/reconcile-chase-usage.js <fixture.json> [--dry-run]');
    }
    const { orgId, projectId, ledger, provider, batches } = JSON.parse(await readFile(fixture, 'utf8'));
    const store = { listJobs: (scope) => ledger.filter((row) => row.scope === scope) };
    const report = await reconcileChaseUsage({ store, adapter: createFakeUsageAdapter(provider), orgId, projectId, batches });
    console.log(JSON.stringify(report, null, 2));
    if (report.drift.length || report.batch?.drift.length || report.batch?.orphans.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
