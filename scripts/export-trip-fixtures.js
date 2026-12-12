import { argv } from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { catalog, resortSummary } from '../data/trips/resorts.v1.js';
import { publicLodgingLinks } from '../services/trips/lodging.js';
import { buildChasePlan } from '../services/trips/chase/plan.js';
import { planTrip } from '../services/trips/planner.js';

const output = argv[2] ? pathToFileURL(resolve(argv[2]) + '/') :
  new URL('../../../shared-fixtures/', import.meta.url);
const generatedAt = '2026-12-03T00:00:00.000Z';
const adult = (ability) => ({ role: 'adult', sport: 'ski', ability });
const child = { role: 'child', ageBand: '6-12', sport: 'ski', ability: 'beginner' };
const dates = { startDate: '2027-01-14', endDate: '2027-01-16', stormDate: '2027-01-15' };
const flyDates = { ...dates, endDate: '2027-01-17' };
const scenarios = {
  'snowbird-drive': {
    ...dates, startDate: dates.stormDate, endDate: dates.stormDate, resortSlug: 'snowbird', origin: { type: 'drive', city: 'Salt Lake City' },
    party: [adult('intermediate'), adult('advanced')], passes: ['ikon'], budget: 'mid',
    wants: ['rentals', 'guide'],
  },
  'breckenridge-drive': {
    ...dates, resortSlug: 'breckenridge', origin: { type: 'drive', city: 'Denver' },
    party: [adult('intermediate'), adult('beginner'), child, child], passes: ['epic'], budget: 'mid',
    wants: ['lessons', 'rentals'],
  },
  'jackson-hole-fly': {
    ...flyDates, resortSlug: 'jackson-hole', origin: { type: 'fly', airport: 'JFK' },
    party: [adult('advanced'), adult('advanced')], passes: ['ikon'], budget: 'high',
    lodgingStyle: 'walk-to-lift', wants: ['guide', 'cat'],
  },
  'snowbird-fly': {
    ...flyDates, resortSlug: 'snowbird', origin: { type: 'fly', airport: 'JFK' },
    party: [adult('intermediate'), adult('advanced')], passes: ['ikon'], budget: 'mid',
    lodgingStyle: 'walk-to-lift', wants: ['rentals'],
  },
  'palisades-tahoe-fly': {
    ...flyDates, resortSlug: 'palisades-tahoe', origin: { type: 'fly', airport: 'LAX' },
    party: [adult('intermediate')], passes: ['ikon'], budget: 'mid',
    lodgingStyle: 'shuttle-ok', wants: ['rentals'],
  },
};

await mkdir(output, { recursive: true });
const payloads = {
  'scenario-requests': scenarios,
  resorts: { resorts: catalog.map(resortSummary) },
  'lodging-links': { links: publicLodgingLinks() },
};
for (const [file, request] of Object.entries(scenarios)) {
  payloads[file] = { plan: planTrip(request, { generatedAt, fixture: true, staySearchAvailable: true }) };
}
const chaseTime = '2027-01-14T18:00:00.000Z';
const context = {
  resortSlug: 'snowbird', stormRevision: '1'.repeat(64), timezone: 'America/Denver',
  targetDates: { start: '2027-01-15', end: '2027-01-17', peak: '2027-01-17' },
  forecastIssuedAt: '2027-01-14T17:00:00.000Z', forecastCheckedAt: chaseTime, freshness: 'fresh',
};
const chaseRequest = {
  ...scenarios['snowbird-fly'], stormDate: undefined, flexDays: 1,
  chase: { schemaVersion: 1, alertRef: 'synthetic_fixture_alert_ref' },
};
payloads['chase-cases'] = Object.fromEntries([
  ['shifted-dates', chaseRequest],
  ['unknown-airport', { ...chaseRequest, origin: { type: 'fly', airport: 'ZZZ' } }],
].map(([name, request]) => [name, {
  request, context, plan: buildChasePlan(request, context, { generatedAt: chaseTime, fixture: true }),
}]));

await Promise.all(Object.entries(payloads).map(([file, body]) =>
  writeFile(new URL(`${file}.json`, output), `${JSON.stringify(body, null, 2)}\n`),
));
