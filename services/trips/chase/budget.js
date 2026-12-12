import process from 'node:process';
import { createHmac } from 'node:crypto';

const MAX = Number.MAX_SAFE_INTEGER;
const MONTH_SHARES = { '12': 8, '01': 17, '02': 22, '03': 20, '04': 14, '05': 4 };
const THRESHOLDS = [50, 75, 90];
const percent = (amount, share) => Number(BigInt(amount) * BigInt(share) / 100n);
const whole = (value) => Number.isSafeInteger(value) && value >= 0;
const identifier = (value) => typeof value === 'string' && value.length > 0 && value.length <= 160;
const time = (value) => typeof value === 'string' ? Date.parse(value) : NaN;
const key = (...parts) => JSON.stringify(parts);
const denied = (reason) => ({ admitted: false, reason });

export function readBudgetEnv(env = process.env) {
  const { CHASE_LLM_MODE: mode, CHASE_POOL_USD: dollars } = env;
  const decimal = typeof dollars === 'string' && dollars.length <= 24 &&
    /^(\d+)(?:\.(\d{1,6}))?(?![\s\S])/.exec(dollars);
  const micros = decimal
    ? BigInt(decimal[1]) * 1_000_000n + BigInt((decimal[2] ?? '').padEnd(6, '0'))
    : 0n;
  return {
    mode: ['batch', 'live'].includes(mode) ? mode : 'off',
    poolMicros: micros <= BigInt(MAX) ? Number(micros) : 0,
    enabled: env.TRIP_PLANNER_ENABLED === 'true' && env.CHASE_ENGINE_ENABLED === 'true',
  };
}

export function usageScope(orgId, projectId) {
  if (!identifier(orgId) || !identifier(projectId)) throw new TypeError('Invalid usage scope');
  return key(orgId, projectId);
}

// Pass the canonical IP from the application's trusted-proxy boundary.
export function hashBudgetIp(secret, utcDay, ip) {
  return createHmac('sha256', secret).update(key(utcDay, ip)).digest('hex');
}

function policyLimits(config, funding, now, month) {
  if (!whole(funding?.availableMicros) ||
      !(time(funding.startsAt) <= now && now < time(funding.endsAt))) return null;
  const pool = Math.min(config.poolMicros, funding.availableMicros);
  const share = funding.monthShares?.[month] ?? MONTH_SHARES[month.slice(5)] ?? 0;
  const dayShare = funding.dayShare ?? 15;
  const poolDayShare = funding.poolDayShare ?? 2;
  const stormShare = funding.stormShare ?? 5;
  const poolStormShare = funding.poolStormShare ?? 1;
  const pregenShare = funding.pregenShare ?? 0;
  if (![share, dayShare, poolDayShare, stormShare, poolStormShare, pregenShare]
    .every((value) => whole(value) && value <= 100)) return null;
  const monthly = percent(pool, share);
  return {
    pool, monthly,
    daily: Math.min(percent(monthly, dayShare), percent(pool, poolDayShare)),
    storm: Math.min(percent(monthly, stormShare), percent(pool, poolStormShare)),
    pregen: percent(monthly, pregenShare),
  };
}

function rateFor(table, model, tier, now) {
  if (!identifier(table?.version) || !(time(table.verifiedAt) <= now && now < time(table.expiresAt))) {
    return null;
  }
  const rate = Array.isArray(table.rates) &&
    table.rates.find((entry) => entry?.model === model && entry.tier === tier);
  if (!rate || ![rate.input, rate.cached, rate.output].every(whole) ||
      rate.cached > rate.input || !whole(rate.maxInputTokens) ||
      rate.maxInputTokens === 0 || rate.input === 0 || rate.output === 0) return null;
  return {
    version: table.version, expiresAt: table.expiresAt, input: rate.input, cached: rate.cached,
    output: rate.output, maxInputTokens: rate.maxInputTokens,
  };
}

// Rates are microdollars per million tokens, with the billing tier already applied.
function cost(rate, { inputTokens, cachedTokens, outputTokens, extraMicros = 0 }) {
  if (![inputTokens, cachedTokens, outputTokens, extraMicros].every(whole) ||
      cachedTokens > inputTokens) return null;
  const numerator = BigInt(inputTokens - cachedTokens) * BigInt(rate.input) +
    BigInt(cachedTokens) * BigInt(rate.cached) + BigInt(outputTokens) * BigInt(rate.output);
  const result = (numerator + 999_999n) / 1_000_000n + BigInt(extraMicros);
  return result <= BigInt(MAX) ? Number(result) : null;
}

function reached(total, limit, threshold) {
  return limit > 0 && BigInt(total) * 100n >= BigInt(limit) * BigInt(threshold);
}

function allowedMode(config, job) {
  return config.enabled && config.poolMicros > 0 &&
    ((config.mode === 'live' && job.kind === 'live') ||
     (config.mode === 'batch' && job.kind === 'pregen' && job.approved === true));
}

class BudgetDenial extends Error {}

export class TransactionsUnsupported extends Error {}

