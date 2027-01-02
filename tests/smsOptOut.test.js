import assert from "node:assert/strict";
import { test } from "node:test";
import twilio from "twilio";
import { createInboundSmsHandler, EMPTY_TWIML } from "../utils/smsInbound.js";
import { createSmsStatusHandler } from "../utils/smsStatus.js";

process.env.TWILIO_ACCOUNT_SID ||= "AC_unit_test";
process.env.TWILIO_AUTH_TOKEN ||= "unit-test-token";
const { createSmsSender } = await import("../utils/twilioService.js");
const { buildTwilioMessagePayload } = await import("../utils/twilioPayload.js");
const { User } = await import("../models/users.model.js");

const from = "+13035550123";
const url = "https://example.org/api/sms/inbound";
const token = "unit-test-token";
const skipped = { skipped: true, reason: "sms_opted_out" };

function get(row, key) {
  return key.split(".").reduce((value, part) => value?.[part], row);
}
function matches(row, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some(part => matches(row, part));
    const actual = get(row, key);
    if (expected instanceof RegExp) return expected.test(actual ?? "");
    if (expected && typeof expected === "object" && "$ne" in expected) return actual !== expected.$ne;
    return actual === expected;
  });
}
function apply(row, update) {
  for (const [key, value] of Object.entries(update.$set || {})) {
    const parts = key.split(".");
    let target = row;
    for (const part of parts.slice(0, -1)) target = target[part] ??= {};
    target[parts.at(-1)] = value;
  }
  for (const key of Object.keys(update.$unset || {})) delete row[key];
}

function fixture() {
  const rows = [from, "13035550123", "3035550123", "(303) 555-0123", "+443035550123"]
    .map(phoneNumber => ({ phoneNumber, notificationsActive: { phone: true } }));
  const users = {
    exists: async filter => rows.some(row => matches(row, filter)),
    find: async filter => rows.filter(row => matches(row, filter)),
    async updateMany(filter, update) {
      for (const row of rows.filter(row => matches(row, filter))) apply(row, update);
    },
  };
  const env = { TWILIO_WEBHOOK_URL: url };
  const records = new Map();
  const blocks = {
    exists: async ({ _id }) => records.has(_id),
    async updateOne({ _id }, update, options) {
      assert.equal(options.upsert, true);
      if (!records.has(_id)) {
        const record = {};
        apply(record, { $set: { ...(update.$setOnInsert || {}), ...(update.$set || {}) } });
        records.set(_id, record);
      } else apply(records.get(_id), update);
    },
    deleteOne: async ({ _id }) => records.delete(_id),
  };
  const deps = {
    findUsers: users.find,
    updateUsers: (...args) => users.updateMany(...args),
    authToken: () => token,
    validateRequest: (...args) => twilio.validateRequest(...args),
    blocks,
    env,
  };
  const inboundHandler = createInboundSmsHandler(deps);
  const statusHandler = createSmsStatusHandler(deps);
  async function request(handler, body, signedUrl = url, valid = true) {
    const signature = valid ? twilio.getExpectedTwilioSignature(token, signedUrl, body) : "invalid";
    const headers = { host: "example.org", "x-forwarded-proto": "https", "x-twilio-signature": signature };
    const req = {
      body, protocol: "https", originalUrl: new URL(signedUrl).pathname,
      get: key => headers[key.toLowerCase()],
    };
    const res = {
      status(code) { this.code = code; return this; },
      type() { return this; },
      send(body) { return { code: this.code, body }; },
    };
    return handler(req, res);
  }
  const inbound = (Body, extra = {}, valid = true) =>
    request(inboundHandler, { From: from, Body, ...extra }, url, valid);
  const status = (To, ErrorCode = "21610", valid = true) =>
    request(statusHandler, { To, ErrorCode }, "https://example.org/api/sms/status", valid);
  const sender = (send = async () => "accepted") => createSmsSender(users, send, blocks);
  return { rows, users, env, records, blocks, deps, inbound, status, sender, request, inboundHandler };
}

const out = row => row?.smsOptOut?.status === "out";

for (const keyword of ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]) {
  test("signed " + keyword + " updates all US formats only", async () => {
    const f = fixture();
    assert.deepEqual(await f.inbound("  " + keyword.toLowerCase() + " please "), { code: 200, body: EMPTY_TWIML });
    for (const row of f.rows.slice(0, 4)) {
      assert.equal(row.smsOptOut.status, "out");
      assert.equal(row.smsOptOut.keyword, keyword);
      assert.equal(row.notificationsActive.phone, false);
      assert.ok(row.smsOptOut.at instanceof Date);
      assert.equal(row.smsOptedOut, undefined);
    }
    assert.equal(f.rows[4].smsOptOut, undefined);
    assert.equal(f.records.get(from).smsOptOutKeyword, keyword);
  });
}

