import express from 'express';
import { mountChaseVisitor, chaseUnavailable, readChaseBody, sanitizeChaseBody } from './chaseVisitor.routes.js';
import { chaseVisitorStore } from '../models/chaseVisitor.model.js';
import { pilotAirport, readSession } from '../services/trips/chase/visitor.js';
import { mountChaseCrew } from './chaseCrew.routes.js';
import { chaseCrewStore } from '../models/chaseCrew.model.js';
import { body, checkExact, header, matchedData, validationResult } from 'express-validator';
import { catalog, resortSummary, passSources } from '../data/trips/resorts.v1.js';
import { chaseRules, preferences } from '../data/trips/rules.v1.js';
import { clientIp } from '../utils/clientIp.js';
import { createMemoryStore } from '../utils/otpRateLimit.js';
import { assertNoLiveDuffelToken, isSyntheticGuest, MockDuffelStaysAdapter,
  StayError, TestDuffelStaysAdapter } from '../services/trips/duffel.js';
import { publicLodgingLinks } from '../services/trips/lodging.js';
import { readLodgingRows } from '../models/tripLodgingLink.model.js';
import { chaseAffiliateStore } from '../models/chaseAffiliate.model.js';
import { affiliateEnabled, lodgingPlanAction, resolveAffiliateAction } from '../services/trips/chase/affiliate.js';
import { buildChasePlan, enrichChasePlan } from '../services/trips/chase/plan.js';
import { planTrip } from '../services/trips/planner.js';
import { chaseStormStore } from '../models/chaseStorm.model.js';
import { ALERT_REF_PATTERN, STORM_REVISION_PATTERN, resolveStormContext } from '../services/trips/chase/stormContext.js';

const slugs = catalog.map(({ slug }) => slug);
const shortString = (path, max) => body(path).isString().bail().trim().isLength({ min: 1, max });
const integer = (path, min, max) => body(path).custom((value) => Number.isInteger(value) && value >= min && value <= max);
const oneOf = (path, values) => body(path).isString().bail().isIn(values);
const isoDate = (path) => body(path).isString().bail().matches(/^(?:[1-8]\d{3}|9\d{2}[0-8])-\d{2}-\d{2}$/).bail()
  .isISO8601({ strict: true });
const dateRange = (start, end, minimum) => body(end).custom((value, { req }) => {
  const nights = (Date.parse(value) - Date.parse(req.body?.[start])) / 86_400_000;
  return nights >= (minimum ?? (req.body?.origin?.type === 'fly' ? 2 : 0)) && nights <= 31;
});

const planRules = [
  oneOf('resortSlug', slugs).optional(),
  isoDate('stormDate').optional(),
  body('origin').isObject({ strict: true }),
  oneOf('origin.type', ['drive', 'fly']),
  shortString('origin.city', 100).optional(),
  body('origin.airport').optional().isString().bail().matches(/^[A-Za-z]{3}$/).toUpperCase(),
  isoDate('startDate'), isoDate('endDate'), dateRange('startDate', 'endDate'),
  integer('flexDays', 0, 3).optional(),
  body('party').isArray({ min: 1, max: 20 }),
  body('party.*').isObject({ strict: true }),
  oneOf('party.*.role', ['adult', 'child']),
  oneOf('party.*.ageBand', preferences.ages).optional(),
  oneOf('party.*.sport', ['ski', 'board']),
  oneOf('party.*.ability', preferences.abilities),
  body('passes').isArray({ max: 5 }),
  oneOf('passes.*', [...Object.keys(passSources), 'none']),
  oneOf('budget', preferences.budgets),
  oneOf('lodgingStyle', preferences.lodging).optional(),
  body('wants').optional().isArray({ max: preferences.wants.length }),
  oneOf('wants.*', preferences.wants),
];

