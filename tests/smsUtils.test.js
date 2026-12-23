import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildPowderAlertSms,
  estimateSmsSegments,
  isGsm7,
  pickSmsWithinBudget,
  splitAggregatedMessages,
  stormSmsBudget,
  ONE_SEGMENT_SMS_BUDGET,
  TWO_SEGMENT_SMS_BUDGET,
} from "../utils/smsUtils.js";
import {
  EXPECTED_THREE_HILL_SMS,
  VAIL_ASPEN_PARK_CITY_ALERTS,
} from "./fixtures/powderAlertSms.js";

const FORBIDDEN_SMS_SNIPPETS = [
  "Book Now",
  "No lodging links available",
  "PowAlert Extravaganza",
  "Hello PowAlert",
  "Happy slopes",
  "For more live weather updates",
  "expedia.com",
  "🏨",
  "❄️",
  "🔥",
  "→",
];

describe("buildPowderAlertSms", () => {
  it("builds one short GSM-7 body for Vail / Aspen / Park City with the public forecast hub", () => {
    const body = buildPowderAlertSms(VAIL_ASPEN_PARK_CITY_ALERTS);
    const estimate = estimateSmsSegments(body);
    const segments = splitAggregatedMessages([body]);

    console.log("SAMPLE SMS (3 hills):", body);
    console.log("SMS SEGMENT ESTIMATE:", estimate);

    assert.equal(body, EXPECTED_THREE_HILL_SMS);
    assert.equal(body.length <= 160, true);
    assert.equal(isGsm7(body), true);
    assert.equal(estimate.encoding, "gsm7");
    assert.equal(estimate.segments, 1);
    assert.equal(segments.length, 1);
    assert.equal(segments[0], body);
    assert.equal((body.match(/https:\/\/powalert\.com\/forecast/g) || []).length, 1);
    assert.equal(body.includes("utm_"), false);
    assert.equal(body.includes("/dashboard"), false);
    assert.equal(body.endsWith("Reply STOP to opt out"), true);

    for (const snippet of FORBIDDEN_SMS_SNIPPETS) {
      assert.equal(
        body.includes(snippet),
        false,
        `SMS must not include ${JSON.stringify(snippet)}`
      );
    }
  });

  it("formats a single hill", () => {
    const body = buildPowderAlertSms([VAIL_ASPEN_PARK_CITY_ALERTS[1]]);
    const expected = [
      "New PowAlerts!",
      'Vail 18" Sat Feb 14',
      "Send to your ski crew: https://powalert.com/forecast",
      "Reply STOP to opt out",
    ].join("\n");
    const estimate = estimateSmsSegments(body);

    console.log("SAMPLE SMS (1 hill):", body);
    console.log("SMS SEGMENT ESTIMATE:", estimate);

    assert.equal(body, expected);
    assert.equal(estimate.segments, 1);
    assert.equal(estimate.characters, 109);
    assert.equal(isGsm7(body), true);
  });

  it("keeps the top 4 hills and +k more when more resorts alert", () => {
    const alerts = [
      ...VAIL_ASPEN_PARK_CITY_ALERTS,
      {
        resortId: "resort-copper",
        resortName: "Copper",
        snowfall: 8,
        alertDate: new Date("2026-02-14T00:00:00.000Z"),
      },
      {
        resortId: "resort-breck",
        resortName: "Breckenridge",
        snowfall: 9,
        alertDate: new Date("2026-02-14T00:00:00.000Z"),
      },
    ];
    const body = buildPowderAlertSms(alerts);
    const expected = [
      "New PowAlerts!",
      'Vail 18" Feb 14',
      'Aspen 14" Feb 14',
      'Park City 12" Feb 14',
      'Breckenridge 9" Feb 14',
      "+1 more",
      "https://powalert.com/forecast",
      "Reply STOP to opt out",
    ].join("\n");
    const estimate = estimateSmsSegments(body);

    console.log("SAMPLE SMS (5 hills):", body);
    console.log("SMS SEGMENT ESTIMATE:", estimate);

    assert.equal(body, expected);
    assert.equal(estimate.segments, 1);
    assert.equal(isGsm7(body), true);
    assert.equal(body.includes("Copper"), false);
    assert.equal(body.includes("Breckenridge"), true);
  });

  it("groups consecutive forecast days at one resort into one storm line", () => {
    const body = buildPowderAlertSms([
      {
        resortId: "resort-vail",
        resortName: "Vail",
        snowfall: 10,
        alertDate: new Date("2026-02-15T00:00:00.000Z"),
      },
      {
        resortId: "resort-vail",
        resortName: "Vail",
        snowfall: 18,
        alertDate: new Date("2026-02-14T00:00:00.000Z"),
      },
    ]);
    assert.equal(
      body,
      [
        "New PowAlerts!",
        'Vail 18" Sat Feb 14-15, 28" total.',
        "Send to your ski crew: https://powalert.com/forecast",
        "Reply STOP to opt out",
      ].join("\n")
    );
    assert.equal(body.includes("10"), false);
  });

  it("stays at 1 GSM-7 segment while a Unicode arrow body would be 2 UCS-2 segments", () => {
    const body = buildPowderAlertSms(VAIL_ASPEN_PARK_CITY_ALERTS);
    const unicodeArrowBody = body.replace("Send", "Send\u2192");
    const gsm = estimateSmsSegments(body);
    const ucs2 = estimateSmsSegments(unicodeArrowBody);

    console.log("GSM-7 BODY SEGMENTS:", gsm.segments, gsm);
    console.log("UNICODE ARROW BODY SEGMENTS:", ucs2.segments, ucs2);

    assert.equal(gsm.encoding, "gsm7");
    assert.equal(gsm.segments, 1);
    assert.equal(ucs2.encoding, "ucs2");
    assert.equal(ucs2.segments, 3);
    assert.equal(ucs2.segments > gsm.segments, true);
  });

  it("keeps the SMS fixture free of lodging and booking copy", () => {
    const source = JSON.stringify(VAIL_ASPEN_PARK_CITY_ALERTS);
    for (const snippet of ["Book Now", "expedia.com", "No lodging links available", "expediaLink"]) {
      assert.equal(source.includes(snippet), false, snippet);
    }
  });
});

describe("storm SMS length guard", () => {
  it("keeps one-hill texts on a 160 budget and several-hill texts on 160 or 306", () => {
    assert.equal(stormSmsBudget("short", { oneHill: true }), ONE_SEGMENT_SMS_BUDGET);
    assert.equal(stormSmsBudget("x".repeat(400), { oneHill: true }), ONE_SEGMENT_SMS_BUDGET);
    assert.equal(stormSmsBudget("short legacy", { oneHill: false }), ONE_SEGMENT_SMS_BUDGET);
    assert.equal(stormSmsBudget("x".repeat(200), { oneHill: false }), TWO_SEGMENT_SMS_BUDGET);
    assert.equal(TWO_SEGMENT_SMS_BUDGET, 306);
  });

  it("picks the first GSM-7 candidate that fits and skips a UCS-2 body", () => {
    const picked = pickSmsWithinBudget(["y".repeat(180), "fits"], 160);
    assert.equal(picked, "fits");
    const gsm = pickSmsWithinBudget(["\u2192".repeat(40), "plain"], 160);
    assert.equal(gsm, "plain");
    assert.equal(isGsm7(gsm), true);
  });
});
