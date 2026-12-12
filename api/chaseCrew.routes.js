import express from 'express';
import { CREW_CREDENTIAL, CREW_OPTION, CREW_VOTES, createCrewService } from '../services/trips/chase/crew.js';

const isCredential = (value) => typeof value === 'string' && value.length === 43 && CREW_CREDENTIAL.test(value);
const missing = (res) => res.status(404).json({ error: 'crew_unavailable' });
const invalid = (res) => res.status(400).json({ error: 'invalid_input' });
const post = (handler) => async (req, res) => {
  try {
    return await handler(req, res);
  } catch {
    // Keep internal errors and submitted data out of crew responses.
    return res.status(503).json({ error: 'crew_unavailable' });
  }
};

const allowedBody = (body, keys) => body && typeof body === 'object' && !Array.isArray(body) &&
  Object.keys(body).length === keys.length && keys.every((key) => Object.hasOwn(body, key));

export function mountChaseCrew(app, env, { now, store, createRules, buildPlan, limiter }) {
  const router = express.Router();
  const crew = createCrewService({ store, now });
  router.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, noarchive',
    });
    if (env.TRIP_PLANNER_ENABLED !== 'true' || env.CHASE_ENGINE_ENABLED !== 'true' ||
        env.CHASE_SHARE_LINKS_ENABLED !== 'true') return missing(res);
    return next();
  });
  const readBody = (parse) => (req, res, next) => {
    if (Object.keys(req.query).length || !req.is('application/json')) return invalid(res);
    return parse(req, res, (error) => {
      if (error?.status === 413) return res.status(413).json({ error: 'invalid_input' });
      if (error || !req.body || Array.isArray(req.body)) return invalid(res);
      return next();
    });
  };

  const readAction = readBody(express.json({ limit: '4kb', inflate: false }));
  const readPlan = readBody(express.json({ limit: '16kb', inflate: false }));
  router.post('/create', limiter(now, 10), readPlan, ...createRules, post(async (req, res) => {
    const plan = await buildPlan(req, res);
    if (plan) return res.status(201).json(await crew.create(plan));
  }));
  router.post('/resolve', limiter(now, 60), readAction, post(async ({ body }, res) => {
    if (!allowedBody(body, ['token']) || !isCredential(body.token)) return missing(res);
    const result = await crew.resolve(body.token);
    return result ? res.json(result) : missing(res);
  }));
  router.post('/rsvp', limiter(now, 30), readAction, post(async ({ body }, res) => {
    if (!allowedBody(body, ['token', 'voterKey', 'optionId', 'vote', 'adult']) ||
        !isCredential(body.voterKey) || body.optionId !== CREW_OPTION ||
        !CREW_VOTES.includes(body.vote) || body.adult !== true) return invalid(res);
    if (!isCredential(body.token)) return missing(res);
    const result = await crew.rsvp(body);
    return result ? res.json(result) : missing(res);
  }));
  router.post('/revoke', limiter(now, 10), readAction, post(async (req, res) => {
    const authorization = req.get('Authorization');
    const ownerKey = authorization?.startsWith('Bearer ') && authorization.slice(7);
    if (!allowedBody(req.body, ['shareId']) || !isCredential(req.body.shareId) || !isCredential(ownerKey)) {
      return missing(res);
    }
    return await crew.revoke({ shareId: req.body.shareId, ownerKey }) ? res.json({ revoked: true }) : missing(res);
  }));
  router.use((_req, res) => missing(res));
  app.use('/api/trips/chase/crew', router);
}
