import { createHash, randomBytes } from 'node:crypto';
import { catalog, chaseOriginAirports, passSources } from '../../../data/trips/resorts.v1.js';
import { preferences } from '../../../data/trips/rules.v1.js';

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const airports = new Set([
  ...Object.keys(chaseOriginAirports),
  ...catalog.flatMap(({ facts: { airport } }) => airport.verified ? [airport.value] : []),
]);
const onlyKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));
const sessionDigest = (token) => createHash('sha256').update(token).digest('hex');

export function pilotAirport(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z]{3}$/.test(value)) return null;
  const airport = value.toUpperCase();
  return airports.has(airport) ? airport : null;
}

export async function issueSession(store, now) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now + SESSION_TTL_MS);
  await store.createSession(sessionDigest(token), expiresAt);
  return { token, expiresAt: expiresAt.toISOString(), provisional: true };
}

export async function readSession(store, token, now) {
  if (typeof token !== 'string' || token.length !== 43 || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return null;
  const digest = sessionDigest(token);
  const row = await store.findSession(digest, new Date(now));
  if (!row || !(new Date(row.expiresAt).getTime() > now)) return null;
  return { digest, airport: pilotAirport(row.airport) };
}

function partyRow(row) {
  if (!onlyKeys(row, ['role', 'ageBand', 'sport', 'ability']) ||
      !['adult', 'child'].includes(row.role) || !['ski', 'board'].includes(row.sport) ||
      !preferences.abilities.includes(row.ability) ||
      (row.role === 'child' ? !preferences.ages.includes(row.ageBand) : row.ageBand !== undefined)) return null;
  const { role, ageBand, sport, ability } = row;
  return { role, ...(role === 'child' && { ageBand }), sport, ability };
}

export function validatePreferences(value, provisional) {
  const keys = provisional ? ['airport', 'party'] : ['airport', 'airportConfirmed', 'party', 'passes'];
  if (!onlyKeys(value, keys)) return null;
  const airport = pilotAirport(value.airport);
  if (!airport || (!provisional && value.airportConfirmed !== true)) return null;
  const { party, passes } = value;
  if ((!provisional || party !== undefined) && (!Array.isArray(party) || party.length < 1 ||
      party.length > 20 || !party.every(partyRow))) return null;
  if (passes !== undefined && (!Array.isArray(passes) || passes.length > 5 ||
      !passes.every((pass) => typeof pass === 'string' && (pass === 'none' || Object.hasOwn(passSources, pass))))) return null;
  return {
    airport, ...(provisional ? { provisional: true } : { airportConfirmed: true }),
    ...(party && { party: party.map(partyRow) }), ...(passes && { passes: [...passes] }),
  };
}

export function publicPreferences(value) {
  if (!value) return null;
  const { airport, airportConfirmed, party, passes } = value;
  const projected = Array.isArray(party) ? party.map((row) => {
    const { role, ageBand, sport, ability } = row ?? {};
    return { role, ...(ageBand !== undefined && { ageBand }), sport, ability };
  }) : undefined;
  return validatePreferences({ airport, airportConfirmed, party: projected, passes }, false) ?? {};
}
