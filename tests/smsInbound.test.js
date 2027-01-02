import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import twilio from "twilio";
import { User } from "../models/users.model.js";
import { createInboundSmsHandler, EMPTY_TWIML, inboundRequestUrl } from "../utils/smsInbound.js";
import {
  classifySmsKeyword,
  shouldSendStormSms,
  SMS_OPT_IN_KEYWORDS,
  SMS_OPT_OUT_KEYWORDS,
  smsKeywordUpdate,
  userPhoneQuery,
} from "../utils/smsOptOut.js";

const root = dirname(fileURLToPath(import.meta.url));
const TOKEN = "unit-test-token";
const WEBHOOK = "https://powderhoundmern.onrender.com/api/sms/inbound";
const FROM = "+15005550006";
const STORED = "15005550006";
const NOW = new Date("2026-12-15T14:30:00.000Z");

function signature(params, url = WEBHOOK) {
  return twilio.getExpectedTwilioSignature(TOKEN, url, params);
}

function request({ body, signature: sig, url = "/api/sms/inbound" }) {
  const headers = {
    host: "powderhoundmern.onrender.com",
    "x-forwarded-proto": "https",
    "x-twilio-signature": sig || "",
  };
  return {
    body,
    headers,
    protocol: "https",
    originalUrl: url,
    get(name) {
      return headers[name.toLowerCase()] || "";
    },
  };
}

function response() {
  return {
    statusCode: 200,
    contentType: "",
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    type(value) {
      this.contentType = value;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

function handlerFor(users) {
  const updates = [];
  const handler = createInboundSmsHandler({
    findUsers: async (query) => {
      const clauses = query.$or || [query];
      return users.filter((user) =>
        clauses.some((clause) => clause.phoneNumber && clause.phoneNumber === user.phoneNumber)
      );
    },
    updateUsers: async (query, update) => {
      updates.push({ query, update });
      return { modifiedCount: users.length };
    },
    authToken: () => TOKEN,
    validateRequest: (...args) => twilio.validateRequest(...args),
    now: () => NOW,
  });
  return { handler, updates };
}

async function post(users, params, sig) {
  const { handler, updates } = handlerFor(users);
  const res = response();
  await handler(request({ body: params, signature: sig ?? signature(params) }), res);
  return { res, updates };
}

describe("inbound SMS keywords", () => {
  it("classifies every opt-out keyword and the standard opt-in keywords", () => {
    for (const keyword of SMS_OPT_OUT_KEYWORDS) {
      assert.equal(classifySmsKeyword(`  ${keyword.toLowerCase()}  `).action, "out");
      assert.equal(classifySmsKeyword(keyword).keyword, keyword);
    }
    assert.deepEqual(SMS_OPT_OUT_KEYWORDS, [
      "STOP",
      "STOPALL",
      "UNSUBSCRIBE",
      "CANCEL",
      "END",
      "QUIT",
    ]);
    for (const keyword of SMS_OPT_IN_KEYWORDS) {
      assert.equal(classifySmsKeyword(keyword).action, "in");
    }
    assert.deepEqual(SMS_OPT_IN_KEYWORDS, ["START", "UNSTOP", "YES"]);
    assert.equal(classifySmsKeyword("hello").action, null);
    assert.equal(classifySmsKeyword("STOP please").action, null);
    assert.equal(classifySmsKeyword("STOP.").action, null);
    assert.equal(classifySmsKeyword("").action, null);
  });

  it("looks users up by the stored digit form of an E.164 From", () => {
    const query = userPhoneQuery(FROM);
    assert.deepEqual(query, {
      $or: [{ phoneNumber: STORED }, { phoneNumber: FROM }],
    });
  });

  it("records each opt-out keyword and turns phone alerts off", async () => {
    for (const keyword of SMS_OPT_OUT_KEYWORDS) {
      const params = { From: FROM, Body: keyword === "STOP" ? "  stop  " : keyword };
      const { res, updates } = await post([{ phoneNumber: STORED }], params);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, EMPTY_TWIML);
      assert.equal(res.contentType, "text/xml");
      assert.equal(updates.length, 1);
      assert.deepEqual(updates[0].update, smsKeywordUpdate("out", keyword, NOW));
      assert.equal(updates[0].update.$set["notificationsActive.phone"], false);
      assert.equal(updates[0].update.$set.smsOptOut.status, "out");
    }
  });

  it("records START, UNSTOP, and YES and turns phone alerts back on", async () => {
    for (const keyword of SMS_OPT_IN_KEYWORDS) {
      const params = { From: FROM, Body: keyword };
      const { res, updates } = await post([{ phoneNumber: STORED }], params);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, EMPTY_TWIML);
      assert.equal(updates[0].update.$set["notificationsActive.phone"], true);
      assert.equal(updates[0].update.$set.smsOptOut.status, "in");
      assert.equal(updates[0].update.$set.smsOptOut.keyword, keyword);
      assert.equal(updates[0].update.$set.smsOptOut.at, NOW);
    }
  });

  it("leaves an unknown body and an unknown number unchanged", async () => {
    const known = [{ phoneNumber: STORED }];
    const unknownBody = await post(known, { From: FROM, Body: "See you on the hill" });
    assert.equal(unknownBody.res.statusCode, 200);
    assert.equal(unknownBody.res.body, EMPTY_TWIML);
    assert.equal(unknownBody.updates.length, 0);

    const extra = await post(known, { From: FROM, Body: "STOP please" });
    assert.equal(extra.updates.length, 0);

    const unknownNumber = await post([], { From: FROM, Body: "STOP" });
    assert.equal(unknownNumber.res.statusCode, 200);
    assert.equal(unknownNumber.res.body, EMPTY_TWIML);
    assert.equal(unknownNumber.updates.length, 0);
  });

  it("rejects a bad signature and a missing token with 403 and no write", async () => {
    const users = [{ phoneNumber: STORED }];
    const params = { From: FROM, Body: "STOP" };
    const bad = await post(users, params, "not-a-valid-signature");
    assert.equal(bad.res.statusCode, 403);
    assert.equal(bad.updates.length, 0);

    const missing = handlerFor(users);
    const res = response();
    const blocked = createInboundSmsHandler({
      findUsers: async () => users,
      updateUsers: async () => {
        missing.updates.push("wrote");
      },
      authToken: () => "",
      validateRequest: () => true,
    });
    await blocked(request({ body: params, signature: "anything" }), res);
    assert.equal(res.statusCode, 403);
    assert.equal(missing.updates.length, 0);
  });

  it("updates every stored form of the same number", async () => {
    const { res, updates } = await post(
      [{ phoneNumber: STORED }, { phoneNumber: FROM }],
      { From: FROM, Body: "CANCEL" }
    );
    assert.equal(res.statusCode, 200);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].update.$set.smsOptOut.keyword, "CANCEL");
  });

  it("accepts an application/x-www-form-urlencoded POST", async () => {
    const updates = [];
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.post(
      "/api/sms/inbound",
      createInboundSmsHandler({
        findUsers: async () => [{ phoneNumber: STORED }],
        updateUsers: async (_query, update) => {
          updates.push(update);
        },
        authToken: () => TOKEN,
        validateRequest: (...args) => twilio.validateRequest(...args),
        now: () => NOW,
      })
    );
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const params = { From: FROM, Body: "STOP" };
      const sig = signature(params);
      const port = server.address().port;
      const response = await fetch(`http://127.0.0.1:${port}/api/sms/inbound`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-forwarded-host": "powderhoundmern.onrender.com",
          "x-forwarded-proto": "https",
          "x-twilio-signature": sig,
        },
        body: new URLSearchParams(params),
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), EMPTY_TWIML);
      assert.equal(updates.length, 1);
      assert.equal(updates[0].$set.smsOptOut.keyword, "STOP");
    } finally {
      server.close();
    }
  });

  it("builds the public webhook URL from proxy headers", () => {
    const url = inboundRequestUrl(
      request({ body: {}, signature: "x", url: "/api/sms/inbound" })
    );
    assert.equal(url, WEBHOOK);
  });
});

