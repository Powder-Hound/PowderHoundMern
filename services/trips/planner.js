import { createHash } from 'node:crypto';
import { catalog, resortSummary, passSources, season } from '../../data/trips/resorts.v1.js';
import { localOrigins, rules } from '../../data/trips/rules.v1.js';
import { copy } from './copy.js';
import { publicLodgingLinks } from './lodging.js';

const dayMs = 86_400_000;
const bulletin = (label, sourceUrl) => ({ label, sourceUrl });
const link = (label, url, kind) => ({ label, url, kind, compensated: false, sourceUrl: url });
const factLink = (fact, kind) => fact?.verified ? [link(fact.value, fact.sourceUrl, kind)] : [];
const addDays = (date, delta) => new Date(Date.parse(date) + delta * dayMs).toISOString().slice(0, 10);
const seasonFor = (date) => {
  const [year, month] = date.split('-').map(Number);
  const start = month >= 7 ? year : year - 1;
  return `${start}-${String(start + 1).slice(-2)}`;
};

export function passFit(resort, passes, dates) {
  const direct = resort.facts.name.sourceUrl;
  const families = Object.keys(passSources).filter((pass) => passes.includes(pass));
  if (!families.length) return { status: 'not-covered', note: copy.passAbsent, sourceUrl: direct };
  const first = families[0];
  if (dates.some((date) => seasonFor(date) !== season)) {
    return { status: 'check', note: copy.seasonUnknown, sourceUrl: passSources[first] };
  }
  const match = families.find((pass) => resort.passes[pass]?.verified && resort.passes[pass].value);
  // The request only identifies a pass family. Exact product and remaining days are unknown.
  if (match) return { status: 'limited', note: copy.passVariant, sourceUrl: passSources[match] };
  const unknown = families.find((pass) => !resort.passes[pass]?.verified);
  if (unknown) return { status: 'check', note: copy.passUnknown, sourceUrl: passSources[unknown] };
  return { status: 'not-covered', note: copy.passAbsent, sourceUrl: passSources[first] };
}

export function chooseDates(request) {
  const { startDate, endDate, stormDate, flexDays = 0 } = request;
  const startOffset = request.origin.type === 'fly' ? 1 : 0;
  const endOffset = endDate !== startDate || startOffset ? -1 : 0;
  const firstSki = addDays(startDate, startOffset);
  const lastSki = addDays(endDate, endOffset);
  let shift = 0;
  if (stormDate && firstSki <= lastSki) {
    const boundary = stormDate < firstSki ? firstSki : stormDate > lastSki ? lastSki : stormDate;
    const days = (Date.parse(stormDate) - Date.parse(boundary)) / dayMs;
    if (Math.abs(days) <= flexDays) shift = days;
  }
  const start = addDays(startDate, shift);
  const end = addDays(endDate, shift);
  const powderDay = stormDate && stormDate >= addDays(firstSki, shift) && stormDate <= addDays(lastSki, shift)
    ? stormDate : undefined;
  return { start, end, ...(powderDay && { powderDay }), holdLabel: copy.hold(powderDay ?? start) };
}

export function scoreResort(resort, request, dates, roadStatus) {
  const facts = resort.facts;
  const fit = passFit(resort, request.passes, [dates.start, dates.end]);
  const closedRoad = roadStatus === 'closed';
  const closedResort = facts.operatingDates.verified &&
    (dates.start < facts.operatingDates.value.start || dates.end > facts.operatingDates.value.end);
  const incompatible = facts.snowboard.verified && !facts.snowboard.value &&
    request.party.some((person) => person.sport === 'board');
  const fly = request.origin.type === 'fly';
  const airport = facts.airport?.verified && facts.airport.value;
  const sameAirport = Boolean(airport && request.origin.airport === airport);
  const ownRegion = localOrigins[request.origin.city?.trim().toLowerCase()] === facts.state.value;
  const children = request.party.filter((person) => person.role === 'child');
  const terrain = request.party.filter((person) => facts.terrain.verified &&
    facts.terrain.value.includes(person.ability)).length / request.party.length;
  const childLessons = children.length && facts.lessonBands.verified &&
    children.every((person) => facts.lessonBands.value.includes(person.ageBand));
  const lodgingFit = facts.lodgingStyles.verified && facts.lodgingStyles.value.includes(request.lodgingStyle);
  const operatorFit = (request.wants ?? []).some((want) =>
    ['guide', 'cat', 'heli'].includes(want) && facts[want]?.verified);
  const stormFit = dates.powderDay && (!request.resortSlug || request.resortSlug === resort.slug);
  const score = rules.terrain * terrain + (childLessons ? rules.childLessons : 0) +
    (stormFit ? rules.storm : 0) + (fly ? (airport ? rules.access : 0) : (ownRegion ? rules.access : rules.access / 2)) +
    rules.pass[fit.status] + (request.flexDays ? rules.flex * request.flexDays / 3 : 0) +
    (lodgingFit ? rules.lodging : 0) + (request.budget === 'lean' && !fly && ownRegion ? rules.leanDrive : 0) +
    (request.budget === 'high' && operatorFit ? rules.highOperator : 0);
  return {
    resort, fit, score, closedRoad, closedResort, incompatible, childLessons, lodgingFit, ownRegion,
    feasible: !closedRoad && !closedResort && !incompatible && (!fly || Boolean(airport && !sameAirport)),
  };
}