const chaseKeys = ['schemaVersion', 'alertRef', 'expectedRevision', 'passProducts'];
const productKeys = ['slot', 'family', 'variant', 'season', 'usedDays', 'resortUsedDays', 'reservation'];
const onlyKeys = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
const chasePlanRules = [
  body('chase').optional().isObject({ strict: true }).bail().custom((value) => onlyKeys(value, chaseKeys)),
  integer('chase.schemaVersion', 1, 1),
  shortString('chase.alertRef', 64).bail().matches(ALERT_REF_PATTERN),
  shortString('chase.expectedRevision', 64).optional().bail().matches(STORM_REVISION_PATTERN),
  body('chase.passProducts').optional().isArray({ max: chaseRules.maxPassProducts }).bail().custom((products) => {
    const keys = products.map((item) => JSON.stringify([item?.slot, item?.family, item?.variant, item?.season]));
    return new Set(keys).size === keys.length;
  }),
  body('chase.passProducts.*').if(body('chase.passProducts').isArray()).isObject({ strict: true }).bail().custom((value) => onlyKeys(value, productKeys)),
  body('chase.passProducts.*.slot').if(body('chase.passProducts').isArray()).custom((slot, { req }) =>
    Number.isInteger(slot) && slot >= 0 && slot < req.body.party?.length),
  body('chase.passProducts.*.family').if(body('chase.passProducts').isArray()).isString().bail().isIn(Object.keys(passSources)),
  body('chase.passProducts.*.variant').if(body('chase.passProducts').isArray()).isString().bail().matches(/^[a-z0-9][a-z0-9-]{0,47}$/),
  body('chase.passProducts.*.season').if(body('chase.passProducts').isArray()).isString().bail().matches(/^\d{4}-\d{2}$/),
  integer('chase.passProducts.*.usedDays', 0, 366).optional(),
  integer('chase.passProducts.*.resortUsedDays', 0, 366).optional(),
  oneOf('chase.passProducts.*.reservation', chaseRules.reservationStates).optional(),
];

const chaseContextRules = checkExact([
  shortString('alertRef', 64).optional().bail().matches(ALERT_REF_PATTERN),
  shortString('expectedRevision', 64).optional().bail().matches(STORM_REVISION_PATTERN),
  oneOf('resortSlug', slugs).optional(),
], { locations: ['body'] });

const searchRules = [
  oneOf('resortSlug', slugs),
  isoDate('checkIn'), isoDate('checkOut'), dateRange('checkIn', 'checkOut', 1),
  integer('adults', 1, 12), integer('rooms', 1, 6),
];

function planInput(req) {
  const input = matchedData(req);
  const { type, city, airport } = input.origin;
  // matchedData retains validated parent objects, so explicitly pick child fields.
  input.origin = { type, ...(city && type === 'drive' && { city }), ...(airport && type === 'fly' && { airport }) };
  input.party = input.party.map(({ role, sport, ability, ageBand }) =>
    ({ role, sport, ability, ...(role === 'child' && ageBand && { ageBand }) }));
  return input;
}

function validated(rules, handler) {
  return [...rules, async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        error: 'invalid_input',
        fields: [...new Set(errors.array().map(({ path }) => path || 'dates'))],
      });
    }
    try {
      return await handler(req, res);
    } catch (error) {
      if (error instanceof StayError) {
        const quote = error.quote && quoteResponse(error.quote);
        return res.status(error.status).json({ error: error.code, ...(quote && { quote }) });
      }
      return next(error);
    }
  }];
}

function quoteResponse(quote) {
  return {
    id: quote.id, rateId: quote.rate_id, totalAmount: quote.total_amount, currency: quote.total_currency,
    expiresAt: quote.expires_at, cancellationTimeline: quote.cancellation_timeline,
  };
}

function createTripLimiter(now, limit = 60) {
  const store = createMemoryStore();
  const windowMs = 60_000;
  let resetAt = 0;
  return (req, res, next) => {
    const time = now();
    if (time >= resetAt) {
      store.clear();
      resetAt = time + windowMs;
    }
    const key = clientIp(req);
    const hits = store.count(key, windowMs, time);
    if (hits >= limit || (!hits && store.size >= 5000)) {
      return res.set('Retry-After', String(Math.max(1, Math.ceil((resetAt - time) / 1000))))
        .status(429).json({ error: 'rate_limited' });
    }
    store.hit(key, windowMs, time);
    return next();
  };
}

const crewPlanKeys = ['resortSlug', 'stormDate', 'origin', 'startDate', 'endDate', 'flexDays',
  'party', 'passes', 'budget', 'lodgingStyle', 'wants', 'chase'];

