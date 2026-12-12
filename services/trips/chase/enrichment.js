import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { catalogVersion } from '../../../data/trips/resorts.v1.js';
import { isIsoDate } from '../../../utils/forecastSnapshotDocs.js';
import { STALE_AFTER_MS } from '../../../utils/forecastFreshness.js';
import { chaseBriefJobStore } from '../../../models/chaseBriefJob.model.js';
import { readBudgetEnv } from './budget.js';

const DAY_MS = 86_400_000;
const LEASE_MS = 30_000;
const MAX_TEXT = 80;
const VERSION = 'chase-dates-v1';
const phrases = {
  start: {
    begins: (date) => `The storm window begins on ${date}.`,
    starts: (date) => `The storm window starts on ${date}.`,
  },
  end: {
    ends: (date) => `The storm window ends on ${date}.`,
    through: (date) => `The storm window runs through ${date}.`,
  },
};
const fallback = (reason) => ({ reason });
const exactKeys = (value, keys) => value !== null && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function selectFacts(plan) {
  const { targetDates } = plan.chase;
  return ['start', 'end'].flatMap((id) => isIsoDate(targetDates[id]) ? [{ id, date: targetDates[id] }] : []);
}

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['choices'],
  properties: {
    choices: {
      type: 'array', minItems: 2, maxItems: 2,
      items: {
        type: 'object', additionalProperties: false, required: ['factId', 'phraseId', 'text'],
        properties: {
          factId: { type: 'string', enum: Object.keys(phrases) },
          phraseId: { type: 'string', enum: Object.values(phrases).flatMap(Object.keys) },
          text: { type: 'string', maxLength: MAX_TEXT },
        },
      },
    },
  },
};

function requestFor(model, facts) {
  return {
    model, store: false, max_output_tokens: 600,
    instructions: 'Phrase the forecast window dates using only the supplied phrases and dates. ' +
      'Return one choice per fact in the given order. Replace {date} with the exact supplied date.',
    text: { format: { type: 'json_schema', name: 'chase_phrasing', strict: true, schema } },
    input: JSON.stringify({
      phrases: Object.fromEntries(Object.entries(phrases).map(([id, options]) => [id,
        Object.fromEntries(Object.entries(options).map(([phraseId, render]) => [phraseId, render('{date}')]))])),
      facts,
    }),
  };
}

function validate(value, facts) {
  if (!exactKeys(value, ['choices']) || !Array.isArray(value.choices) || value.choices.length !== facts.length) {
    return fallback('schema_mismatch');
  }
  const choices = [];
  for (const [index, fact] of facts.entries()) {
    const item = value.choices[index];
    if (!exactKeys(item, ['factId', 'phraseId', 'text']) ||
        ['factId', 'phraseId', 'text'].some((key) => typeof item[key] !== 'string')) {
      return fallback('schema_mismatch');
    }
    if (item.factId !== fact.id || !Object.hasOwn(phrases[fact.id], item.phraseId)) {
      return fallback('invalid_reference');
    }
    const text = phrases[fact.id][item.phraseId](fact.date);
    // Exact approved phrasing excludes unsupported claims, URLs, dash punctuation and puffery.
    if (item.text.length > MAX_TEXT || item.text !== text) return fallback('invalid_copy');
    choices.push({ factId: fact.id, phraseId: item.phraseId, text });
  }
  return { choices };
}

function decode(response, facts) {
  const content = Array.isArray(response?.output) ? response.output.flatMap((item) =>
    item?.type === 'message' && Array.isArray(item.content) ? item.content : []) : [];
  if (content.some((item) => item?.type === 'refusal')) return fallback('refusal');
  if (response?.status !== 'completed' || content.length !== 1 ||
      content[0]?.type !== 'output_text' || typeof content[0].text !== 'string' ||
      content[0].text.length > 1024) return fallback('schema_mismatch');
  try {
    return validate(JSON.parse(content[0].text), facts);
  } catch {
    return fallback('schema_mismatch');
  }
}

function usageFrom(response) {
  const usage = response?.usage;
  return {
    inputTokens: usage?.input_tokens,
    cachedTokens: usage?.input_tokens_details?.cached_tokens,
    outputTokens: usage?.output_tokens,
  };
}

export const BATCH_TIER = 'batch';

export function pregenEnabled(env) {
  const config = readBudgetEnv(env);
  return config.enabled && config.mode === 'batch' && config.poolMicros > 0 &&
    env?.CHASE_PREGEN_ENABLED === 'true';
}

export function batchPhrasing(plan, stormKey, model, now) {
  const { chase, resort } = plan;
  if (plan.fixture || chase?.freshness !== 'fresh' || !resort?.slug || !stormKey || !chase.stormRevision) return;
  const facts = selectFacts(plan);
  const checkedAt = Date.parse(chase.forecastCheckedAt);
  const expiresAt = checkedAt + Math.min(DAY_MS, STALE_AFTER_MS);
  if (facts.length !== 2 || !(checkedAt <= now && now < expiresAt) || facts[0].date > facts[1].date) return;
  const key = createHash('sha256').update(JSON.stringify([
    VERSION, catalogVersion, stormKey, chase.stormRevision, resort.slug, model, BATCH_TIER, facts,
  ])).digest('hex');
  return { key, facts, expiresAt, request: requestFor(model, facts) };
}