function travelFor(request, facts, dates) {
  const { origin } = request;
  const name = facts.name.value;
  const links = [...factLink(facts.road, 'road'), ...factLink(facts.transit, 'transit')];
  const legs = [];
  if (origin.type === 'drive') {
    legs.push({ mode: 'drive', from: origin.city ?? copy.driveOrigin, to: name, label: copy.road, date: dates.start });
    legs.push({ mode: 'drive', from: name, to: origin.city ?? copy.driveOrigin, label: copy.road, date: dates.end });
  } else if (facts.airport?.verified) {
    const airport = facts.airport.value;
    if (origin.airport !== airport) {
      const from = origin.airport;
      const departure = from ? ` from ${from}` : '';
      const query = new URLSearchParams({ q: `Flights${departure} to ${airport} departing ${dates.start} returning ${dates.end}` });
      links.push(
        { ...link('Google Flights', `https://www.google.com/travel/flights?${query}`, 'flight'), commissionNote: copy.noCommission },
        { ...link('Kiwi.com', `https://www.kiwi.com/en/search/results/${from?.toLowerCase() ?? 'anywhere'}/${airport.toLowerCase()}/${dates.start}/${dates.end}`, 'flight'), commissionNote: copy.noCommission },
      );
      if (from) legs.push({ mode: 'fly', from, to: airport, label: copy.flightOutbound, date: dates.start });
    }
    legs.push({ mode: 'transfer', from: airport, to: name, label: copy.transferOutbound, date: dates.start });
    legs.push({ mode: 'transfer', from: name, to: airport, label: copy.transferReturn, date: dates.end });
    if (origin.airport && origin.airport !== airport) {
      legs.push({ mode: 'fly', from: airport, to: origin.airport, label: copy.flightReturn, date: dates.end });
    }
  }
  return {
    mode: origin.type, links,
    legs: legs.map(({ label, ...leg }) => ({ ...leg, note: label })),
  };
}

function itinerary(dates, mode, blocked) {
  const days = [];
  const span = (Date.parse(dates.end) - Date.parse(dates.start)) / dayMs;
  for (let offset = 0; offset <= span; offset++) {
    const date = addDays(dates.start, offset);
    const dayTrip = dates.start === dates.end && mode === 'drive';
    const driveAndSki = mode === 'drive' && addDays(dates.start, 1) === dates.end;
    const title = dayTrip ? copy.dayTrip : date === dates.end ? copy.departure :
      date === dates.start && dates.powderDay !== date && !driveAndSki ? copy.arrival : copy.ride;
    const notes = blocked ? [blocked] : date === dates.powderDay ? [copy.powder] : [];
    days.push({ date, title: blocked ? copy.blocked : title, notes });
  }
  return days;
}

