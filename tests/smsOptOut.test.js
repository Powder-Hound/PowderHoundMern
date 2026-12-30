import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import twilio from "twilio";
import { createInboundSms } from "../controllers/twilioSms.controller.js";
import { createSmsSender } from "../utils/twilioService.js";
import { User } from "../models/users.model.js";

const from = "+13035550123";
const url = "https://example.org/api/webhooks/twilio/sms";
const skipped = { skipped: true, reason: "sms_opted_out" };

function fixture() {
  const rows = [from, "13035550123", "3035550123", "(303) 555-0123", "+443035550123"]
    .map(phoneNumber => ({ phoneNumber }));
  const matches = filter => rows.filter(row => filter.phoneNumber.test(row.phoneNumber)
    && (filter.smsOptedOut === undefined || row.smsOptedOut === filter.smsOptedOut));
  const users = {
    exists: filter => matches(filter).length > 0,
    updateMany(filter, update) {
      for (const row of matches(filter)) {
        Object.assign(row, update.$set);
        for (const key of Object.keys(update.$unset || {})) delete row[key];
      }
    },
  };
  const env = { TWILIO_AUTH_TOKEN: randomUUID(), TWILIO_WEBHOOK_URL: url };
  const handler = createInboundSms(users, env);
  async function inbound(Body, extra = {}, valid = true) {
    const body = { From: from, Body, ...extra };
    const signature = twilio.getExpectedTwilioSignature(env.TWILIO_AUTH_TOKEN, url, body);
    const req = {
      body, protocol: "https", originalUrl: "/api/webhooks/twilio/sms",
      get: key => key === "host" ? "example.org" : valid ? signature : "invalid",
    };
    const res = {
      sendStatus(code) { return { code }; },
      status(code) { this.code = code; return this; },
      type(type) { this.mime = type; return this; },
      send(xml) { return { code: this.code, mime: this.mime, xml }; },
    };
    return handler(req, res);
  }
  return { rows, users, env, inbound };
}

for (const keyword of ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]) {
  test(`signed ${keyword} updates all US formats only`, async () => {
    const { rows, inbound } = fixture();
    assert.deepEqual(await inbound("  " + keyword.toLowerCase() + " please "), {
      code: 200, mime: "text/xml", xml: '<?xml version="1.0" encoding="UTF-8"?><Response/>',
    });
    for (const row of rows.slice(0, 4)) {
      assert.equal(row.smsOptedOut, true);
      assert.equal(row.smsOptOutKeyword, keyword);
      assert.equal(row.smsOptOutSource, "twilio_webhook");
      assert.ok(row.smsOptedOutAt instanceof Date);
    }
    assert.equal(rows[4].smsOptedOut, undefined);
  });
}

for (const keyword of ["START", "UNSTOP", "YES"]) {
  test(keyword + " restores eligibility", async () => {
    const { rows, inbound, env } = fixture();
    env.TWILIO_WEBHOOK_SEND_REPLY = "true";
    assert.match((await inbound("STOP")).xml, /Reply START/);
    assert.match((await inbound(keyword)).xml, /Reply STOP/);
    for (const row of rows.slice(0, 4)) {
      assert.equal(row.smsOptedOut, false);
      assert.ok(row.smsOptedInAt instanceof Date);
    }
  });
}

test("HELP and INFO use optional replies, Advanced Opt-Out avoids duplicates", async () => {
  const { inbound, env, rows } = fixture();
  delete env.TWILIO_WEBHOOK_URL;
  env.TWILIO_WEBHOOK_SEND_REPLY = "true";
  for (const word of ["HELP", "INFO"]) {
    assert.match((await inbound(word)).xml, /<Message>PowAlert.*hello@powalert.com.*STOP/);
  }
  await inbound("stopping");
  assert.equal(rows[0].smsOptedOut, undefined);
  assert.match((await inbound("cancel", { OptOutType: "STOP" })).xml, /<Response\/>/);
  assert.equal(rows[0].smsOptOutKeyword, "CANCEL");
});

test("rejects invalid signatures unless explicitly disabled in local tests", async () => {
  const { inbound, env, rows } = fixture();
  env.TWILIO_VALIDATE_SIGNATURE = "false";
  for (const mode of [undefined, "production"]) {
    env.NODE_ENV = mode;
    assert.equal((await inbound("STOP", {}, false)).code, 403);
    assert.equal(rows[0].smsOptedOut, undefined);
  }
  env.NODE_ENV = "test";
  assert.equal((await inbound("STOP", {}, false)).code, 200);
});

test("storm SMS checks both the cron user and other records before sending", async () => {
  const { users, rows } = fixture();
  const send = createSmsSender(users, () => assert.fail("unexpected SMS"));
  assert.deepEqual(await send(from, "storm", { smsOptedOut: true }), skipped);
  rows[2].smsOptedOut = true;
  assert.deepEqual(await send(from, "storm", rows[0]), skipped);
});

test("legacy users can receive alerts until 21610, then stay suppressed until START", async () => {
  assert.equal(new User().smsOptedOut, false);
  const { users, inbound, rows } = fixture();
  let calls = 0;
  const send = createSmsSender(users, ({ to }) => {
    assert.equal(to, from);
    if (++calls === 1) throw Object.assign(new Error(), { code: "21610" });
    return "accepted";
  });
  assert.deepEqual(await send("3035550123", "storm"), skipped);
  for (const row of rows.slice(0, 4)) {
    assert.equal(row.smsOptedOut, true);
    assert.equal(row.smsOptOutSource, "twilio_21610");
    assert.equal(row.smsOptOutErrorCode, 21610);
    assert.ok(row.smsOptedOutAt instanceof Date);
  }
  assert.deepEqual(await send(from, "storm"), skipped);
  assert.equal(calls, 1);
  await inbound("START");
  assert.equal(await send(from, "storm"), "accepted");
});

test("other failures propagate and database failures fail closed", async () => {
  const { users, rows, inbound } = fixture();
  const send = createSmsSender(users, () => { throw new Error("transport"); });
  await assert.rejects(send(from, "storm"), /transport/);
  assert.equal(rows[0].smsOptedOut, undefined);
  users.exists = users.updateMany = () => { throw new Error("database"); };
  await assert.rejects(send(from, "storm"), /database/);
  assert.equal((await inbound("STOP")).code, 500);
});