export function batchResult(body, facts) {
  return {
    phrasing: decode(body, facts),
    // Batch uses cold tier rates per SPEC §4.
    usage: { ...usageFrom(body), cachedTokens: 0 },
  };
}

export class ResponsesFailure extends Error {
  constructor(reason, { confirmedRejected = false, retryable = false } = {}) {
    super(reason);
    this.reason = reason;
    this.confirmedRejected = confirmedRejected;
    this.retryable = retryable;
  }
}

async function createWithRetry(transport, request, beforeRetry, sleep) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await transport.create(request);
    } catch (error) {
      if (!(error instanceof ResponsesFailure && error.confirmedRejected && error.retryable) || attempt >= 2) {
        throw error;
      }
      let reason;
      try {
        await sleep(100 * 2 ** attempt);
        reason = await beforeRetry();
      } catch {
        reason = 'job_unavailable';
      }
      if (reason) throw new ResponsesFailure(reason, { confirmedRejected: true });
    }
  }
}

// Real Responses adapter. Explicit opt-in with injected key and runtime configuration.
export function createResponsesTransport({ env, apiKey }) {
  const allowed = () => {
    const { enabled, mode, poolMicros } = readBudgetEnv(env);
    return enabled && mode === 'live' && poolMicros > 0 && typeof apiKey === 'string' && apiKey.length > 0;
  };
  if (!allowed()) return null;
  return {
    async create(request) {
      if (!allowed()) throw new ResponsesFailure('disabled', { confirmedRejected: true });
      try {
        const response = await globalThis.fetch('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(2_000),
          redirect: 'error',
        });
        if (!response.ok) {
          // A rate limit rejects dispatch. The outcome of a server failure is ambiguous.
          const confirmedRejected = [400, 401, 403, 404, 422, 429].includes(response.status);
          throw new ResponsesFailure('provider_error', { confirmedRejected, retryable: response.status === 429 });
        }
        const body = await response.json();
        return { body, providerRequestId: response.headers.get('x-request-id') ?? undefined };
      } catch (error) {
        if (error instanceof ResponsesFailure) throw error;
        throw new ResponsesFailure(error.name === 'TimeoutError' ? 'timeout' : 'provider_error');
      }
    },
  };
}
// End real Responses adapter.

export function createMemoryBriefJobStore() {
  const rows = new Map();
  return {
    async read(key, now) {
      const row = rows.get(key);
      if (row?.expiresAt > now) return row;
      rows.delete(key);
    },
    async claim(key, row, now) {
      const existing = rows.get(key);
      if (existing?.expiresAt > now && (existing.result || existing.leaseUntil > now)) return false;
      rows.set(key, row);
      return true;
    },
    async finish(key, owner, result, now) {
      const row = rows.get(key);
      if (row?.owner !== owner || row.leaseUntil <= now || row.expiresAt <= now) return false;
      rows.set(key, { ...row, result });
      return true;
    },
  };
}

