import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import twilio from "twilio";
import { createSmsStatusHandler } from "../utils/smsStatus.js";
import { smsUnsubscribedUpdate } from "../utils/smsOptOut.js";

const root = dirname(fileURLToPath(import.meta.url));
const TOKEN = "unit-test-token";
const WEBHOOK = "https://powderhoundmern.onrender.com/api/sms/status";
const TO = "+17205550100";
const STORED = "17205550100";
const NOW = new Date("2026-12-20T18:00:00.000Z");

function signature(params, url = WEBHOOK) {
  return twilio.getExpectedTwilioSignature(TOKEN, url, params);
}

function request({ body, signature: sig, url = "/api/sms/status" }) {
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
  const handler = createSmsStatusHandler({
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

describe("Twilio status callback", () => {
  it("records 21610 as an opt-out and ignores other statuses", async () => {
    const users = [{ phoneNumber: STORED }];
    const unsub = await post(users, {
      To: TO,
      MessageStatus: "undelivered",
      ErrorCode: "21610",
    });
    assert.equal(unsub.res.statusCode, 200);
    assert.equal(unsub.updates.length, 1);
    assert.deepEqual(unsub.updates[0].update, smsUnsubscribedUpdate(NOW));
    assert.equal(unsub.updates[0].update.$set.smsOptOut.keyword, "TWILIO_21610");
    assert.equal(unsub.updates[0].update.$set["notificationsActive.phone"], false);

    const delivered = await post(users, { To: TO, MessageStatus: "delivered" });
    assert.equal(delivered.res.statusCode, 200);
    assert.equal(delivered.updates.length, 0);
  });

  it("rejects a bad signature with 403 and no write", async () => {
    const { res, updates } = await post(
      [{ phoneNumber: STORED }],
      { To: TO, ErrorCode: "21610" },
      "not-a-valid-signature"
    );
    assert.equal(res.statusCode, 403);
    assert.equal(updates.length, 0);
  });

  it("accepts an application/x-www-form-urlencoded POST", async () => {
    const updates = [];
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.post(
      "/api/sms/status",
      createSmsStatusHandler({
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
      const params = { To: TO, ErrorCode: "21610", MessageStatus: "failed" };
      const sig = signature(params);
      const port = server.address().port;
      const response = await fetch(`http://127.0.0.1:${port}/api/sms/status`, {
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
      assert.equal(updates.length, 1);
      assert.equal(updates[0].$set.smsOptOut.keyword, "TWILIO_21610");
    } finally {
      server.close();
    }
  });

  it("mounts POST /api/sms/status next to the inbound webhook", () => {
    const route = readFileSync(join(root, "../api/sms.routes.js"), "utf8");
    const readme = readFileSync(join(root, "../README.md"), "utf8");
    assert.match(route, /"\/status"/);
    assert.match(route, /twilio\.validateRequest/);
    assert.match(readme, /https:\/\/powderhoundmern\.onrender\.com\/api\/sms\/status/);
    assert.match(readme, /TWILIO_STATUS_CALLBACK_URL/);
  });
});
