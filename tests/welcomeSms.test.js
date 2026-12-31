import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { User } from "../models/users.model.js";
import {
  CATCHUP_CONTACT_CARD_COPY,
  EXISTING_ZERO_RESORT_COPY,
  WELCOME_VCARD_BRANCH_A,
  WELCOME_VCARD_BRANCH_B,
  ZERO_RESORT_NUDGE_COPY,
  welcomeVcardCopy,
} from "../utils/welcomeSmsCopy.js";
import { estimateSmsSegments, isGsm7 } from "../utils/smsUtils.js";
import {
  isWelcomeSmsEligible,
  maskPhone,
  skipReasonForNudge,
  skipReasonForWelcome,
} from "../utils/welcomeSmsEligibility.js";
import {
  isWithinSendWindow,
  timezoneForUser,
  timezoneFromZip,
} from "../utils/smsQuietHours.js";
import {
  claimTimestamp,
  runWelcomeVcardJob,
  runZeroResortNudgeJob,
} from "../services/welcomeSmsService.js";
import {
  isWelcomeNudgeCronEnabled,
  isWelcomeSmsCronEnabled,
  startWelcomeSmsCron,
  WELCOME_NUDGE_CRON,
  WELCOME_SMS_CRON,
} from "../cron/welcomeSmsCron.js";
import { buildTwilioMessagePayload } from "../utils/twilioPayload.js";
import {
  isUnsubscribedRecipientError,
  smsUnsubscribedUpdate,
  TWILIO_UNSUBSCRIBED_KEYWORD,
} from "../utils/smsOptOut.js";

const root = dirname(fileURLToPath(import.meta.url));
const PHONE = "17205550100";
const PHONE_B = "17205550101";
const NOW = new Date("2026-12-20T18:00:00.000Z"); // 11:00 AM America/Denver

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value, (_k, v) => (v instanceof Date ? v.toISOString() : v)));
}

function revive(row) {
  if (!row) return row;
  const next = { ...row };
  for (const key of [
    "createdAt",
    "welcome_vcard_sent_at",
    "zero_resort_nudge_sent_at",
    "contact_card_sent_at",
  ]) {
    if (next[key]) next[key] = new Date(next[key]);
  }
  if (next.smsOptOut?.at) next.smsOptOut = { ...next.smsOptOut, at: new Date(next.smsOptOut.at) };
  return next;
}

function fieldValue(row, path) {
  return path.split(".").reduce((acc, key) => (acc == null ? acc : acc[key]), row);
}

function matchesClause(row, clause) {
  if (clause.$or) return clause.$or.some((part) => matchesClause(row, part));
  for (const [key, expected] of Object.entries(clause)) {
    if (key === "$or") continue;
    const actual = fieldValue(row, key);
    if (expected && typeof expected === "object" && !(expected instanceof Date) && !Array.isArray(expected)) {
      if ("$lte" in expected && !(new Date(actual) <= new Date(expected.$lte))) return false;
      if ("$gte" in expected && !(new Date(actual) >= new Date(expected.$gte))) return false;
      if ("$ne" in expected && actual === expected.$ne) return false;
      if ("$exists" in expected) {
        const exists = actual !== undefined;
        if (Boolean(expected.$exists) !== exists) return false;
      }
      continue;
    }
    if (expected === null) {
      if (actual != null) return false;
      continue;
    }
    if (String(actual) !== String(expected) && actual !== expected) return false;
  }
  return true;
}