export function createChaseBudget({ store, orgId, projectId, env = process.env,
  policy, clock = () => new Date() }) {
  const scope = usageScope(orgId, projectId);
  const counter = (...parts) => key(scope, 'counter', ...parts);
  const jobKey = (jobId) => key(scope, 'job', jobId);
  const overrunId = counter('pricing_overrun');

  async function atomic(operation) {
    try {
      return await store.atomic(operation);
    } catch (error) {
      if (error instanceof TransactionsUnsupported) return denied('txn_unsupported');
      if (error instanceof BudgetDenial) return denied(error.message);
      // A concurrent initial upsert can raise a duplicate key. No dispatch is authorized.
      return denied('ledger_unavailable');
    }
  }

  function controls(job, config, settings, now) {
    if (!allowedMode(config, job)) return 'disabled';
    if (settings.killSwitch ||
        !(time(settings.reconciledAt) <= now && now < time(settings.reconciliationExpiresAt))) {
      return 'circuit_open';
    }
    if (settings.circuitOpen) {
      const { probe } = settings;
      if (!job.probeId || probe?.id !== job.probeId || probe.approved !== true ||
          !(time(probe.after) <= now && now < time(probe.expiresAt))) return 'circuit_open';
    }
    return null;
  }

  async function reserve(request) {
    const { jobId, stormKey, actorKey, ipHash, model, tier, inputTokens,
      extraMicros = 0, kind, approved, speculative, probeId, maxReserveMicros, batchId } = request;
    const config = readBudgetEnv(env);
    if (!allowedMode(config, request)) return denied('disabled');
    if (![jobId, stormKey, actorKey, model, tier].every(identifier) ||
        typeof ipHash !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/.test(ipHash) ||
        !whole(inputTokens) || !whole(extraMicros) || (probeId !== undefined && !identifier(probeId))) {
      return denied('invalid_request');
    }
    const at = clock();
    const now = at.getTime();
    const day = at.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const settings = policy();
    const blocked = controls(request, config, settings, now);
    if (blocked) return denied(blocked);
    const limits = policyLimits(config, settings.funding, now, month);
    if (!limits?.monthly) return denied('funding_unavailable');
    const rate = rateFor(settings.pricing, model, tier, now);
    if (!rate) return denied('pricing_unavailable');
    if (inputTokens > rate.maxInputTokens) return denied('oversize_prompt');
    const estimatedMicros = cost(rate, {
      inputTokens: rate.maxInputTokens, cachedTokens: 0, outputTokens: 600, extraMicros,
    });
    if (!estimatedMicros) return denied('invalid_estimate');
    if (maxReserveMicros !== undefined && (!whole(maxReserveMicros) || estimatedMicros > maxReserveMicros)) {
      return denied('sweep_cap');
    }

    const poolId = counter('pool');
    const monthId = counter('month', month);
    const spendCaps = [
      [poolId, limits.pool, 'pool'], [monthId, limits.monthly, 'month'],
      [counter('day', day), limits.daily, 'day'],
      [counter('storm', stormKey), limits.storm, 'storm'],
    ];
    if (kind === 'pregen') spendCaps.push([counter('pregen', month), limits.pregen, 'pregen']);
    const job = {
      ...(settings.circuitOpen && { probeId }),
      jobId, kind, ...(batchId && { batchId }), approved: approved === true, speculative: speculative === true || kind === 'pregen',
      model, tier, rate, estimatedMicros, status: 'reserved', reservedAt: at.toISOString(),
      spendIds: spendCaps.map(([id]) => id), month, day, extraMicros, inputTokens, maxOutputTokens: 600,
    };

    return atomic(async (tx) => {
      if (await tx.total(overrunId)) return denied('circuit_open');
      const existing = await tx.getJob(jobKey(jobId));
      if (existing) return denied(existing.status === 'unknown' ? 'unknown_submit' : 'duplicate_job');
      const usage = [];
      for (const [id, limit, bucket] of spendCaps) {
        const before = await tx.total(id);
        if (bucket === 'pool' || bucket === 'month') {
          if (kind === 'live' && reached(before, limit, 90)) return denied('cache_or_template');
          if (job.speculative && reached(before, limit, 75)) return denied('speculative_paused');
          usage.push({ bucket, before, limit, committedMicros: before + estimatedMicros });
        }
      }
      for (const [id, limit, bucket] of spendCaps) {
        if (!await tx.increment(id, scope, estimatedMicros, limit)) throw new BudgetDenial(bucket + '_cap');
      }
      for (const [id, limit, reason] of [
        [counter('actor', day, actorKey), 3, 'actor_cap'],
        [counter('ip', day, ipHash), 10, 'ip_cap'],
      ]) {
        if (!await tx.increment(id, scope, 1, limit)) throw new BudgetDenial(reason);
      }
      if (job.probeId && !await tx.increment(counter('probe', job.probeId), scope, 1, 1)) {
        throw new BudgetDenial('probe_used');
      }
      if (!await tx.putJob(jobKey(jobId), scope, job)) throw new BudgetDenial('duplicate_job');
      const alerts = usage.flatMap(({ bucket, before, limit, committedMicros }) =>
        THRESHOLDS.filter((threshold) =>
          !reached(before, limit, threshold) && reached(committedMicros, limit, threshold))
          .map((threshold) => ({ bucket, threshold, committedMicros, limitMicros: limit })));
      return { admitted: true, job, alerts };
    });
  }

  async function authorizeSubmit(jobId, retry) {
    if (!identifier(jobId)) return denied('invalid_request');
    return atomic(async (tx) => {
      if (await tx.total(overrunId)) return denied('circuit_open');
      const id = jobKey(jobId);
      const job = await tx.getJob(id);
      if (job?.status !== (retry ? 'unknown' : 'reserved')) return denied('not_reserved');
      const now = clock();
      const iso = now.toISOString();
      const config = readBudgetEnv(env);
      const settings = policy();
      const blocked = controls(job, config, settings, now.getTime());
      if (blocked) return denied(blocked);
      if (!policyLimits(config, settings.funding, now.getTime(), job.month) ||
          job.day !== iso.slice(0, 10)) return denied('reservation_expired');
      const currentRate = rateFor(settings.pricing, job.model, job.tier, now.getTime());
      if (!(now.getTime() < time(job.rate.expiresAt)) || !currentRate ||
          ['version', 'input', 'output', 'cached', 'maxInputTokens'].some(
            (field) => currentRate[field] !== job.rate[field])) {
        return denied('pricing_unavailable');
      }
      if (retry) return { admitted: true, job };
      // Mark unknown before dispatch. If the worker dies, reconciliation owns the outcome.
      const submitted = { ...job, status: 'unknown', submitStartedAt: iso };
      if (!await tx.putJob(id, scope, submitted, 'reserved')) return denied('not_reserved');
      return { admitted: true, job: submitted };
    });
  }

  async function finalize(jobId, resolution) {
    if (!identifier(jobId)) return denied('invalid_request');
    return atomic(async (tx) => {
      const id = jobKey(jobId);
      const job = await tx.getJob(id);
      if (!job || (resolution.batchId !== undefined && job.batchId !== resolution.batchId)) {
        return denied('missing_job');
      }
      const { usage, providerRequestId, confirmedRejected = false } = resolution;
      const status = usage ? 'settled' : 'released';
      if (job.status === status) return { applied: false, job };
      if ((usage && job.status !== 'unknown') ||
          (!usage && job.status !== 'reserved' && !(job.status === 'unknown' && confirmedRejected === true))) {
        return denied('unresolved_submit');
      }
      if (providerRequestId !== undefined && !identifier(providerRequestId)) return denied('invalid_usage');
      const tokens = usage && {
        inputTokens: usage.inputTokens, cachedTokens: usage.cachedTokens,
        outputTokens: usage.outputTokens, extraMicros: usage.extraMicros ?? 0,
      };
      const actualMicros = usage ? cost(job.rate, tokens) : 0;
      if (actualMicros === null) return denied('invalid_usage');
      for (const spendId of job.spendIds) {
        if (!await tx.increment(spendId, scope, actualMicros - job.estimatedMicros, MAX)) {
          throw new BudgetDenial('ledger_unavailable');
        }
      }
      if (actualMicros > job.estimatedMicros && !await tx.total(overrunId)) {
        if (!await tx.increment(overrunId, scope, 1, 1)) throw new BudgetDenial('ledger_unavailable');
      }
      const result = { ...job, status, actualMicros, finalizedAt: clock().toISOString(),
        ...(usage && { tokens }), ...(providerRequestId && { providerRequestId }) };
      if (!await tx.putJob(id, scope, result, job.status)) throw new BudgetDenial('ledger_unavailable');
      return { applied: true, job: result };
    });
  }

  return {
    reserve,
    beginSubmit: (jobId) => authorizeSubmit(jobId, false),
    retrySubmit: (jobId) => authorizeSubmit(jobId, true),
    isKilled: () => Boolean(policy().killSwitch),
    finalize,
  };
}

export function createMemoryUsageStore() {
  let rows = new Map();
  let tail = Promise.resolve();

  return {
    atomic(operation) {
      const result = tail.then(async () => {
        const draft = structuredClone(rows);
        const value = await operation({
          getJob: (id) => draft.get(id)?.job,
          putJob(id, scope, job, previousStatus) {
            if (draft.get(id)?.job?.status !== previousStatus) return false;
            draft.set(id, { scope, job });
            return true;
          },
          total: (id) => draft.get(id)?.total ?? 0,
          increment(id, scope, delta, limit) {
            const total = (draft.get(id)?.total ?? 0) + delta;
            if (total < 0 || total > limit) return false;
            draft.set(id, { scope, total });
            return true;
          },
        });
        rows = draft;
        return structuredClone(value);
      });
      tail = result.catch(() => {});
      return result;
    },
    async listJobs(scope) {
      await tail;
      return structuredClone([...rows.values()].filter((row) => row.scope === scope && row.job)
        .map(({ job }) => job));
    },
  };
}
