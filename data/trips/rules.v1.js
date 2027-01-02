export const rules = {
  pass: { covered: 15, limited: 12, check: 2, 'not-covered': 0 },
  terrain: 24,
  childLessons: 6,
  storm: 25,
  access: 20,
  flex: 10,
  lodging: 4,
  leanDrive: 3,
  highOperator: 2,
};

export const preferences = {
  lodging: ['ski-in-ski-out', 'walk-to-lift', 'shuttle-ok', 'no-preference'],
  wants: ['lessons', 'rentals', 'guide', 'cat', 'heli', 'apres'],
  abilities: ['beginner', 'intermediate', 'advanced', 'expert'],
  ages: ['0-5', '6-12', '13-17'],
  budgets: ['lean', 'mid', 'high'],
};

export const localOrigins = {
  'salt lake city': 'UT', slc: 'UT', denver: 'CO',
};

export const chaseRules = {
  version: '1',
  maxPassProducts: 40,
  reservationStates: ['unknown', 'confirmed', 'missing'],
};