function memoryUsers(initial) {
  const rows = initial.map((user) => revive(clone(user)));
  return {
    rows,
    async find(query = {}) {
      return rows.filter((row) => matchesClause(row, query)).map((row) => revive(clone(row)));
    },
    async findOneAndUpdate(query, update) {
      const row = rows.find((item) => matchesClause(item, query));
      if (!row) return null;
      if (update?.$set) {
        for (const [key, value] of Object.entries(update.$set)) {
          if (key.includes(".")) {
            const [head, tail] = key.split(".");
            row[head] = { ...(row[head] || {}), [tail]: value };
          } else {
            row[key] = value;
          }
        }
      }
      return revive(clone(row));
    },
    async updateOne(query, update) {
      const row = rows.find((item) => matchesClause(item, query));
      if (!row) return { modifiedCount: 0 };
      if (update?.$set) {
        for (const [key, value] of Object.entries(update.$set)) {
          if (key.includes(".")) {
            const [head, tail] = key.split(".");
            row[head] = { ...(row[head] || {}), [tail]: value };
          } else {
            row[key] = value;
          }
        }
      }
      return { modifiedCount: 1 };
    },
  };
}

function baseUser(overrides = {}) {
  return {
    _id: "user-1",
    phoneNumber: PHONE,
    phoneVerifySID: "VE_TEST",
    createdAt: new Date(NOW.getTime() - 10 * 60 * 1000),
    notificationsActive: { phone: true },
    resortPreference: { resorts: [] },
    welcome_vcard_sent_at: null,
    zero_resort_nudge_sent_at: null,
    contact_card_sent_at: null,
    zipCode: "80202",
    ...overrides,
  };
}

describe("approved welcome SMS copy", () => {
  it("keeps the exact GSM-7 bodies, STOP lines, and powalert.com/go", () => {
    for (const body of [
      WELCOME_VCARD_BRANCH_A,
      WELCOME_VCARD_BRANCH_B,
      ZERO_RESORT_NUDGE_COPY,
      CATCHUP_CONTACT_CARD_COPY,
      EXISTING_ZERO_RESORT_COPY,
    ]) {
      assert.equal(isGsm7(body), true);
      assert.match(body, /STOP/);
      assert.equal(body.includes("\u2019"), false);
      assert.equal(/[^\x20-\x7E]/.test(body), false);
    }
    for (const body of [WELCOME_VCARD_BRANCH_A, WELCOME_VCARD_BRANCH_B, ZERO_RESORT_NUDGE_COPY]) {
      assert.match(body, /powalert\.com\/go/);
    }
    assert.equal(
      EXISTING_ZERO_RESORT_COPY,
      "PowAlert: You're signed up, but you haven't picked a mountain yet, so we can't text you when a storm shows up. Pick yours in 30 seconds: powalert.com/settings?section=hills Reply STOP to opt out."
    );
    assert.equal(WELCOME_VCARD_BRANCH_A.length, 218);
    assert.equal(WELCOME_VCARD_BRANCH_B.length, 215);
    assert.equal(ZERO_RESORT_NUDGE_COPY.length, 228);
    assert.equal(CATCHUP_CONTACT_CARD_COPY.length, 193);
    assert.equal(EXISTING_ZERO_RESORT_COPY.length, 195);
    assert.equal(estimateSmsSegments(WELCOME_VCARD_BRANCH_A).segments, 2);
    assert.equal(estimateSmsSegments(ZERO_RESORT_NUDGE_COPY).segments, 2);
    assert.equal(estimateSmsSegments(EXISTING_ZERO_RESORT_COPY).segments, 2);
    assert.equal(welcomeVcardCopy(1), WELCOME_VCARD_BRANCH_A);
    assert.equal(welcomeVcardCopy(0), WELCOME_VCARD_BRANCH_B);
  });
});

