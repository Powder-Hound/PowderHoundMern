import express from 'express';
import mongoose from 'mongoose';
import { verifyToken } from '../middleware/authMiddleware.js';
import { issueSession, publicPreferences, readSession, validatePreferences } from '../services/trips/chase/visitor.js';

export const chaseUnavailable = (res) => res.status(404).json({ error: 'chase_unavailable' });
const invalid = (res) => res.status(400).json({ error: 'invalid_input' });

export const readChaseBody = express.json({ limit: '4kb', inflate: false });
// eslint-disable-next-line no-unused-vars -- Express recognizes error middleware by its four arguments.
export function sanitizeChaseBody(error, _req, res, _next) {
  return res.status(error.status === 413 ? 413 : 400).json({ error: 'invalid_input' });
}

export function mountChaseVisitor(router, { store, now, limiter, authenticate = verifyToken }) {
  const handle = (fn) => async (req, res) => {
    try {
      if (Object.keys(req.query).length) return invalid(res);
      return await fn(req, res);
    } catch {
      return res.status(503).json({ error: 'chase_unavailable' });
    }
  };

  router.post('/chase/session', limiter(now, 5), readChaseBody, sanitizeChaseBody, handle(async (req, res) => {
    if (req.get('Authorization') || req.get('X-Chase-Session') ||
        (req.body && (Array.isArray(req.body) || Object.keys(req.body).length)) ||
        (req.is('*/*') !== null && !req.is('application/json'))) return invalid(res);
    return res.status(201).json(await issueSession(store, now()));
  }));

  const identify = (req, res, next) => {
    if (req.get('X-Chase-Session') !== undefined) {
      return req.get('Authorization') ? invalid(res) : next();
    }
    const authorization = req.get('Authorization');
    if (!authorization || authorization.length > 4096) return chaseUnavailable(res);
    return authenticate(req, res, next);
  };

  const preferences = (update) => handle(async (req, res) => {
    if (req.userID) {
      if (!mongoose.isObjectIdOrHexString(req.userID)) return chaseUnavailable(res);
      if (!update) {
        const saved = publicPreferences(await store.findPreferences(req.userID));
        return saved ? res.json({ tripPreferences: saved }) : chaseUnavailable(res);
      }
      const saved = validatePreferences(req.body, false);
      if (!saved) return invalid(res);
      return await store.updatePreferences(req.userID, saved)
        ? res.json({ tripPreferences: saved }) : chaseUnavailable(res);
    }

    const session = await readSession(store, req.get('X-Chase-Session'), now());
    if (!session) return chaseUnavailable(res);
    if (!update) return res.json({
      tripPreferences: { ...(session.airport && { airport: session.airport }), provisional: true },
    });
    const saved = validatePreferences(req.body, true);
    if (!saved) return invalid(res);
    return await store.updateSession(session.digest, new Date(now()), saved.airport)
      ? res.json({ tripPreferences: saved }) : chaseUnavailable(res);
  });

  router.get('/chase/preferences', limiter(now), identify, preferences(false));
  router.put('/chase/preferences', limiter(now), identify, readChaseBody, sanitizeChaseBody, preferences(true));
}