const crewCreateRules = [...planRules, ...chasePlanRules, (req, res, next) => {
  if (!validationResult(req).isEmpty() || !req.body.chase?.expectedRevision ||
      !onlyKeys(req.body, crewPlanKeys) || !onlyKeys(req.body.origin, ['type', 'city', 'airport']) ||
      !req.body.party.every((item) => onlyKeys(item, ['role', 'sport', 'ability', 'ageBand']))) {
    return res.status(400).json({ error: 'invalid_input' });
  }
  return next();
}];

export function mountTripPlanner(app, env, {
  now = Date.now, loadLodging = readLodgingRows, stormStore = chaseStormStore, crewStore = chaseCrewStore,
  affiliateStore = chaseAffiliateStore, visitorStore = chaseVisitorStore, authenticateVisitor, enrichChase, chaseAdmission,
} = {}) {
  assertNoLiveDuffelToken(env);

  async function buildPlan(req, res, withEnrichment = false) {
    const input = planInput(req);
    const token = withEnrichment ? req.get('X-Chase-Session') : undefined;
    if (token !== undefined) {
      const session = await readChaseSession(req);
      if (!session) {
        chaseUnavailable(res);
        return;
      }
      if (input.origin.type === 'fly') {
        const airport = pilotAirport(input.origin.airport ?? session.airport);
        if (!airport) {
          res.status(400).json({ error: 'invalid_input', fields: ['origin.airport'] });
          return;
        }
        input.origin.airport = airport;
      }
    }
    const time = now();
    const generatedAt = new Date(time).toISOString();
    const { alertRef, expectedRevision } = input.chase;
    const result = await resolveStormContext(alertRef, { expectedRevision, resortSlug: input.resortSlug }, {
      store: stormStore, now: () => time, includeDailyWind: true,
    });
    if (result.status === 'revised') {
      res.status(409).json({ error: 'storm_revised', chase: {
        stormRevision: result.context.stormRevision, refresh: '/api/trips/chase/context',
      } });
      return;
    }
    if (result.status !== 'ok') {
      res.status(404).json({ error: 'chase_unavailable' });
      return;
    }
    const plan = buildChasePlan(input, result.context, {
      generatedAt, dailyWind: result.dailyWind, provisional: token !== undefined,
    });
    if (!withEnrichment) return plan;
    // Keep session-specific inputs out of the shared phrasing path.
    const brief = token === undefined ? await enrichChasePlan(plan, {
      env, enrich: enrichChase, wait: false, stormKey: result.context.stormKey,
      readActiveStorm: (key) => stormStore.findLatest(key),
      admission: () => chaseAdmission?.(req),
    }) : plan;
    const action = await lodgingPlanAction(brief, { env, store: affiliateStore, now });
    if (action) return { ...brief, chase: { ...brief.chase, actions: [...brief.chase.actions, action] } };
    return brief;
  }

  async function readChaseSession(req) {
    if (req.get('Authorization')) return null;
    try {
      return await readSession(visitorStore, req.get('X-Chase-Session'), now());
    } catch {
      return null;
    }
  }

  mountChaseCrew(app, env, {
    now, store: crewStore, createRules: crewCreateRules, buildPlan, limiter: createTripLimiter,
  });
  if (env.TRIP_PLANNER_ENABLED !== 'true') return;

  const denyAffiliate = (_req, res) => res.status(404).end();
  app.get('/api/trips/chase/out/:action', (req, res, next) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
    if (!affiliateEnabled(env) || (req.params.action.startsWith('l.') && env.LODGING_LINKS_LIVE !== 'true') ||
        req.method !== 'GET' || req.get('Sec-Fetch-User') !== '?1' ||
        req.get('Sec-Fetch-Mode') !== 'navigate' || req.get('Sec-Fetch-Dest') !== 'document' ||
        req.get('Sec-Fetch-Site') !== 'same-origin' || req.get('Purpose') || req.get('Sec-Purpose')) {
      return denyAffiliate(req, res);
    }
    return next();
  }, createTripLimiter(now), async (req, res) => {
    try {
      const location = await resolveAffiliateAction(req.params.action, { env, store: affiliateStore, now });
      if (location) return res.status(302).set('Location', location).end();
    } catch {
      // Keep partner details out of errors and fail closed when attribution storage is unavailable.
    }
    return denyAffiliate(req, res);
  });

  const mode = env.DUFFEL_MODE;
  const adapter = mode === 'mock' ? new MockDuffelStaysAdapter({ now }) :
    mode === 'test' ? new TestDuffelStaysAdapter(env) : null;
  const live = env.LODGING_LINKS_LIVE === 'true';
  const getRows = async () => {
    try {
      return await loadLodging(live);
    } catch {
      // Keep signed-out plans available when Mongo cannot read approvals.
      return [];
    }
  };
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const chaseEnabled = env.CHASE_ENGINE_ENABLED === 'true';
  if (chaseEnabled) {
    mountChaseVisitor(router, {
      store: visitorStore, now, limiter: createTripLimiter, authenticate: authenticateVisitor,
    });
    router.post('/chase/context', createTripLimiter(now, 30), readChaseBody, sanitizeChaseBody,
      validated([chaseContextRules], async (req, res) => {
        if (!req.body || Array.isArray(req.body) || typeof req.body !== 'object' || Object.keys(req.query).length) {
          return res.status(400).json({ error: 'invalid_input', fields: ['body'] });
        }
        const provisional = req.get('X-Chase-Session') !== undefined;
        if (provisional && !await readChaseSession(req)) return res.json({ status: 'fallback' });
        const { alertRef, expectedRevision, resortSlug } = matchedData(req);
        const result = await resolveStormContext(alertRef, { expectedRevision, resortSlug }, { store: stormStore, now })
          .catch(() => ({ status: 'fallback' }));
        if (provisional && result.context) result.context = { ...result.context, provisional: true };
        if (provisional && result.options) result.options = result.options.map((option) => ({ ...option, provisional: true }));
        return res.json(result);
      }));
  }
  router.use('/chase', (_req, res) => chaseUnavailable(res));
  router.use(express.json());
  router.use(createTripLimiter(now));

  router.get('/resorts', (_req, res) => res.json({ resorts: catalog.map(resortSummary) }));
  router.get('/lodging-links', validated([], async (_req, res) => res.json({ links: publicLodgingLinks(await getRows(), live) })));
  router.post('/plan', (req, _res, next) => {
    return Object.hasOwn(req.body ?? {}, 'chase') ? next('route') : next();
  }, validated(planRules, async (req, res) => res.json({
    plan: planTrip(planInput(req), {
      generatedAt: new Date(now()).toISOString(), lodgingLinks: await getRows(), lodgingLinksLive: live,
      staySearchAvailable: mode === 'mock',
    }),
  })));
  router.post('/plan', (_req, res, next) => {
    if (!chaseEnabled) return res.status(404).json({ error: 'chase_unavailable' });
    return next();
  }, validated([...planRules, ...chasePlanRules], async (req, res) => {
    const plan = await buildPlan(req, res, true);
    if (plan) return res.json({ plan });
  }));

  if (adapter) {
    router.post('/stays/search', validated(searchRules, (req, res) => {
      const input = matchedData(req);
      const { facts } = catalog.find(({ slug }) => slug === input.resortSlug);
      const searchResults = adapter.search({ ...input, coordinates: facts.coordinates.value, radiusKm: 8 });
      const results = searchResults.flatMap((result) => result.rates.map((rate) => ({
        id: result.id, rateId: rate.id, name: result.accommodation.name,
      })));
      return res.json({ results, mode });
    }));
    router.post('/stays/quote', validated([shortString('rateId', 100)], (req, res) => {
      return res.json({ quote: quoteResponse(adapter.quote(matchedData(req).rateId)) });
    }));
    router.post('/stays/book', validated([
      shortString('quoteId', 100),
      body('confirm').custom((value) => value === true),
      body('guest').isObject({ strict: true }).bail().custom(isSyntheticGuest),
      header('idempotency-key').optional().isString().bail().matches(/^[A-Za-z0-9_-]{1,100}$/),
    ], (req, res) => {
      const { quoteId, confirm, guest, 'idempotency-key': idempotencyKey } = matchedData(req);
      const booking = adapter.book({ quoteId, confirm, guest, idempotencyKey });
      return res.json({ booking: { id: booking.id, status: booking.status }, mode });
    }));
  }

  app.use('/api/trips', router);
}