describe("welcome SMS eligibility and quiet hours", () => {
  it("requires phone alerts, no opt-out, and a US E.164 number", () => {
    assert.equal(isWelcomeSmsEligible(baseUser()), true);
    assert.equal(isWelcomeSmsEligible(baseUser({ notificationsActive: { phone: false } })), false);
    assert.equal(
      isWelcomeSmsEligible(baseUser({ smsOptOut: { status: "out", keyword: "STOP" } })),
      false
    );
    assert.equal(isWelcomeSmsEligible(baseUser({ phoneNumber: "441234567890" })), false);
    assert.equal(maskPhone(PHONE), "+1******0100");
  });

  it("uses zip or America/Denver and blocks sends outside 9 AM-7 PM", () => {
    assert.equal(timezoneFromZip("80202"), "America/Denver");
    assert.equal(timezoneFromZip("10001"), "America/New_York");
    assert.equal(timezoneForUser({}), "America/Denver");
    assert.equal(isWithinSendWindow(new Date("2026-12-20T16:00:00.000Z"), "America/Denver"), true);
    assert.equal(isWithinSendWindow(new Date("2026-12-20T15:00:00.000Z"), "America/Denver"), false);
    assert.equal(isWithinSendWindow(new Date("2026-12-21T02:00:00.000Z"), "America/Denver"), false);
  });

  it("applies the Flow 1 delay and upper age window", () => {
    const env = { WELCOME_SMS_DELAY_MINUTES: "5", WELCOME_SMS_MAX_AGE_HOURS: "24" };
    assert.equal(skipReasonForWelcome(baseUser(), NOW, env), null);
    assert.equal(
      skipReasonForWelcome(
        baseUser({ createdAt: new Date(NOW.getTime() - 2 * 60 * 1000) }),
        NOW,
        env
      ),
      "outside_age_window"
    );
    assert.equal(
      skipReasonForWelcome(
        baseUser({ createdAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) }),
        NOW,
        env
      ),
      "outside_age_window"
    );
  });

  it("requires every Flow 2 condition", () => {
    const ready = baseUser({
      createdAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000),
      welcome_vcard_sent_at: new Date(NOW.getTime() - 24 * 60 * 60 * 1000),
    });
    assert.equal(skipReasonForNudge(ready, NOW), null);
    assert.equal(skipReasonForNudge({ ...ready, welcome_vcard_sent_at: null }, NOW), "welcome_not_sent");
    assert.equal(
      skipReasonForNudge({ ...ready, resortPreference: { resorts: ["hill"] } }, NOW),
      "has_resorts"
    );
    assert.equal(
      skipReasonForNudge({ ...ready, createdAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000) }, NOW),
      "too_soon"
    );
  });
});

describe("Flow 1 welcome MMS job", () => {
  it("claims welcome_vcard_sent_at, sends MMS branch B, and does not send twice", async () => {
    const store = memoryUsers([baseUser()]);
    const sends = [];
    const send = async (to, body, options) => {
      sends.push({ to, body, options });
      return { sid: "SM_TEST", status: "queued" };
    };
    const first = await runWelcomeVcardJob({
      now: NOW,
      env: {},
      UserModel: store,
      send,
      log: () => {},
    });
    assert.equal(first.sent, 1);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].to, "+17205550100");
    assert.equal(sends[0].body, WELCOME_VCARD_BRANCH_B);
    assert.deepEqual(sends[0].options.mediaUrl, ["https://powalert.com/powalert.vcf"]);
    assert.ok(store.rows[0].welcome_vcard_sent_at);

    const second = await runWelcomeVcardJob({
      now: NOW,
      env: {},
      UserModel: store,
      send,
      log: () => {},
    });
    assert.equal(second.sent, 0);
    assert.equal(sends.length, 1);
  });

  it("picks branch A when the user already follows a resort", async () => {
    const store = memoryUsers([
      baseUser({ resortPreference: { resorts: ["66eb1b97cbd1c8aacee63a6f"] } }),
    ]);
    const sends = [];
    await runWelcomeVcardJob({
      now: NOW,
      env: {},
      UserModel: store,
      send: async (to, body) => {
        sends.push(body);
        return { sid: "SM_TEST" };
      },
      log: () => {},
    });
    assert.equal(sends[0], WELCOME_VCARD_BRANCH_A);
  });

  it("does not send to historical users outside the 24-hour window", async () => {
    const store = memoryUsers([
      baseUser({ createdAt: new Date(NOW.getTime() - 48 * 60 * 60 * 1000) }),
    ]);
    let sends = 0;
    const result = await runWelcomeVcardJob({
      now: NOW,
      env: {},
      UserModel: store,
      send: async () => {
        sends += 1;
        return { sid: "SM_TEST" };
      },
      log: () => {},
    });
    assert.equal(result.sent, 0);
    assert.equal(sends, 0);
    assert.equal(store.rows[0].welcome_vcard_sent_at, null);
  });

  it("clears the claim on a non-21610 rejection and records 21610 opt-out", async () => {
    const retryStore = memoryUsers([baseUser()]);
    await runWelcomeVcardJob({
      now: NOW,
      env: {},
      UserModel: retryStore,
      send: async () => {
        const error = new Error("temporary");
        error.code = 30003;
        throw error;
      },
      log: () => {},
    });
    assert.equal(retryStore.rows[0].welcome_vcard_sent_at, null);

    const unsubStore = memoryUsers([baseUser({ _id: "user-2", phoneNumber: PHONE_B })]);
    await runWelcomeVcardJob({
      now: NOW,
      env: {},
      UserModel: unsubStore,
      send: async () => {
        const error = new Error("unsubscribed");
        error.code = 21610;
        throw error;
      },
      log: () => {},
    });
    assert.ok(unsubStore.rows[0].welcome_vcard_sent_at);
    assert.equal(unsubStore.rows[0].smsOptOut.keyword, TWILIO_UNSUBSCRIBED_KEYWORD);
    assert.equal(unsubStore.rows[0].notificationsActive.phone, false);
  });

  it("lets only one atomic claim succeed", async () => {
    const store = memoryUsers([baseUser()]);
    const first = await claimTimestamp(store, "user-1", "welcome_vcard_sent_at", NOW);
    const second = await claimTimestamp(store, "user-1", "welcome_vcard_sent_at", NOW);
    assert.ok(first);
    assert.equal(second, null);
  });
});

