export const catalogVersion = '2026-27.1';
export const season = '2026-27';

const reviewed = '2026-12-03';
const fact = (value, sourceUrl, verified = true) => ({
  value, sourceUrl, verifiedAt: verified ? reviewed : null, verified,
});

export const passSources = {
  epic: 'https://www.epicpass.com/info/peak-restricted-dates.aspx',
  ikon: 'https://www.ikonpass.com/en/compare-passes',
  'mountain-collective': 'https://mountaincollective.com/resorts/',
  indy: 'https://www.indyskipass.com/our-resorts',
};

const utah = {
  state: 'UT', timezone: 'America/Denver',
  road: fact('UDOT traffic', 'https://www.udottraffic.utah.gov/'),
  avalanche: fact('Utah Avalanche Center', 'https://utahavalanchecenter.org/forecast'),
};
const cottonwoods = {
  ...utah,
  road: fact('UDOT Cottonwood Canyons', 'https://cottonwoodcanyons.udot.utah.gov/road-closures-uphill-restrictions/'),
  transit: fact('UTA ski bus', 'https://www.rideuta.com/Rider-Info/Ski-Service'),
};
const colorado = {
  state: 'CO', timezone: 'America/Denver',
  road: fact('COtrip I-70 road status', 'https://www.cotrip.org/'),
  avalanche: fact('Colorado Avalanche Information Center', 'https://avalanche.state.co.us/'),
};
const wyoming = {
  state: 'WY', timezone: 'America/Denver',
  road: fact('Wyoming 511', 'https://map.wyoroad.info/'),
  avalanche: fact('Bridger-Teton Avalanche Center', 'https://bridgertetonavalanchecenter.org/'),
  transit: fact('START bus', 'https://www.jacksonwy.gov/404/Maps-Schedules'),
};
const montana = {
  state: 'MT', timezone: 'America/Denver',
  road: fact('Montana 511', 'https://www.511mt.net/'),
  avalanche: fact('Gallatin National Forest Avalanche Center', 'https://www.mtavalanche.com/'),
};
const tahoe = {
  state: 'CA', timezone: 'America/Los_Angeles',
  road: fact('Caltrans QuickMap', 'https://quickmap.dot.ca.gov/'),
  avalanche: fact('Sierra Avalanche Center', 'https://www.sierraavalanchecenter.org/'),
};

function resort({
  slug, name, site, area, coordinates, lessons, rentals, map, memberships,
  lessonBands, lodging, airport, operators = {}, snowboard = true, dining, transit,
}) {
  return {
    slug,
    facts: {
      name: fact(name, site),
      state: fact(area.state, site),
      timezone: fact(area.timezone, site),
      coordinates: fact(coordinates, site, false), // Approximate mock search centers.
      road: area.road,
      avalanche: area.avalanche,
      ...((transit ?? area.transit) && { transit: transit ?? area.transit }),
      ...(airport && { airport }),
      lessons,
      rentals,
      trailMap: map,
      snowboard: fact(snowboard, map.sourceUrl, !snowboard || map.verified),
      // A program overlaps each listed band. Check the exact age before enrolling.
      lessonBands: fact(lessonBands ?? null, lessons.sourceUrl, Boolean(lessonBands)),
      terrain: fact(map.verified ? ['beginner', 'intermediate', 'advanced', 'expert'] : null, map.sourceUrl, map.verified),
      lodgingStyles: lodging ?? fact(null, site, false),
      dining: dining ?? fact(null, site, false),
      operatingDates: fact(null, site, false),
      ...operators,
    },
    passes: Object.fromEntries(Object.entries(passSources).map(([pass, source]) => {
      // For these issuers the published 2026-27 lists cover the pilot's regions.
      const listed = memberships[pass] ?? (pass === 'indy' ? undefined : false);
      return [pass, fact(listed ?? null, source, listed !== undefined)];
    })),
  };
}

const collective = 'mountain-collective';
const vailResort = (slug, name, area, coordinates, extras) => {
  const domain = { 'park-city': 'parkcitymountain', keystone: 'keystoneresort' }[slug] ?? slug;
  const site = `https://www.${domain}.com`;
  return resort({
    slug, name, site, area, coordinates, memberships: { epic: true },
    lessons: fact('Ski and ride school', `${site}/plan-your-trip/ski-and-ride-lessons.aspx`),
    rentals: fact('Ski and snowboard rentals', `${site}/plan-your-trip/rentals/locations.aspx`),
    map: fact('Trail map', `${site}/the-mountain/about-the-mountain/trail-map.aspx`),
    ...extras,
  });
};