for (const keyword of ["START", "UNSTOP", "YES"]) {
  test(keyword + " clears persistent suppression and restores phone alerts", async () => {
    const f = fixture();
    f.env.TWILIO_WEBHOOK_SEND_REPLY = "true";
    assert.match((await f.inbound("STOP")).body, /Reply START/);
    assert.match((await f.inbound(keyword)).body, /Reply STOP/);
    assert.equal(f.records.size, 0);
    for (const row of f.rows.slice(0, 4)) {
      assert.equal(row.smsOptOut.status, "in");
      assert.equal(row.notificationsActive.phone, true);
    }
  });
}

test("HELP uses optional replies and Advanced Opt-Out avoids duplicates", async () => {
  const f = fixture();
  assert.equal((await f.inbound("HELP")).body, EMPTY_TWIML);
  f.env.TWILIO_WEBHOOK_SEND_REPLY = "true";
  for (const word of ["HELP", "INFO"]) {
    assert.match((await f.inbound(word)).body, /<Message>PowAlert.*hello@powalert.com.*STOP/);
  }
  await f.inbound("stopping");
  assert.equal(out(f.rows[0]), false);
  assert.equal((await f.inbound("cancel", { OptOutType: "STOP" })).body, EMPTY_TWIML);
  assert.equal(f.rows[0].smsOptOut.keyword, "CANCEL");
});

test("webhook always requires a valid signature and honors a pinned URL", async () => {
  const f = fixture();
  f.env.TWILIO_VALIDATE_SIGNATURE = "false";
  for (const mode of [undefined, "production", "test"]) {
    f.env.NODE_ENV = mode;
    assert.equal((await f.inbound("STOP", {}, false)).code, 403);
  }
  for (const pinned of [url + "?other=1", "http://example.org/api/sms/inbound"]) {
    f.env.TWILIO_WEBHOOK_URL = pinned;
    assert.equal((await f.inbound("STOP")).code, 403);
  }
  assert.equal(f.records.size, 0);
  delete f.env.TWILIO_WEBHOOK_URL;
  assert.equal((await f.inbound("STOP")).code, 200);
  assert.equal(out(f.rows[0]), true);
});

test("opt-outs already recorded by main block every sender", async () => {
  const f = fixture();
  f.rows[2].smsOptOut = { status: "out", keyword: "STOP" };
  const send = f.sender(() => assert.fail("unexpected SMS"));
  assert.deepEqual(await send(from, "storm"), skipped);
});

test("21610 persists across messages and preserves MMS payload options", async () => {
  const f = fixture();
  assert.equal(new User().smsOptOut, undefined);
  let calls = 0;
  const send = f.sender(async (to, body, options) => {
    const payload = buildTwilioMessagePayload({
      to, body, mediaUrl: options.mediaUrl,
      env: { TWILIO_PHONE_NUMBER: "+15550000000", TWILIO_STATUS_CALLBACK_URL: "https://example.org/api/sms/status" },
    });
    assert.deepEqual(payload.mediaUrl, ["https://example.org/card.vcf"]);
    assert.equal(payload.statusCallback, "https://example.org/api/sms/status");
    if (++calls === 1) throw Object.assign(new Error(), { code: "21610" });
    return "accepted";
  });
  const options = { mediaUrl: ["https://example.org/card.vcf"] };
  await assert.rejects(send("3035550123", "storm", options), { code: "21610" });
  for (const row of f.rows.slice(0, 4)) {
    assert.equal(row.smsOptOut.status, "out");
    assert.equal(row.smsOptOut.keyword, "TWILIO_21610");
    assert.equal(row.notificationsActive.phone, false);
  }
  assert.deepEqual(await send(from, "storm", options), skipped);
  assert.equal(calls, 1);
  await f.inbound("START");
  assert.equal(await send(from, "storm", options), "accepted");
});

test("signed status callback stores unknown numbers in the suppression list", async () => {
  const f = fixture();
  f.rows.length = 0;
  assert.equal((await f.status(from, "21610", false)).code, 403);
  assert.equal((await f.status(from, "30003")).code, 200);
  assert.equal(f.records.size, 0);
  assert.equal((await f.status(from)).code, 200);
  assert.equal(f.records.get(from).smsOptOutErrorCode, 21610);
});