export function createChaseEnrichment({
  env, budget, transport, model, tier = 'standard', store = chaseBriefJobStore,
  clock = Date.now, sleep = sleepFor,
}) {
  const inFlight = new Map();
  const enabled = () => {
    const config = readBudgetEnv(env);
    return config.enabled && config.mode === 'live' && config.poolMicros > 0;
  };

  async function dispatch({ key, stormKey, admission, request, facts, check }) {
    const reserved = await budget.reserve({
      ...await (typeof admission === 'function' ? admission() : admission), jobId: key, stormKey, model, tier, kind: 'live',
      inputTokens: Buffer.byteLength(JSON.stringify(request)),
    });
    if (!reserved.admitted) return fallback(reserved.reason);

    let submitted = false;
    let result;
    try {
      const reason = await check();
      if (reason) return fallback(reason);
      const ready = await budget.beginSubmit(key);
      if (!ready.admitted) return fallback(ready.reason);
      submitted = true;
      let blocked;
      try {
        blocked = await check();
      } catch {
        blocked = 'job_unavailable';
      }
      if (blocked) throw new ResponsesFailure(blocked, { confirmedRejected: true });
      result = await createWithRetry(transport, request, async () => {
        const reason = await check();
        if (reason) return reason;
        const retry = await budget.retrySubmit(key);
        return retry.admitted ? null : retry.reason;
      }, sleep);
    } catch (error) {
      if (error instanceof ResponsesFailure && error.confirmedRejected) {
        await budget.finalize(key, { confirmedRejected: true });
      }
      return fallback(error instanceof ResponsesFailure ? error.reason : 'provider_error');
    } finally {
      if (!submitted) await budget.finalize(key, {});
    }

    // Any received result may have consumed tokens, including a refusal or invalid copy.
    const { body, providerRequestId } = result ?? {};
    const settlement = await budget.finalize(key, { usage: usageFrom(body), providerRequestId });
    const phrasing = decode(body, facts);
    if (phrasing.reason) return phrasing;
    return settlement.applied ? phrasing : fallback(settlement.reason ?? 'ledger_unavailable');
  }

  return async function enrich(plan, { stormKey, readActiveStorm, admission, wait = true } = {}) {
    const batchReadable = () => pregenEnabled(env) || (enabled() && env?.CHASE_PREGEN_ENABLED === 'true');
    if (batchReadable() && model && budget && readActiveStorm && !plan.fixture) {
      try {
        const candidate = batchPhrasing(plan, stormKey, model, clock());
        if (candidate && !budget.isKilled()) {
          const cached = await store.read(candidate.key, new Date(clock()));
          if (cached?.result?.choices) {
            const result = validate({ choices: cached.result.choices }, candidate.facts);
            const active = await readActiveStorm(stormKey);
            if (!result.reason && active?.stormRevision === plan.chase.stormRevision &&
                clock() < Math.min(+cached.expiresAt, candidate.expiresAt, Date.parse(active.expiresAt)) &&
                batchReadable() && !budget.isKilled() && await store.markBatchUsed(cached.owner, candidate.key) &&
                batchReadable() && !budget.isKilled() && clock() < +cached.expiresAt) return result;
          }
        }
      } catch {
        return fallback('job_unavailable');
      }
    }
    if (!enabled() || plan.fixture) return fallback('disabled');
    if (!transport || !budget || !model || !readActiveStorm || !stormKey) return fallback('unconfigured');
    const { stormRevision, forecastCheckedAt, freshness, ruleVersion } = plan.chase;
    const facts = selectFacts(plan);
    if (freshness !== 'fresh' || facts.length !== 2) return fallback('stale_evidence');
    const checkedAt = Date.parse(forecastCheckedAt);
    const checkedExpiry = checkedAt + Math.min(DAY_MS, STALE_AFTER_MS);
    if (!(checkedAt <= clock() && checkedExpiry > clock())) return fallback('stale_evidence');
    const key = createHash('sha256').update(JSON.stringify([
      VERSION, catalogVersion, ruleVersion, stormKey, stormRevision, plan.resort.slug,
      'en', model, tier, forecastCheckedAt, plan.chase.dates.start, plan.chase.dates.end, facts,
    ])).digest('hex');

    try {
      if (budget.isKilled()) return fallback('circuit_open');
      const storm = await readActiveStorm(stormKey);
      const check = async (expiresAt = checkedExpiry) => {
        if (!enabled()) return 'disabled';
        if (budget.isKilled()) return 'circuit_open';
        if (clock() >= expiresAt) return 'stale_revision';
        const active = await readActiveStorm(stormKey);
        if (active?.stormRevision !== stormRevision ||
            !(Math.min(expiresAt, Date.parse(active.expiresAt)) > clock())) {
          return 'stale_revision';
        }
        if (!enabled()) return 'disabled';
        return budget.isKilled() ? 'circuit_open' : null;
      };
      if (storm?.stormRevision !== stormRevision || !(Date.parse(storm.expiresAt) > clock())) {
        return fallback('stale_revision');
      }
      if (!enabled()) return fallback('disabled');
      const now = new Date(clock());
      const cached = await store.read(key, now);
      if (cached?.result) {
        const reason = await check(+cached.expiresAt);
        if (reason) return fallback(reason);
        return cached.result.choices ? validate({ choices: cached.result.choices }, facts) :
          fallback(cached.result.reason);
      }
      if (!inFlight.has(key)) {
        const row = {
          owner: randomUUID(),
          leaseUntil: new Date(+now + LEASE_MS),
          expiresAt: new Date(Math.min(checkedExpiry, Date.parse(storm.expiresAt))),
        };
        const work = (async () => {
          if (!await store.claim(key, row, now)) return fallback('pending');
          const reason = await check();
          const checkDispatch = async () => {
            const blocked = await check(+row.expiresAt);
            return blocked ?? (clock() >= +row.leaseUntil ? 'lease_expired' : null);
          };
          const result = reason ? fallback(reason) : await dispatch({
            key, stormKey, admission, request: requestFor(model, facts), facts, check: checkDispatch,
          });
          const late = await check();
          // Write only if the lease still belongs to this worker.
          const publish = late ? fallback(late) : result;
          return await store.finish(key, row.owner, publish, new Date(clock())) ? publish : fallback('lease_expired');
        })().catch(() => fallback('job_unavailable')).finally(() => inFlight.delete(key));
        inFlight.set(key, work);
      }
      if (!wait) return fallback('pending');
      const result = await inFlight.get(key);
      const reason = await check();
      return reason ? fallback(reason) : result;
    } catch {
      return fallback('job_unavailable');
    }
  };
}
