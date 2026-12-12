import { catalog, chaseOriginAirports, chaseResortEvidence, passSources } from '../../../data/trips/resorts.v1.js';
import { chaseRules } from '../../../data/trips/rules.v1.js';
import { chaseCopy, copy } from '../copy.js';
import { chooseDates, isSkiDay, planTrip } from '../planner.js';
import { readBudgetEnv } from './budget.js';

const gateways = catalog.flatMap(({ facts }) => facts.airport.verified ? [facts.airport] : []);
const includesDate = (date, start, end) => (!start || date >= start) && (!end || date <= end);

function collectEvidence(generatedAt) {
  const entries = new Map();
  const time = Date.parse(generatedAt);
  return {
    use(id, fact, date, season) {
      const verified = Date.parse(fact?.verifiedAt);
      if (!fact?.verified || !fact.sourceUrl?.startsWith('https://') ||
          !(verified <= time) || (fact.expiresAt != null && !(Date.parse(fact.expiresAt) > time)) ||
          (fact.season && fact.season !== season) || !includesDate(date, fact.startDate, fact.endDate)) return [];
      entries.set(id, { id, sourceUrl: fact.sourceUrl, verifiedAt: fact.verifiedAt, state: 'verified',
        season: fact.season ?? null, startDate: fact.startDate ?? null, endDate: fact.endDate ?? null,
        expiresAt: fact.expiresAt ?? null, value: fact.value });
      return [id];
    },
    entries,
  };
}

function matchPasses(products, days, passRules, use, blocked) {
  return products.flatMap(({ slot, family, variant, season, usedDays, resortUsedDays, reservation }) => {
    let allocated = 0;
    let conditional = 0;
    return days.map((date) => {
      const base = {
        slot, family, variant, season, date, status: 'check', restriction: 'unknown',
        reservation: 'check', sharedDays: 'check', evidenceIds: [],
        sourceUrl: passSources[family], note: chaseCopy.pass,
      };
      const rule = passRules.find((entry) => entry.value.family === family &&
        entry.value.variant === variant && entry.season === season && includesDate(date, entry.startDate, entry.endDate));
      if (!rule?.startDate || !rule.endDate) return base;
      const evidenceIds = use(rule.id, rule, date, season);
      if (!evidenceIds.length) return base;
      const { blackoutDates, sharedLimit, resortLimit, reservationRequired, included } = rule.value;
      const restricted = blackoutDates?.includes(date);
      const sharedKnown = sharedLimit === null || (Number.isInteger(sharedLimit) && usedDays !== undefined);
      const resortKnown = resortLimit === null || (Number.isInteger(resortLimit) &&
        (sharedLimit === null ? usedDays !== undefined : resortUsedDays !== undefined));
      const poolLeft = sharedLimit === null ? null : sharedKnown ? Math.max(0, sharedLimit - usedDays - allocated) : undefined;
      const resortLeft = resortLimit === null ? null : resortKnown ?
        Math.max(0, resortLimit - (sharedLimit === null ? usedDays : resortUsedDays) - allocated) : undefined;
      const exhausted = poolLeft === 0 || resortLeft === 0;
      const reservationOK = reservationRequired === false || (reservationRequired === true && reservation === 'confirmed');
      const unavailable = restricted || included === false || exhausted ||
        (reservationRequired === true && reservation === 'missing');
      const covered = included === true && Array.isArray(blackoutDates) &&
        sharedKnown && resortKnown && reservationOK && !blocked.has(date) &&
        (poolLeft === null || poolLeft > conditional) && (resortLeft === null || resortLeft > conditional);
      const status = unavailable ? 'uncovered' : covered ? 'covered' : 'check';
      if (status === 'covered') allocated += 1;
      // A conditional earlier visit may consume entitlement, so later days cannot assume it was skipped.
      if (status === 'check' && !blocked.has(date) && sharedKnown && resortKnown) conditional += 1;
      return {
        ...base, evidenceIds, status, sourceUrl: rule.sourceUrl,
        restriction: restricted ? 'blackout' : Array.isArray(blackoutDates) ? 'none' : 'unknown',
        reservation: reservationRequired === false ? 'not-required' : reservationOK ? 'confirmed' :
          reservationRequired === true && reservation === 'missing' ? 'missing' : 'check',
        sharedDays: poolLeft === undefined ? 'check' : poolLeft === null ? 'not-applicable' : { remaining: poolLeft },
      };
    });
  });
}

