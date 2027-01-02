/**
 * Fixture: three preferred hills on Feb 14.
 * Sorted inches desc: Vail 18, Aspen 14, Park City 12.
 * Storm-alert SMS is notifications only. These rows carry no lodging,
 * affiliate, or booking copy.
 */
export const VAIL_ASPEN_PARK_CITY_ALERTS = [
  {
    resortId: "resort-aspen",
    resortName: "Aspen",
    snowfall: 14,
    alertDate: new Date("2026-02-14T00:00:00.000Z"),
  },
  {
    resortId: "resort-vail",
    resortName: "Vail",
    snowfall: 18,
    alertDate: new Date("2026-02-14T00:00:00.000Z"),
  },
  {
    resortId: "resort-park-city",
    resortName: "Park City",
    snowfall: 12,
    alertDate: new Date("2026-02-14T00:00:00.000Z"),
  },
];

export const EXPECTED_THREE_HILL_SMS = [
  "New PowAlerts!",
  'Vail 18" Sat Feb 14',
  'Aspen 14" Sat Feb 14',
  'Park City 12" Sat Feb 14',
  "Send to your ski crew:",
  "https://powalert.com/forecast",
  "Reply STOP to opt out",
].join("\n");
