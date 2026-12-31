import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CATCHUP_CONTACT_CARD_COPY,
  EXISTING_ZERO_RESORT_COPY,
  ZERO_RESORT_NUDGE_COPY,
} from "../utils/welcomeSmsCopy.js";
import {
  DEFAULT_BATCH_SIZE,
  ZERO_RESORT_AUDIENCE,
  formatCatchupDryRun,
  isStormAlertWindow,
  liveSendBlockReason,
  parseCatchupArgs,
  runCatchupWave,
  sendWithBackoff,
  summarizeCatchup,
} from "../scripts/welcomeSmsCatchup.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-12-20T18:00:00.000Z"); // 11:00 AM America/Denver
const PHONE = "17205550100";

function user(overrides = {}) {
  return {
    _id: "catch-1",
    phoneNumber: PHONE,
    notificationsActive: { phone: true },
    resortPreference: { resorts: [] },
    welcome_vcard_sent_at: null,
    contact_card_sent_at: null,
    zero_resort_nudge_sent_at: null,
    ...overrides,
  };
}

function memoryUsers(initial) {
  const rows = initial.map((row) => ({ ...row }));
  return {
    rows,
    async findOneAndUpdate(query, update) {
      const row = rows.find((item) => String(item._id) === String(query._id));
      if (!row) return null;
      if (query["notificationsActive.phone"] === true && row.notificationsActive?.phone !== true) {
        return null;
      }
      const field = Object.keys(query).find((key) => key.endsWith("_at"));
      if (field) {
        const expected = query[field];
        if (expected && typeof expected === "object" && expected.$or) {
          if (row[field] != null) return null;
        } else if (expected instanceof Date || typeof expected === "string") {
          if (String(row[field]) !== String(expected) && row[field] !== expected) return null;
        } else if (row[field] != null && !(query.$or)) {
          // claim uses $or null/missing via spread; treat missing/null as claimable
        }
      }
      if (query.$or && field == null) {
        // claimTimestamp spreads unsetField which is $or on the timestamp
      }
      const unset = query.$or;
      if (unset) {
        const key = Object.keys(unset[0] || {})[0];
        if (key && row[key] != null) return null;
      }
      if (update?.$set) Object.assign(row, update.$set);
      return { ...row };
    },
    async updateOne(query, update) {
      const row = rows.find((item) => String(item._id) === String(query._id));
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

describe("catch-up args and dry-run", () => {
  it("defaults to dry-run and requires an explicit --live flag", () => {
    assert.deepEqual(parseCatchupArgs(["--wave=1"]), {
      live: false,
      dryRun: true,
      wave: 1,
      audience: "",
      batchSize: DEFAULT_BATCH_SIZE,
      overrideStormWindow: false,
      overrideQuietHours: false,
    });
    assert.equal(parseCatchupArgs(["--wave=2", "--live"]).live, true);
    assert.equal(parseCatchupArgs(["--wave=2", "--live"]).dryRun, false);
    assert.equal(parseCatchupArgs(["--audience=zero-resorts", "--batch-size", "25"]).audience, ZERO_RESORT_AUDIENCE);
    assert.equal(parseCatchupArgs(["--audience=zero-resorts", "--batch-size=10"]).batchSize, 10);
    assert.equal(parseCatchupArgs(["--wave=1", "--batch-size", "0"]).batchSize, null);
  });

  it("prints every required dry-run field and sends nothing", async () => {
    const users = [
      user(),
      user({ _id: "opt", phoneNumber: "17205550101", smsOptOut: { status: "out", keyword: "STOP" } }),
      user({ _id: "off", phoneNumber: "17205550102", notificationsActive: { phone: false } }),
      user({ _id: "bad", phoneNumber: "44111" }),
      user({
        _id: "fail",
        phoneNumber: "17205550103",
        smsOptOut: { status: "out", keyword: "TWILIO_21610" },
      }),
      user({ _id: "sent", phoneNumber: "17205550104", contact_card_sent_at: NOW }),
      user({ _id: "admin", phoneNumber: "17205550105", permissions: "admin" }),
    ];
    const summary = summarizeCatchup(users, 1, NOW);
    const report = formatCatchupDryRun(summary);
    assert.equal(summary.eligibleCount, 1);
    assert.equal(summary.body, CATCHUP_CONTACT_CARD_COPY);
    assert.equal(summary.attachesVcard, true);
    assert.equal(summary.segmentsPerMessage, 2);
    assert.equal(summary.totalSegments, 2);
    assert.equal(summary.batchSize, 25);
    assert.equal(summary.batches.length, 1);
    assert.equal(summary.batches[0][0].id, "catch-1");
    assert.equal(summary.batches[0][0].segment, "zero_resorts_never_messaged");
    assert.equal(summary.batches[0][0].body, CATCHUP_CONTACT_CARD_COPY);
    assert.match(report, /wave 1/);
    assert.match(report, /vcf attached: yes/);
    assert.match(report, /batch-size: 25/);
    assert.match(report, /eligible: 1/);
    assert.match(report, /opted_out: 1/);
    assert.match(report, /alerts_off: 1/);
    assert.match(report, /invalid_phone: 1/);
    assert.match(report, /previously_failed: 1/);
    assert.match(report, /already_sent: 1/);
    assert.match(report, /internal_or_test: 1/);
    assert.match(report, /segments per message: 2/);
    assert.match(report, /total segments: 2/);
    assert.match(report, /batch 1\/1 \(1\)/);
    assert.match(report, /user=catch-1 segment=zero_resorts_never_messaged/);
    assert.match(report, new RegExp(`message: ${CATCHUP_CONTACT_CARD_COPY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(report, /estimated cost USD:/);
    assert.match(report, /dry-run: no SMS or MMS sent/);
    assert.equal(report.includes(PHONE), false);
    assert.equal(report.includes("+1******0100"), false);
    assert.equal(/\+?1?\d{10}/.test(report), false);

    let sends = 0;
    const result = await runCatchupWave({
      users,
      wave: 1,
      live: false,
      now: NOW,
      send: async () => {
        sends += 1;
      },
      log: () => {},
    });
    assert.equal(result.dryRun, true);
    assert.equal(sends, 0);
  });

  it("limits wave 2 to users who got wave 1 at least 24h ago and still have 0 resorts", () => {
    const users = [
      user({
        contact_card_sent_at: new Date(NOW.getTime() - 25 * 60 * 60 * 1000),
      }),
      user({
        _id: "recent",
        phoneNumber: "17205550106",
        contact_card_sent_at: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
      }),
      user({
        _id: "hills",
        phoneNumber: "17205550107",
        contact_card_sent_at: new Date(NOW.getTime() - 25 * 60 * 60 * 1000),
        resortPreference: { resorts: ["hill"] },
      }),
    ];
    const summary = summarizeCatchup(users, 2, NOW);
    assert.equal(summary.eligibleCount, 1);
    assert.equal(summary.body, ZERO_RESORT_NUDGE_COPY);
    assert.equal(summary.attachesVcard, false);
    assert.equal(summary.skipped.wave1_too_recent, 1);
    assert.equal(summary.skipped.has_resorts, 1);
  });

  it("prints zero-resort audience batches with user ids and the settings copy", () => {
    const users = Array.from({ length: 26 }, (_, index) =>
      user({
        _id: `zr-${index + 1}`,
        phoneNumber: `1720555${String(1000 + index).slice(-4)}`,
      })
    );
    users.push(
      user({
        _id: "stop",
        phoneNumber: "17205550199",
        smsOptOut: { status: "out", keyword: "STOP" },
      }),
      user({
        _id: "hills",
        phoneNumber: "17205550198",
        resortPreference: { resorts: ["vail"] },
      })
    );
    const summary = summarizeCatchup(users, 0, NOW, {
      audience: ZERO_RESORT_AUDIENCE,
      batchSize: 25,
    });
    const report = formatCatchupDryRun(summary);
    assert.equal(summary.eligibleCount, 26);
    assert.equal(summary.body, EXISTING_ZERO_RESORT_COPY);
    assert.equal(summary.attachesVcard, false);
    assert.equal(summary.batches.length, 2);
    assert.equal(summary.batches[0].length, 25);
    assert.equal(summary.batches[1].length, 1);
    assert.equal(summary.skipped.opted_out, 1);
    assert.equal(summary.skipped.has_resorts, 1);
    assert.match(report, /audience zero-resorts/);
    assert.match(report, /batch 1\/2 \(25\)/);
    assert.match(report, /batch 2\/2 \(1\)/);
    assert.match(report, /user=zr-1 segment=zero_resorts_never_messaged/);
    assert.match(report, /user=zr-26 segment=zero_resorts_never_messaged/);
    assert.match(report, /powalert\.com\/settings\?section=hills/);
    assert.equal(report.includes("1720555"), false);
    assert.equal(report.includes("user=stop"), false);
  });
});

describe("catch-up live send", () => {
  it("sends wave 1 MMS, logs the SID, and records 21610", async () => {
    const store = memoryUsers([user()]);
    const sends = [];
    const logs = [];
    const result = await runCatchupWave({
      users: store.rows,
      wave: 1,
      live: true,
      now: NOW,
      env: { WELCOME_SMS_CATCHUP_INTERVAL_MS: "0" },
      UserModel: store,
      send: async (to, body, options) => {
        sends.push({ to, body, options });
        return { sid: "SM_WAVE1", status: "queued", errorCode: null };
      },
      sleep: async () => {},
      log: (line) => logs.push(String(line)),
    });
    assert.equal(result.sent, 1);
    assert.equal(sends[0].body, CATCHUP_CONTACT_CARD_COPY);
    assert.deepEqual(sends[0].options.mediaUrl, ["https://powalert.com/powalert.vcf"]);
    assert.ok(store.rows[0].contact_card_sent_at);
    assert.match(logs.join("\n"), /SM_WAVE1/);

    const unsub = memoryUsers([user({ _id: "u2", phoneNumber: "17205550108" })]);
    await runCatchupWave({
      users: unsub.rows,
      wave: 1,
      live: true,
      now: NOW,
      env: { WELCOME_SMS_CATCHUP_INTERVAL_MS: "0" },
      UserModel: unsub,
      send: async () => {
        const error = new Error("unsubscribed");
        error.code = 21610;
        throw error;
      },
      sleep: async () => {},
      log: () => {},
    });
    assert.equal(unsub.rows[0].smsOptOut.keyword, "TWILIO_21610");
    assert.equal(unsub.rows[0].notificationsActive.phone, false);
  });

  it("backs off on HTTP 429 and then succeeds", async () => {
    let attempts = 0;
    const sleeps = [];
    const result = await sendWithBackoff(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          const error = new Error("rate limited");
          error.status = 429;
          throw error;
        }
        return { sid: "SM_OK" };
      },
      {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        log: () => {},
      }
    );
    assert.equal(result.sid, "SM_OK");
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
  });

  it("sends wave 2 as plain SMS after wave 1 is at least 24h old", async () => {
    const store = memoryUsers([
      user({
        contact_card_sent_at: new Date(NOW.getTime() - 25 * 60 * 60 * 1000),
      }),
    ]);
    const sends = [];
    const result = await runCatchupWave({
      users: store.rows,
      wave: 2,
      live: true,
      now: NOW,
      env: { WELCOME_SMS_CATCHUP_INTERVAL_MS: "0" },
      UserModel: store,
      send: async (to, body, options) => {
        sends.push({ to, body, options });
        return { sid: "SM_WAVE2", status: "queued" };
      },
      sleep: async () => {},
      log: () => {},
    });
    assert.equal(result.sent, 1);
    assert.equal(sends[0].body, ZERO_RESORT_NUDGE_COPY);
    assert.equal(sends[0].options.mediaUrl, undefined);
    assert.ok(store.rows[0].zero_resort_nudge_sent_at);
  });

  it("refuses live sends in the 7:30 AM MT storm window unless overridden", () => {
    const storm = new Date("2026-12-20T14:30:00.000Z"); // 7:30 AM MST
    assert.equal(isStormAlertWindow(storm), true);
    assert.equal(liveSendBlockReason(storm, { overrideStormWindow: false, overrideQuietHours: true }), "storm_window");
    assert.equal(
      liveSendBlockReason(storm, { overrideStormWindow: true, overrideQuietHours: true }),
      null
    );
    assert.equal(isStormAlertWindow(NOW), false);
  });
});

describe("catch-up CLI", () => {
  it("stays dry-run by default and does not need production access to refuse a missing URI", async () => {
    const script = readFileSync(join(root, "scripts/welcomeSmsCatchup.js"), "utf8");
    const readme = readFileSync(join(root, "README.md"), "utf8");
    assert.match(script, /--live needs Colin's yes/);
    assert.match(script, /Dry-run is the default/);
    assert.match(readme, /ENABLE_WELCOME_SMS_CRON/);
    assert.match(readme, /ENABLE_WELCOME_NUDGE_CRON/);
    assert.match(readme, /node scripts\/welcomeSmsCatchup.js --wave=1 --dry-run --batch-size 25/);
    assert.match(readme, /--audience=zero-resorts/);
    assert.match(readme, /powalert\.com\/settings\?section=hills/);
    assert.match(script, /DEFAULT_BATCH_SIZE = 25/);

    const child = spawn(process.execPath, ["scripts/welcomeSmsCatchup.js", "--audience=zero-resorts", "--dry-run", "--batch-size", "25"], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, MONGODB_URI: "" },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(code, 1);
    assert.match(stderr, /MONGODB_URI is not set/);
    assert.match(stderr, /prod DB access/);
  });
});