export function planTrip(request, {
  generatedAt, fixture = false, lodgingLinks = [], lodgingLinksLive = false, staySearchAvailable = false, roadStatuses = {},
} = {}) {
  const dates = chooseDates(request);
  const ranked = catalog.map((resort) => scoreResort(resort, request, dates, roadStatuses[resort.slug]))
    .sort((a, b) => Number(b.feasible) - Number(a.feasible) || b.score - a.score ||
      a.resort.slug.localeCompare(b.resort.slug, 'en'));
  const selected = request.resortSlug ? ranked.find(({ resort }) => resort.slug === request.resortSlug) : ranked[0];
  const { resort, fit, feasible, incompatible, closedRoad, closedResort, childLessons, lodgingFit, ownRegion } = selected;
  const { slug, facts } = resort;
  const direct = facts.name.sourceUrl;
  const alternatives = ranked.filter((row) => row.feasible && row.resort.slug !== slug).slice(0, 2)
    .map((row) => resortSummary(row.resort));
  const lodgingRow = publicLodgingLinks(lodgingLinks, lodgingLinksLive && !fixture).find((row) => row.resortSlug === slug);
  const overnight = dates.start < dates.end;
  const lodging = {
    style: request.lodgingStyle ?? 'no-preference', placeholder: true,
    staySearchAvailable: staySearchAvailable && overnight && feasible,
  };
  if (lodgingRow?.status === 'approved' && lodgingRow.url && overnight && feasible) {
    lodging.placeholder = false;
    lodging.link = { label: copy.lodgingAction, url: lodgingRow.url, kind: 'lodging', compensated: true };
    lodging.disclosure = copy.commission;
  } else {
    lodging.label = overnight ? copy.lodging : copy.dayOnly;
  }

  const wants = request.wants ?? [];
  const lessons = wants.includes('lessons') || request.party.some(({ role, ability }) => role === 'child' || ability === 'beginner');
  const operatorWants = wants.filter((want) => ['guide', 'cat', 'heli'].includes(want));
  const guides = operatorWants.flatMap((want) => factLink(facts[want], 'operator'));
  const blocked = closedRoad ? copy.closedRoad : closedResort ? copy.closedResort :
    incompatible ? copy.unsupportedParty : !feasible ? copy.airport : undefined;
  const travel = travelFor(request, facts, dates);
  if (!feasible) {
    travel.legs = [];
    travel.links = travel.links.filter(({ kind }) => kind !== 'flight');
  }

  const checks = [
    bulletin(closedRoad ? copy.closedRoad : copy.road, facts.road.sourceUrl),
    bulletin(closedResort ? copy.closedResort : copy.lifts, facts.trailMap.sourceUrl),
    bulletin(fit.note, fit.sourceUrl),
  ];
  if (incompatible || !facts.terrain.verified) checks.push(bulletin(copy.unsupportedParty, facts.trailMap.sourceUrl));
  if (lessons) checks.push(bulletin(copy.lessons, facts.lessons.sourceUrl));
  if (wants.includes('rentals')) checks.push(bulletin(copy.rentals, facts.rentals.sourceUrl));
  if (dates.powderDay) checks.push(bulletin(copy.powder, direct));
  if (request.origin.type === 'fly') {
    const flightReady = feasible && Boolean(request.origin.airport);
    checks.push(bulletin(flightReady ? copy.flyDates : copy.airport, facts.airport?.sourceUrl ?? direct));
  }
  if (operatorWants.length) {
    for (const guide of guides) checks.push(bulletin(copy.operator, guide.sourceUrl));
    if (guides.length !== operatorWants.length) checks.push(bulletin(copy.operatorUnknown, direct));
    checks.push({ ...bulletin(copy.checkAvalanche(facts.avalanche.value), facts.avalanche.sourceUrl), kind: 'avalanche' });
  }

  const why = [];
  if (ownRegion && feasible && request.origin.type === 'drive') why.push(copy.startingState(facts.name.value));
  if (facts.airport?.verified && feasible && request.origin.type === 'fly') why.push(copy.airportListed(facts.airport.value));
  if (childLessons) why.push(copy.lessonFit);
  if (lodgingFit) why.push(copy.lodgingFit);
  if (!why.length) why.push(blocked ?? fit.note);
  const id = createHash('sha256').update(JSON.stringify({ slug, request, dates }, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  })).digest('hex').slice(0, 24);

  return {
    id, resort: resortSummary(resort), alternatives, why, passFit: fit, dates,
    days: itinerary(dates, request.origin.type, blocked), travel, lodging,
    onMountain: {
      tickets: [link(copy.liftTickets, direct, 'resort')],
      lessons: lessons ? factLink(facts.lessons, 'resort') : [],
      rentals: wants.includes('rentals') ? factLink(facts.rentals, 'resort') : [],
      guides,
    },
    apres: wants.includes('apres') ? factLink(facts.dining, 'resort') : [],
    checks, disclosures: [copy.cost, ...(lodging.disclosure ? [lodging.disclosure] : [])],
    generatedAt, fixture,
  };
}