describe("Flow 2 0-resort nudge job", () => {
  it("sends the plain SMS only inside quiet hours after the welcome card", async () => {
    const ready = baseUser({
      createdAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000),
      welcome_vcard_sent_at: new Date(NOW.getTime() - 24 * 60 * 60 * 1000),
    });
    const store = memoryUsers([ready]);
    const sends = [];
    const result = await runZeroResortNudgeJob({
      now: NOW,
      env: {},
      UserModel: store,
      send: async (to, body, options) => {
        sends.push({ to, body, options });
        return { sid: "SM_NUDGE" };
      },
      log: () => {},
    });
    assert.equal(result.sent, 1);
    assert.equal(sends[0].body, ZERO_RESORT_NUDGE_COPY);
    assert.equal(sends[0].options.mediaUrl, undefined);
    assert.ok(store.rows[0].zero_resort_nudge_sent_at);
  });

  it("waits when local time is outside 9 AM-7 PM", async () => {
    const night = new Date("2026-12-21T04:00:00.000Z"); // 9:00 PM Denver
    const store = memoryUsers([
      baseUser({
        createdAt: new Date(night.getTime() - 25 * 60 * 60 * 1000),
        welcome_vcard_sent_at: new Date(night.getTime() - 24 * 60 * 60 * 1000),
      }),
    ]);
    let sends = 0;
    const result = await runZeroResortNudgeJob({
      now: night,
      env: {},
      UserModel: store,
      send: async () => {
        sends += 1;
        return { sid: "SM_NUDGE" };
      },
      log: () => {},
    });
    assert.equal(result.sent, 0);
    assert.equal(sends, 0);
    assert.equal(store.rows[0].zero_resort_nudge_sent_at, null);
  });
});

