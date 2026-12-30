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
    && (filter.smsOptedOut?.$ne ? row.smsOptedOut !== true
      : filter.smsOptedOut === undefined || row.smsOptedOut === filter.smsOptedOut));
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
  const records = new Map();
  const blocks = {
    exists: ({ _id }) => records.has(_id),
    updateOne({ _id }, update, options) {
      assert.equal(options.upsert, true);
      if (update.$set || !records.has(_id)) records.set(_id, update.$set || update.$setOnInsert);
    },
    deleteOne: ({ _id }) => records.delete(_id),
  };
  const sender = send => createSmsSender(users, send, blocks);
  const handler = createInboundSms(users, env, blocks);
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
  return { rows, users, env, inbound, sender, records, handler, blocks };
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
  const { sender, rows } = fixture();
  const send = sender(() => assert.fail("unexpected SMS"));
  assert.deepEqual(await send(from, "storm", { smsOptedOut: true }), skipped);
  rows[2].smsOptedOut = true;
  assert.deepEqual(await send(from, "storm", rows[0]), skipped);
});

test("legacy users can receive alerts until 21610, then stay suppressed until START", async () => {
  assert.equal(new User().smsOptedOut, false);
  const { sender, inbound, rows } = fixture();
  let calls = 0;
  const send = sender(({ to }) => {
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
  const { users, rows, inbound, sender } = fixture();
  const send = sender(() => { throw new Error("transport"); });
  await assert.rejects(send(from, "storm"), /transport/);
  assert.equal(rows[0].smsOptedOut, undefined);
  users.exists = users.updateMany = () => { throw new Error("database"); };
  await assert.rejects(send(from, "storm"), /database/);
  assert.equal((await inbound("STOP")).code, 500);
});

test("clear revocations override even a signed START", async () => {
  const { inbound, rows } = fixture();
  for (const [message, keyword] of [
    ["OPT OUT", "OPTOUT"], ["Opt-out", "OPTOUT"], ["STOP ALL", "STOPALL"],
    ["STOP!", "STOP"], ["STOP.", "STOP"], ['"STOP"', "STOP"],
    ["Please stop", "STOP"], ["please unsubscribe", "UNSUBSCRIBE"],
    ["stop texting me", "STOP"], ["YES please stop texting me", "STOP"],
    ["YES, cancel", "CANCEL"], ["YES I said STOP", "STOP"],
    ["I do not want these messages please stop", "STOP"], ["START please opt out", "OPTOUT"],
  ]) {
    await inbound("START");
    await inbound(message);
    assert.equal(rows[0].smsOptedOut, true, message);
    assert.equal(rows[0].smsOptOutKeyword, keyword);
    await inbound(message, { OptOutType: "START" });
    assert.equal(rows[0].smsOptedOut, true, message);
  }
});

test("negation and incidental references leave consent unchanged", async () => {
  const { inbound, rows } = fixture();
  for (const message of ["don't stop", "Please don’t stop texting me", "do not unsubscribe",
    "I don't want to opt out", "when does the storm end?", "nonstop"]) {
    await inbound(message);
    assert.equal(rows[0].smsOptedOut, undefined, message);
  }
});

test("only whole commands or signed START metadata resume alerts", async () => {
  const { inbound, rows, env } = fixture();
  await inbound("STOP");
  for (const message of ["YES please", "START stopping these alerts", "UNSTOP now", "YES! ok"]) {
    await inbound(message);
    assert.equal(rows[0].smsOptedOut, true, message);
  }
  env.NODE_ENV = "test";
  env.TWILIO_VALIDATE_SIGNATURE = "false";
  await inbound("custom", { OptOutType: "START" }, false);
  assert.equal(rows[0].smsOptedOut, true);
  await inbound("custom", { OptOutType: " start " });
  assert.equal(rows[0].smsOptedOut, false);
  for (const message of [" yEs! ", "start.", " UnStop!! "]) {
    await inbound("STOP");
    await inbound(message);
    assert.equal(rows[0].smsOptedOut, false, message);
  }
});

test("malformed forms fail without writing consent", async () => {
  const { handler, env, records } = fixture();
  env.NODE_ENV = "development";
  env.TWILIO_VALIDATE_SIGNATURE = "false";
  for (const body of [undefined, null, [], "STOP", {}, { From: from, Body: ["STOP"] },
    { From: from, Body: "YES", OptOutType: {} }, { From: "abc123", Body: "STOP" }]) {
    assert.equal(await handler({ body, get: () => undefined }, { sendStatus: code => code }), 400);
  }
  assert.equal(records.size, 0);
});

test("production requires the exact pinned URL and logs only the rejection event", async t => {
  const { env, inbound } = fixture();
  const warn = t.mock.method(console, "warn", () => {});
  env.NODE_ENV = "production";
  delete env.TWILIO_WEBHOOK_URL;
  assert.equal((await inbound("STOP")).code, 403);
  env.TWILIO_WEBHOOK_URL = url + "?other=1";
  assert.equal((await inbound("STOP")).code, 403);
  env.TWILIO_WEBHOOK_URL = url;
  assert.equal((await inbound("STOP", {}, false)).code, 403);
  assert.equal((await inbound("STOP")).code, 200);
  assert.equal(warn.mock.callCount(), 3);
  for (const call of warn.mock.calls) {
    assert.deepEqual(call.arguments, [{ event: "sms_webhook_signature_rejected" }]);
  }
});

test("suppression survives deletion and covers unknown numbers until START", async () => {
  const { rows, sender, inbound } = fixture();
  const send = sender(() => "accepted");
  await inbound("STOP");
  rows.length = 0;
  rows.push({ phoneNumber: "3035550123" });
  assert.deepEqual(await send(rows[0].phoneNumber, "storm"), skipped);
  rows.length = 0;
  await inbound("START");
  await inbound("STOP");
  rows.push({ phoneNumber: "13035550123" });
  assert.deepEqual(await send(from, "storm"), skipped);
  await inbound("START");
  assert.equal(await send(from, "storm"), "accepted");
});

test("an in-flight 21610 preserves the webhook audit on both records", async () => {
  const { rows, sender, inbound, records } = fixture();
  let audit;
  const send = sender(async () => {
    await inbound("Please stop");
    audit = { ...records.get(from) };
    throw Object.assign(new Error(), { code: 21610 });
  });
  assert.deepEqual(await send(from, "storm"), skipped);
  assert.equal(audit.smsOptOutKeyword, "STOP");
  assert.deepEqual(records.get(from), audit);
  assert.deepEqual(rows[0], { phoneNumber: from, smsOptedOut: true, ...audit });
});

test("international destinations keep their country code and blank numbers fail closed", async () => {
  const { sender } = fixture();
  const send = sender(({ to }) => to);
  assert.equal(await send("44 7700 900123", "storm"), "+447700900123");
  await assert.rejects(send("", "storm"), /Invalid SMS destination/);
});

test("failed user writes leave the phone blocked for STOP and START", async () => {
  const { users, inbound, sender } = fixture();
  const send = sender(() => assert.fail("unexpected SMS"));
  users.updateMany = () => { throw new Error("database"); };
  for (const message of ["STOP", "START"]) {
    assert.equal((await inbound(message)).code, 500);
    assert.deepEqual(await send(from, "storm"), skipped);
  }
});

test("a failed phone lookup prevents sending", async () => {
  const { blocks, sender } = fixture();
  blocks.exists = () => { throw new Error("lookup failed"); };
  const send = sender(() => assert.fail("unexpected SMS"));
  await assert.rejects(send(from, "storm"), /lookup failed/);
});