test("clear revocations override even a signed START", async () => {
  const f = fixture();
  for (const [message, keyword] of [
    ["OPT OUT", "OPTOUT"], ["Opt-out", "OPTOUT"], ["STOP ALL", "STOPALL"],
    ["STOP!", "STOP"], ["STOP.", "STOP"], ['"STOP"', "STOP"],
    ["Please stop", "STOP"], ["please unsubscribe", "UNSUBSCRIBE"],
    ["stop texting me", "STOP"], ["YES please stop texting me", "STOP"],
    ["YES, cancel", "CANCEL"], ["YES I said STOP", "STOP"],
    ["I do not want these messages please stop", "STOP"], ["START please opt out", "OPTOUT"],
  ]) {
    await f.inbound("START");
    await f.inbound(message);
    assert.equal(out(f.rows[0]), true, message);
    assert.equal(f.rows[0].smsOptOut.keyword, keyword);
    await f.inbound(message, { OptOutType: "START" });
    assert.equal(out(f.rows[0]), true, message);
  }
});

test("negation and incidental references leave consent unchanged", async () => {
  const f = fixture();
  for (const message of ["don't stop", "Please don’t stop texting me", "do not unsubscribe",
    "I don't want to opt out", "when does the storm end?", "nonstop"]) {
    await f.inbound(message);
    assert.equal(f.rows[0].smsOptOut, undefined, message);
  }
});

test("only whole commands or signed START metadata resume alerts", async () => {
  const f = fixture();
  await f.inbound("STOP");
  for (const message of ["YES please", "START stopping these alerts", "UNSTOP now", "YES! ok"]) {
    await f.inbound(message);
    assert.equal(out(f.rows[0]), true, message);
  }
  assert.equal((await f.inbound("custom", { OptOutType: "START" }, false)).code, 403);
  assert.equal(out(f.rows[0]), true);
  await f.inbound("custom", { OptOutType: "start" });
  assert.equal(out(f.rows[0]), false);
  for (const message of [" yEs! ", "start.", " UnStop!! "]) {
    await f.inbound("STOP");
    await f.inbound(message);
    assert.equal(out(f.rows[0]), false, message);
  }
});

test("malformed signed consent messages fail without writing consent", async () => {
  const f = fixture();
  assert.equal((await f.request(f.inboundHandler, { From: "abc123", Body: "STOP" })).code, 400);
  const res = {
    status(code) { this.code = code; return this; },
    type() { return this; },
    send() { return { code: this.code }; },
  };
  const handler = createInboundSmsHandler({
    ...f.deps, validateRequest: () => true,
  });
  for (const body of [undefined, null, [], "STOP", { Body: "STOP" }, { From: from, Body: ["STOP"] },
    { From: from, Body: "YES", OptOutType: {} }]) {
    const result = await handler({ body, get: () => "signature" }, res);
    assert.equal(result.code, 400);
  }
  assert.equal(f.records.size, 0);
});

test("suppression survives deletion and covers unknown numbers until START", async () => {
  const f = fixture();
  const send = f.sender();
  await f.inbound("STOP");
  f.rows.length = 0;
  f.rows.push({ phoneNumber: "3035550123" });
  assert.deepEqual(await send(f.rows[0].phoneNumber, "storm"), skipped);
  f.rows.length = 0;
  await f.inbound("START");
  await f.inbound("STOP");
  f.rows.push({ phoneNumber: "13035550123" });
  assert.deepEqual(await send(from, "storm"), skipped);
  await f.inbound("START");
  assert.equal(await send(from, "storm"), "accepted");
});

test("in-flight 21610 preserves the webhook audit on both records", async () => {
  const f = fixture();
  let audit;
  const send = f.sender(async () => {
    await f.inbound("Please stop");
    audit = structuredClone(f.records.get(from));
    throw Object.assign(new Error(), { code: 21610 });
  });
  await assert.rejects(send(from, "storm"), { code: 21610 });
  await f.status(from);
  assert.equal(audit.smsOptOutKeyword, "STOP");
  assert.deepEqual(f.records.get(from), audit);
  assert.equal(f.rows[0].smsOptOut.keyword, "STOP");
});

test("international destinations are separate and blank numbers fail closed", async () => {
  const f = fixture();
  const send = f.sender(async to => to);
  await f.inbound("STOP");
  assert.equal(await send("+443035550123", "storm"), "+443035550123");
  await assert.rejects(send("", "storm"), /Invalid SMS destination/);
});

test("database failures fail closed and failed webhooks return 500", async () => {
  const f = fixture();
  const failed = f.sender(async () => { throw new Error("transport"); });
  await assert.rejects(failed(from, "storm"), /transport/);
  f.users.updateMany = async () => { throw new Error("database"); };
  for (const word of ["STOP", "START"]) {
    assert.equal((await f.inbound(word)).code, 500);
    assert.deepEqual(await failed(from, "storm"), skipped);
  }
  f.blocks.exists = async () => { throw new Error("lookup failed"); };
  await assert.rejects(failed(from, "storm"), /lookup failed/);
});