describe("welcome cron flags default off", () => {
  it("schedules only when each flag is exactly true", () => {
    assert.equal(isWelcomeSmsCronEnabled({}), false);
    assert.equal(isWelcomeSmsCronEnabled({ ENABLE_WELCOME_SMS_CRON: "TRUE" }), false);
    assert.equal(isWelcomeSmsCronEnabled({ ENABLE_WELCOME_SMS_CRON: "true" }), true);
    assert.equal(isWelcomeNudgeCronEnabled({ ENABLE_WELCOME_NUDGE_CRON: "true" }), true);

    const calls = [];
    const off = startWelcomeSmsCron({
      env: {},
      schedule: (...args) => calls.push(args),
      log: () => {},
    });
    assert.deepEqual(off.scheduled, { welcome: false, nudge: false });
    assert.equal(calls.length, 0);

    const on = startWelcomeSmsCron({
      env: { ENABLE_WELCOME_SMS_CRON: "true", ENABLE_WELCOME_NUDGE_CRON: "true" },
      schedule: (...args) => calls.push(args),
      log: () => {},
    });
    assert.deepEqual(on.scheduled, { welcome: true, nudge: true });
    assert.equal(calls[0][0], WELCOME_SMS_CRON);
    assert.equal(calls[1][0], WELCOME_NUDGE_CRON);
  });

  it("does not touch the storm cron lock or createUser send path", () => {
    const cron = readFileSync(join(root, "../cron/welcomeSmsCron.js"), "utf8");
    const index = readFileSync(join(root, "../index.js"), "utf8");
    const storm = readFileSync(join(root, "../cron/visualCrossingCron.js"), "utf8");
    const createUser = readFileSync(join(root, "../controllers/user.controller.js"), "utf8");
    const alerts = readFileSync(join(root, "../services/weatherAlertService.js"), "utf8");
    assert.match(cron, /ENABLE_WELCOME_SMS_CRON === "true"/);
    assert.match(cron, /ENABLE_WELCOME_NUDGE_CRON === "true"/);
    assert.doesNotMatch(cron, /ENABLE_WELCOME_SMS_CRON\s*=\s*"true"/);
    assert.doesNotMatch(cron, /ENABLE_POWDER_ALERT_CRON|stormAlertGate|visualCrossingCron/);
    assert.match(index, /startWelcomeSmsCron\(\)/);
    assert.match(storm, /ENABLE_POWDER_ALERT_CRON === "true"/);
    assert.match(createUser, /welcome_vcard_sent_at: null/);
    assert.doesNotMatch(createUser, /runWelcomeVcardJob|sendTextMessage|runZeroResortNudgeJob/);
    assert.match(alerts, /isUnsubscribedRecipientError/);
    assert.match(alerts, /smsUnsubscribedUpdate/);
  });
});

describe("user timestamp fields and Twilio payload", () => {
  it("defaults the new timestamps to null", () => {
    const user = new User({
      phoneNumber: PHONE,
      phoneVerifySID: "VE_TEST_SID",
    });
    assert.equal(user.validateSync(), undefined);
    assert.equal(user.welcome_vcard_sent_at, null);
    assert.equal(user.zero_resort_nudge_sent_at, null);
    assert.equal(user.contact_card_sent_at, null);
  });

  it("omits statusCallback when the env is unset and adds mediaUrl for MMS", () => {
    const sms = buildTwilioMessagePayload({
      to: "+17205550100",
      body: "hello",
      env: { TWILIO_PHONE_NUMBER: "+15555550100" },
    });
    assert.equal(sms.statusCallback, undefined);
    assert.equal(sms.mediaUrl, undefined);

    const mms = buildTwilioMessagePayload({
      to: "+17205550100",
      body: "hello",
      mediaUrl: ["https://powalert.com/powalert.vcf"],
      env: {
        TWILIO_PHONE_NUMBER: "+15555550100",
        TWILIO_STATUS_CALLBACK_URL: "https://powderhoundmern.onrender.com/api/sms/status",
      },
    });
    assert.deepEqual(mms.mediaUrl, ["https://powalert.com/powalert.vcf"]);
    assert.equal(mms.statusCallback, "https://powderhoundmern.onrender.com/api/sms/status");
  });

  it("builds the 21610 opt-out update", () => {
    assert.equal(isUnsubscribedRecipientError({ code: 21610 }), true);
    assert.equal(isUnsubscribedRecipientError({ code: "21610" }), true);
    assert.deepEqual(smsUnsubscribedUpdate(NOW), {
      $set: {
        "notificationsActive.phone": false,
        smsOptOut: { status: "out", keyword: "TWILIO_21610", at: NOW },
      },
    });
  });
});
