import { utcDay } from "../../utils/stormRadar.js";

/** Alta 14" plus two more that also crossed, and two hills still being watched. */
export function altaAndTwoMore() {
  return {
    triggered: [
      {
        resortId: "alta",
        resortName: "Alta",
        start: utcDay("2026-12-16"),
        end: utcDay("2026-12-17"),
        peakInches: 14,
        totalInches: 22,
        leadDays: 9,
        reason: "new",
      },
      {
        resortId: "snowbird",
        resortName: "Snowbird",
        start: utcDay("2026-12-16"),
        end: utcDay("2026-12-16"),
        peakInches: 13,
        totalInches: 13,
        leadDays: 9,
        reason: "new",
      },
      {
        resortId: "brighton",
        resortName: "Brighton",
        start: utcDay("2026-12-18"),
        end: utcDay("2026-12-19"),
        peakInches: 12,
        totalInches: 19,
        leadDays: 11,
        reason: "upgrade",
      },
    ],
    monitoring: [
      {
        resortId: "solitude",
        resortName: "Solitude",
        start: utcDay("2026-12-20"),
        end: utcDay("2026-12-20"),
        peakInches: 9,
        totalInches: 9,
        leadDays: 13,
        reason: null,
      },
      {
        resortId: "snowbasin",
        resortName: "Snowbasin",
        start: utcDay("2026-12-21"),
        end: utcDay("2026-12-22"),
        peakInches: 8,
        totalInches: 11,
        leadDays: 14,
        reason: null,
      },
    ],
  };
}

/** Alta plus exactly one other hill that hit the stick. */
export function altaAndOneMore() {
  const sample = altaAndTwoMore();
  return {
    triggered: sample.triggered.slice(0, 2),
    monitoring: [sample.monitoring[0]],
  };
}

export function altaOnly() {
  const sample = altaAndTwoMore();
  return {
    triggered: [sample.triggered[0]],
    monitoring: [],
  };
}