function terrainFor(date, context, facts, sectors, dailyWind, closure, use) {
  const ops = use('operations', facts.liftStatus, date);
  const avalanche = use('avalanche-center', facts.avalanche, date);
  const wind = context.freshness === 'fresh' && dailyWind.find((row) => row.date === date &&
    Number.isFinite(row.windKph) && Number.isFinite(row.gustKph) && Number.isFinite(row.windDir) &&
    row.windKph >= 0 && row.gustKph >= 0 && row.windDir >= 0 && row.windDir <= 360);
  const windIds = wind ? use(`daily-wind-${date}`, {
    verified: true, verifiedAt: context.forecastCheckedAt,
    sourceUrl: 'https://www.visualcrossing.com/weather-data',
    value: { windKph: wind.windKph, gustKph: wind.gustKph, windDir: wind.windDir },
    startDate: date, endDate: date,
  }, date) : [];
  const named = sectors.flatMap((sector) => {
    const ids = use(sector.id, sector, date);
    return ids.length ? [{ ...sector.value, ids }] : [];
  });
  return (named.length ? named : [{ name: facts.name.value, ids: [] }]).map((sector) => {
    const closureIds = [...closure(date), ...closure(date, sector.name)];
    const exposure = sector.exposure;
    const pointMatches = exposure?.point && ['lat', 'lon', 'elevM'].every((key) =>
      Number.isFinite(exposure.point[key]) && exposure.point[key] === wind?.point?.[key]);
    const exposed = !closureIds.length && windIds.length && pointMatches && Number.isFinite(sector.aspect) &&
      Array.isArray(exposure.directions) && exposure.directions.includes(wind.windDir % 360) &&
      Number.isFinite(exposure.gustKph) && wind.gustKph >= exposure.gustKph;
    return {
      name: sector.name, ...(sector.aspect !== undefined && { aspect: sector.aspect }), date,
      status: exposed ? 'wind-exposure' : 'check',
      blocked: Boolean(closureIds.length),
      operationsUrl: ops.length ? facts.liftStatus.sourceUrl : facts.name.sourceUrl,
      avalancheCenterUrl: avalanche.length ? facts.avalanche.sourceUrl : null,
      evidenceIds: [...sector.ids, ...ops, ...avalanche, ...windIds, ...closureIds],
      ...(windIds.length > 0 && { dailyWind: { windKph: wind.windKph, gustKph: wind.gustKph, windDir: wind.windDir } }),
      note: closureIds.length ? chaseCopy.closure : exposed ? chaseCopy.wind : chaseCopy.terrain,
    };
  });
}