describe("morning send skips a recorded opt-out", () => {
  it("sends only when phone alerts are on and no opt-out is stored", () => {
    assert.equal(shouldSendStormSms({ notificationsActive: { phone: true } }), true);
    assert.equal(
      shouldSendStormSms({
        notificationsActive: { phone: true },
        smsOptOut: { status: "in", keyword: "START" },
      }),
      true
    );
    assert.equal(
      shouldSendStormSms({
        notificationsActive: { phone: true },
        smsOptOut: { status: "out", keyword: "STOP" },
      }),
      false
    );
    assert.equal(
      shouldSendStormSms({
        notificationsActive: { phone: false },
        smsOptOut: { status: "in" },
      }),
      false
    );
    assert.equal(shouldSendStormSms({}), false);
  });

  it("keeps older users valid with no smsOptOut document", () => {
    const user = new User({
      phoneNumber: STORED,
      phoneVerifySID: "VE_TEST_SID",
    });
    assert.equal(user.validateSync(), undefined);
    assert.equal(user.notificationsActive.phone, true);
    assert.equal(user.smsOptOut, undefined);

    user.smsOptOut = { status: "out", keyword: "STOP", at: NOW };
    assert.equal(user.validateSync(), undefined);
    user.smsOptOut = { status: "maybe" };
    assert.ok(user.validateSync());
  });
});

describe("inbound route is mounted", () => {
  it("parses the Twilio form body and documents the console webhook", () => {
    const index = readFileSync(join(root, "../index.js"), "utf8");
    const readme = readFileSync(join(root, "../README.md"), "utf8");
    const route = readFileSync(join(root, "../api/sms.routes.js"), "utf8");
    assert.match(index, /express\.urlencoded\(\{ extended: false \}\)/);
    assert.match(index, /app\.use\("\/api\/sms", smsRouter\)/);
    assert.match(route, /twilio\.validateRequest/);
    assert.match(route, /"\/inbound"/);
    assert.match(route, /"\/status"/);
    assert.match(readme, /https:\/\/powderhoundmern\.onrender\.com\/api\/sms\/inbound/);
    assert.match(readme, /Do not set that webhook from this repo/);
    assert.match(readme, /Reply STOP to opt out/);
    assert.match(readme, /notifications only/);
  });
});