export const catalog = [
  resort({
    slug: 'alta', name: 'Alta', site: 'https://www.alta.com/', area: cottonwoods,
    coordinates: [40.588, -111.638], snowboard: false, memberships: { ikon: true, [collective]: true },
    lessons: fact('Alta ski school', 'https://www.alta.com/ski-school/kids-first-time-ski-adventures'),
    rentals: fact('Alta rentals', 'https://www.alta.com/rentals-and-retail'),
    map: fact('Alta ski terrain', 'https://www.alta.com/getting-here/navigating-two-base-areas'),
  }),
  resort({
    slug: 'snowbird', name: 'Snowbird', site: 'https://www.snowbird.com/', area: cottonwoods,
    coordinates: [40.583, -111.657], memberships: { ikon: true, [collective]: true },
    lessons: fact('Snowbird mountain school', 'https://www.snowbird.com/guiding-lessons/programs/'),
    rentals: fact('Snowbird rentals', 'https://www.snowbird.com/dining-shopping/rentals-shopping/ski-snowboard-rentals/'),
    map: fact('Snowbird trail map', 'https://www.snowbird.com/the-mountain/maps/winter-trail-map/'),
    lodging: fact(['walk-to-lift'], 'https://www.snowbird.com/lodging-amenities/lodging/cliff-lodge/'),
    dining: fact('Creekside Café & Grill', 'https://www.snowbird.com/dining-shopping/dining/dining-overview/creekside-cafe-grill/'),
    operators: {
      guide: fact('Snowbird Mountain Guides', 'https://www.snowbird.com/guiding-lessons/snowbird-mountain-guides/about/'),
      cat: fact('Snowbird snowcat skiing', 'https://www.snowbird.com/guiding-lessons/programs/snowcat-skiing/'),
      heli: fact('Powderbird helicopter skiing', 'https://www.snowbird.com/guiding-lessons/powderbird-helicopter-skiing/faq/'),
    },
  }),
  resort({
    slug: 'brighton', name: 'Brighton', site: 'https://www.brightonresort.com/', area: cottonwoods,
    coordinates: [40.598, -111.583], memberships: { ikon: true },
    lessons: fact('Brighton ski school', 'https://www.brightonresort.com/lessons'),
    rentals: fact('Brighton rentals', 'https://www.brightonresort.com/winter-rentals'),
    map: fact('Brighton trail map', 'https://www.brightonresort.com/trail-maps'),
  }),
  resort({
    slug: 'solitude', name: 'Solitude', site: 'https://www.solitudemountain.com/', area: cottonwoods,
    coordinates: [40.619, -111.591], memberships: { ikon: true },
    lessons: fact('Solitude lessons', 'https://www.solitudemountain.com/plan-your-trip/snowboarding-ski-lessons'),
    rentals: fact('Solitude equipment rentals', 'https://www.solitudemountain.com/plan-your-trip/pre-arrival-guide'),
    map: fact('Solitude trail maps', 'https://www.solitudemountain.com/mountain-and-village/mountain-information/maps'),
  }),
  vailResort('park-city', 'Park City', utah, [40.652, -111.508], {
    map: fact('Park City trail map', 'https://www.parkcitymountain.com/the-mountain/about-the-mountain/trail-map'),
    transit: fact('Park City transit', 'https://www.parkcitymountain.com/explore-the-resort/about-the-resort/getting-here'),
  }),
  vailResort('breckenridge', 'Breckenridge', colorado, [39.481, -106.067], {
    map: fact('Breckenridge base areas and progression', 'https://www.breckenridge.com/the-mountain/about-the-mountain/base-areas-and-progression.aspx'),
    lessons: fact('Breckenridge ski and ride school', 'https://www.breckenridge.com/plan-your-trip/ski-and-ride-lessons/know-before-you-go.aspx'),
    lessonBands: ['6-12', '13-17'],
    transit: fact('Breckenridge transit and directions', 'https://www.breckenridge.com/explore-the-resort/about-the-resort/getting-here'),
  }),
  vailResort('keystone', 'Keystone', colorado, [39.606, -105.944]),
  resort({
    slug: 'arapahoe-basin', name: 'Arapahoe Basin', site: 'https://www.arapahoebasin.com/', area: colorado,
    coordinates: [39.642, -105.872], memberships: { ikon: true },
    lessons: fact('Arapahoe Basin ski school', 'https://www.arapahoebasin.com/lessons/'),
    rentals: fact('Arapahoe Basin rentals', 'https://www.arapahoebasin.com/rentals/'),
    map: fact('Arapahoe Basin trail map', 'https://www.arapahoebasin.com/trail-maps/'),
  }),
  resort({
    slug: 'copper', name: 'Copper Mountain', site: 'https://www.coppercolorado.com/', area: colorado,
    coordinates: [39.501, -106.154], memberships: { ikon: true },
    lessons: fact('Copper Mountain ski and ride school', 'https://www.coppercolorado.com/lessons-rentals/lessons/'),
    rentals: fact('Copper Mountain rentals', 'https://www.coppercolorado.com/lessons-rentals/rentals/'),
    map: fact('Copper Mountain terrain', 'https://www.coppercolorado.com/the-mountain/mountain-safety-stats/winter-mountain-stats/'),
  }),
  vailResort('vail', 'Vail', colorado, [39.643, -106.378]),
  resort({
    slug: 'jackson-hole', name: 'Jackson Hole', site: 'https://www.jacksonhole.com/', area: wyoming,
    coordinates: [43.587, -110.827], memberships: { ikon: true, [collective]: true },
    lessons: fact('Jackson Hole mountain sports school', 'https://www.jacksonhole.com/mss-meeting-locations'),
    rentals: fact('Jackson Hole rentals', 'https://www.jacksonhole.com/ski-and-snowboard-rentals'),
    map: fact('Jackson Hole trail maps', 'https://www.jacksonhole.com/maps'),
    operators: { guide: fact('Jackson Hole backcountry guides', 'https://www.jacksonhole.com/mountain-sports-school/backcountry') },
    airport: fact('JAC', 'https://www.jacksonhole.com/by-air'),
    lodging: fact(['walk-to-lift'], 'https://www.jacksonhole.com/by-air'),
  }),
  resort({
    slug: 'big-sky', name: 'Big Sky', site: 'https://www.bigskyresort.com/', area: montana,
    coordinates: [45.285, -111.401], memberships: { ikon: true, [collective]: true },
    lessons: fact('Big Sky mountain sports school', 'https://www.bigskyresort.com/lessons/know-before-you-go'),
    rentals: fact('Big Sky rentals', 'https://www.bigskyresort.com/rentals/equipment-rental'),
    map: fact('Big Sky trail maps', 'https://www.bigskyresort.com/current-conditions'),
    transit: fact('Big Sky airport shuttles', 'https://www.bigskyresort.com/getting-here/flying/transportation'),
    airport: fact('BZN', 'https://www.bigskyresort.com/getting-here/flying'),
  }),
  resort({
    slug: 'palisades-tahoe', name: 'Palisades Tahoe', site: 'https://www.palisadestahoe.com/', area: tahoe,
    coordinates: [39.197, -120.235], memberships: { ikon: true },
    lessons: fact('Palisades Tahoe ski school', 'https://www.palisadestahoe.com/plan-your-visit/snowboard-ski-lessons'),
    rentals: fact('Palisades Tahoe rentals', 'https://www.palisadestahoe.com/explore/first-timers-guide/first-time-skier-guide'),
    map: fact('Palisades Tahoe trail maps', 'https://www.palisadestahoe.com/mountain-information/trail-maps'),
    transit: fact('Palisades Tahoe shuttles', 'https://www.palisadestahoe.com/plan-your-visit/travel-here/navigate-nlt-guide'),
    airport: fact('RNO', 'https://www.palisadestahoe.com/plan-your-visit/travel-here'),
    lodging: fact(['walk-to-lift', 'shuttle-ok'], 'https://www.palisadestahoe.com/plan-your-visit/travel-here/navigate-nlt-guide'),
  }),
];

export function resortSummary({ slug, facts, passes }) {
  return {
    slug, name: facts.name.value,
    state: { UT: 'Utah', CO: 'Colorado', WY: 'Wyoming', MT: 'Montana', CA: 'California' }[facts.state.value],
    timezone: facts.timezone.value, sourceUrl: facts.name.sourceUrl,
    ...(facts.airport?.verified && { airport: facts.airport.value }),
    season, catalogVersion, facts, passes,
  };
}