export function buildChasePlan(request, context, {
  generatedAt, fixture = false, provisional = false, dailyWind = [], evidence = chaseResortEvidence[context.resortSlug] ?? {},
}) {
  const { chase, ...baseRequest } = request;
  const { facts } = catalog.find(({ slug }) => slug === context.resortSlug);
  const { use, entries } = collectEvidence(generatedAt);
  const { closures = [], sectors = [], passRules = [], lodgingAccess = [], transfer } = evidence;
  const fly = request.origin.type === 'fly';
  const input = {
    ...baseRequest, resortSlug: context.resortSlug,
    stormDate: request.stormDate ?? context.targetDates.peak ?? context.targetDates.start,
  };
  const dates = chooseDates(input);
  const closure = (date, sector) => closures.flatMap((fact) =>
    fact.value.closed === true && fact.startDate && fact.endDate &&
    (sector ? fact.value.scope === 'sector' && fact.value.name === sector :
      ['road', 'resort'].includes(fact.value.scope)) ? use(fact.id, fact, date) : []);
  const roadClosed = closures.some((fact) => {
    if (fact.value.scope !== 'road' || !fact.value.closed || !fact.startDate || !fact.endDate ||
        fact.startDate > dates.end || fact.endDate < dates.start) return false;
    return use(fact.id, fact, fact.startDate).length > 0;
  });
  const plan = planTrip(input, {
    generatedAt, fixture, chaseMode: true, roadStatuses: roadClosed ? { [context.resortSlug]: 'closed' } : {},
  });
  const skiDays = [];
  for (let time = Date.parse(dates.start); time <= Date.parse(dates.end); time += 86_400_000) {
    const day = new Date(time).toISOString().slice(0, 10);
    if (isSkiDay(day, dates, fly)) skiDays.push(day);
  }
  const terrainCalls = skiDays.flatMap((day) => terrainFor(day, context, facts, sectors, dailyWind, closure, use));
  const blocked = new Set(skiDays.filter((day) => roadClosed || !plan.dates.holdDate ||
    terrainCalls.filter(({ date }) => date === day).every((call) => call.blocked)));
  for (const day of plan.days) {
    if (blocked.has(day.date) && isSkiDay(day.date, dates, fly)) {
      day.title = copy.blocked;
      day.notes = [plan.dates.holdDate ? chaseCopy.closure : plan.checks[0].label];
      day.links = day.links.filter(({ kind }) => kind === 'road');
    }
  }
  const tripBlocked = !skiDays.length || skiDays.every((day) => blocked.has(day));
  if (tripBlocked) {
    plan.travel.legs = [];
    delete plan.dates.holdDate;
    delete plan.dates.powderDay;
  } else if (blocked.has(plan.dates.holdDate)) {
    plan.dates.holdDate = skiDays.find((day) => !blocked.has(day));
    delete plan.dates.powderDay;
  }

  const gatewayIds = fly ? use('gateway', facts.airport, dates.start) : [];
  const origin = request.origin.airport;
  const originFact = Object.hasOwn(chaseOriginAirports, origin) ? chaseOriginAirports[origin] :
    gateways.find(({ value }) => value === origin);
  const originIds = fly ? use('origin-airport', originFact, dates.start) : [];
  const search = !tripBlocked && originIds.length && gatewayIds.length && origin !== facts.airport.value;
  const flightActions = search && !fixture ? plan.travel.links.filter(({ kind }) => kind === 'flight')
    .map(({ label, compensated, commissionNote }) => ({ label, compensated, commissionNote, status: 'unavailable' })) : [];
  plan.travel.links = plan.travel.links.filter(({ kind }) => kind !== 'flight');
  if (fly && !search) plan.travel.legs = [];
  const transferIds = search && transfer?.value?.gateway === facts.airport.value
    ? use(transfer.id, transfer, dates.start) : [];
  const flightWindows = fly ? [{
    origin: originIds.length ? origin : null, gateway: gatewayIds.length ? facts.airport.value : null,
    outboundDate: dates.start, returnDate: dates.end, timezone: context.timezone,
    status: search ? 'searchOnly' : 'check',
    evidenceIds: [...originIds, ...gatewayIds, ...transferIds],
    ...(transferIds.length && { desiredGroundArrival: transfer.value.desiredGroundArrival }),
    actions: flightActions,
    note: search ? chaseCopy.flight : chaseCopy.airport,
  }] : [];

  const lodgingIds = dates.start < dates.end && !tripBlocked ? lodgingAccess.flatMap((fact) => {
    const { property, base, winterRoute, style } = fact.value;
    return property && base && winterRoute && style === request.lodgingStyle &&
      includesDate(dates.end, fact.startDate, fact.endDate) ? use(fact.id, fact, dates.start) : [];
  }) : [];
  const directIds = plan.lodging.directLink && !tripBlocked ? use('lodging-direct', facts.lodgingPage, dates.start) : [];
  if (!directIds.length && plan.lodging.directLink) {
    const { url } = plan.lodging.directLink;
    delete plan.lodging.directLink;
    for (const day of plan.days) day.links = day.links.filter((link) => link.url !== url);
  }
  return {
    ...plan,
    chase: {
      ...(provisional && { provisional: true }),
      schemaVersion: 1, ruleVersion: chaseRules.version, stormRevision: context.stormRevision,
      timezone: context.timezone, targetDates: context.targetDates,
      forecastIssuedAt: context.forecastIssuedAt, forecastCheckedAt: context.forecastCheckedAt,
      freshness: context.freshness, forecastNote: chaseCopy.forecast,
      dates: { requestedStart: request.startDate, requestedEnd: request.endDate,
        start: dates.start, end: dates.end, skiDays, flexDays: request.flexDays ?? 0,
        shifted: dates.start !== request.startDate, stormDateSource: request.stormDate ? 'request' : 'storm' },
      flightWindows, terrainCalls, passMatches: matchPasses(chase.passProducts ?? [], skiDays, passRules, use, blocked),
      lodgingFit: { status: dates.start === dates.end || tripBlocked ? 'unavailable' : lodgingIds.length ? 'verified' : 'check',
        fits: lodgingIds.map((id) => entries.get(id).value), evidenceIds: [...lodgingIds, ...directIds],
        note: chaseCopy.lodging },
      actions: [{ kind: 'refresh-storm', method: 'POST', path: '/api/trips/chase/context' }],
      evidenceIds: [...entries.keys()],
      evidence: [...entries.values()],
    },
  };
}

export async function enrichChasePlan(plan, { env, enrich, ...options }) {
  const config = readBudgetEnv(env);
  const batch = config.mode === 'batch' && env?.CHASE_PREGEN_ENABLED === 'true';
  if (!config.enabled || (!batch && config.mode !== 'live') || config.poolMicros === 0 || plan.fixture) return plan;
  let enrichment;
  try {
    enrichment = enrich ? await enrich(plan, options) : { reason: 'unconfigured' };
  } catch {
    enrichment = { reason: 'job_unavailable' };
  }
  const current = readBudgetEnv(env);
  if (!current.enabled || current.mode !== config.mode || current.poolMicros === 0 ||
      (batch && (env?.CHASE_PREGEN_ENABLED !== 'true' || !enrichment.choices))) return plan;
  return { ...plan, chase: { ...plan.chase, enrichment } };
}
