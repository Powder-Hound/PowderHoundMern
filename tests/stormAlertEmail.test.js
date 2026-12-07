import "./stormEmailTestEnv.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import express from "express";
import sgMail from "@sendgrid/mail";
import { createStormUnsubscribeRouter } from "../api/stormUnsubscribe.routes.js";
import { altaAndTwoMore, altaOnly } from "./fixtures/stormEmailSamples.js";
import { VAIL_ASPEN_PARK_CITY_ALERTS } from "./fixtures/powderAlertSms.js";
import { renderStormEmailHtml } from "../utils/emailUtils.js";
import { deliverStormAlertEmail, sendEmail } from "../utils/sendgridService.js";
import { buildPowderAlertSms } from "../utils/smsUtils.js";
import {
  buildStormMessages,
  composeStormEmail,
  formatStormEmailLine,
  utcDay,
} from "../utils/stormRadar.js";

sgMail.send = async () => {
  throw new Error("real sgMail.send was called");
};

const root = dirname(fileURLToPath(import.meta.url));
const SECRET = "test-unsubscribe-secret";
const USER_ID = "507f1f77bcf86cd799439011";
const ENV = {
  STORM_EMAIL_UNSUBSCRIBE_SECRET: SECRET,
  STORM_EMAIL_PUBLIC_BASE_URL: "https://powalert.com",
  SENDGRID_SENDER_EMAIL: "alerts@powalert.com",
};

function mockMail() {
  const sent = [];
  return {
    sent,
    client: {
      async send(message) {
        sent.push(message);
        return [{ statusCode: 202 }];
      },
    },
  };
}

function freshUser() {
  return {
    _id: USER_ID,
    name: "Pat Powder",
    email: "pat@powalert.com",
    emailMarketingConsent: true,
    emailMarketingConsentAt: "2026-11-01T00:00:00.000Z",
    zipCode: "84101",
    notificationsActive: { phone: true, email: true, pushNotification: true },
  };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function close(server) {
  await new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("storm email subject", () => {
  it("names the one hill that hit the stick", () => {
    const email = composeStormEmail(altaOnly());
    assert.equal(email.subject, "Alta hit the stick");
    assert.equal(email.subject.includes("New PowAlerts"), false);
  });

  it("names the lead hill and counts the rest", () => {
    const email = composeStormEmail(altaAndTwoMore());
    assert.equal(email.subject, "Alta and 2 more hit the stick");
  });

  it("spells out one more when exactly one other hill hit", () => {
    const sample = altaAndTwoMore();
    const email = composeStormEmail({
      triggered: sample.triggered.slice(0, 2),
      monitoring: [],
    });
    assert.equal(email.subject, "Alta and one more hit the stick");
    assert.equal(email.subject.includes("1 more"), false);
  });

  it("does not count still-watching hills in the subject", () => {
    const sample = altaAndTwoMore();
    const email = composeStormEmail({
      triggered: [sample.triggered[1]],
      monitoring: [sample.triggered[0], ...sample.monitoring],
    });
    assert.equal(email.subject, "Snowbird hit the stick");
    assert.match(email.text, /^Snowbird: 13" peak/);
  });

  it("uses the highest peak when the input is unsorted", () => {
    const sample = altaAndTwoMore();
    const email = composeStormEmail({
      triggered: [...sample.triggered].reverse(),
      monitoring: [],
    });
    assert.equal(email.subject, "Alta and 2 more hit the stick");
    assert.equal(email.text.split("\n")[0], formatStormEmailLine(email.triggered[0]));
    assert.match(email.text.split("\n")[0], /^Alta: 14" peak/);
  });
});

describe("storm email body", () => {
  it("hides Still watching when that list is empty", () => {
    const email = composeStormEmail(altaOnly());
    const html = renderStormEmailHtml(email);
    assert.equal(email.text.includes("STILL WATCHING"), false);
    assert.equal(html.includes("STILL WATCHING"), false);
    assert.equal(html.includes("PowAlert"), true);
    assert.match(email.text, /See the forecast: https:\/\/powalert\.com\/dashboard/);
    assert.equal(email.text.includes("Open ->"), false);
    assert.equal(email.text.includes("New PowAlerts!"), false);
  });

  it("keeps today's hill lines and shows Still watching only when it has entries", () => {
    const email = composeStormEmail(altaAndTwoMore());
    const html = renderStormEmailHtml(email);
    const triggeredBlock = email.text.split("\n\n")[0];
    assert.deepEqual(
      triggeredBlock.split("\n"),
      email.triggered.map((storm) => formatStormEmailLine(storm))
    );
    assert.match(email.text, /STILL WATCHING\nSolitude: 9" peak, starts Dec 20 \(13 days out\)\./);
    assert.equal(email.text.includes("Still watching:"), false);
    assert.equal(email.text.includes("PowAlert"), false);
    assert.match(html, />STILL WATCHING</);
    assert.match(html, /font-size:12px;font-weight:500;letter-spacing:0\.1em;text-transform:uppercase;color:#5C574E/);
    assert.match(html, /padding:24px 0 14px 0/);
    assert.match(email.text, /\[DRAFT: mailing address, Colin to supply\]/);
    assert.match(html, /\[DRAFT: mailing address, Colin to supply\]/);
  });

  it("uses signal red only on the lead hill's inch figure", () => {
    const email = composeStormEmail(altaAndTwoMore());
    const html = renderStormEmailHtml(email);
    const preview = formatStormEmailLine(email.triggered[0], { includeReason: false });
    const outsideStyle = html.replace(/<style[\s\S]*?<\/style>/, "");
    assert.equal(preview, 'Alta: 14" peak, 22" over the storm, starts Dec 16-17 (9 days out).');
    assert.equal((outsideStyle.match(/#C4452D/g) || []).length, 1);
    assert.match(html, /<span class="pow-peak" style="color:#C4452D">14&quot;<\/span>/);
    assert.match(html, /22&quot;/);
    assert.doesNotMatch(html, /<span[^>]*>22&quot;/);
    assert.match(html, /display:none;max-height:0;overflow:hidden;mso-hide:all/);
    assert.match(html, /&zwnj;&nbsp;/);
    assert.equal(email.text.includes("mso-hide"), false);
    assert.equal(email.text.includes("\u200c"), false);
    assert.match(email.text, /Alta: 14" peak, 22" over the storm, starts Dec 16-17 \(9 days out\)\. New storm\./);
    assert.match(html, /<body[^>]*bgcolor="#F2EDE4"/);
    assert.match(html, /<!--\[if mso\]>/);
    assert.match(html, /width="560"/);
    assert.match(html, /width="100%"[^>]*max-width:560px/);
    assert.match(html, /name="color-scheme" content="light"/);
    assert.match(html, /name="supported-color-schemes" content="light"/);
    assert.match(html, /:root \{ color-scheme: light; \}/);
    assert.match(html, /@media \(prefers-color-scheme: dark\)/);
    assert.match(html, /\[data-ogsc\]/);
    assert.match(html, /\[data-ogsb\]/);
    assert.match(html, /font-size:16px/);
    assert.match(html, /display:inline-block;min-height:44px;line-height:44px/);
    assert.match(html, /text-decoration:underline/);
    assert.doesNotMatch(html, /font-size:14px/);
    assert.doesNotMatch(html, /mailto:/);
    for (const tag of html.match(/<(?:table|td|body)\b[^>]*>/gi) || []) {
      assert.match(tag, /bgcolor="#F2EDE4"/, tag);
    }
    assert.match(html, /#F2EDE4/);
    assert.match(html, /#161410/);
    assert.match(html, /<table\b/);
    assert.match(html, /<span class="pow-hill" style="font-weight:700;color:#161410;">Alta<\/span>/);
    assert.match(html, /font-size:18px;font-weight:400/);
    assert.match(html, /font-size:15px;font-weight:500;letter-spacing:0\.005em/);
    assert.match(html, /border-bottom:1px solid #5C574E/);
    assert.ok(html.indexOf("mso-hide:all") < html.indexOf('alt="PowAlert"'));
    assert.match(html, /width="120" height="45"/);
    assert.match(html, /https:\/\/powalert\.com\/email\/wordmark-120@2x\.png/);
    assert.match(
      html,
      /'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif/
    );
    assert.equal(html.includes("Georgia"), false);
    assert.match(html, /<img[^>]*alt="PowAlert"/);
    assert.doesNotMatch(html, /background-image|background:\s*url/i);
    assert.doesNotMatch(html, /<link\b/i);
    assert.doesNotMatch(html, /@font-face/i);
    assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic/i);
    assert.doesNotMatch(html, /width=["']1["']/i);
    assert.equal(html.includes("Nothing has changed"), false);
  });
});

describe("storm email send", () => {
  it("sends a text/plain part, html, and list-unsubscribe headers", async () => {
    const { sent, client } = mockMail();
    const input = altaAndTwoMore();
    const email = composeStormEmail(input);
    const result = await deliverStormAlertEmail({
      to: "  Pat@PowAlert.com ",
      userId: USER_ID,
      ...input,
      env: ENV,
      client,
    });

    assert.equal(result.skipped, false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "pat@powalert.com");
    assert.equal(sent[0].subject, "Alta and 2 more hit the stick");
    assert.equal(sent[0].text, `PowAlert\n\n${email.text}`);
    assert.equal(sent[0].text.includes("<span"), false);
    assert.match(sent[0].text, /14" peak/);
    assert.equal(typeof sent[0].html, "string");
    const outsideStyle = sent[0].html.replace(/<style[\s\S]*?<\/style>/, "");
    assert.equal((outsideStyle.match(/#C4452D/g) || []).length, 0);
    assert.match(sent[0].html, /alt="Alta, 14 inches"/);
    assert.match(sent[0].html, /width="560" height="248"/);
    assert.equal(sent[0].text.includes("mso-hide"), false);
    assert.equal(sent[0].headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    assert.match(
      sent[0].headers["List-Unsubscribe"],
      /^<https:\/\/powalert\.com\/api\/email\/unsubscribe\/[^>]+>$/
    );
    assert.equal(sent[0].headers["List-Unsubscribe"].includes("mailto:"), false);
    assert.equal(sent[0].trackingSettings.openTracking.enable, false);
    assert.equal(sent[0].trackingSettings.clickTracking.enable, false);
    assert.equal(sent[0].trackingSettings.clickTracking.enableText, false);
  });

  it("sends the one-hill subject", async () => {
    const { sent, client } = mockMail();
    const result = await deliverStormAlertEmail({
      to: "pat@powalert.com",
      userId: USER_ID,
      ...altaOnly(),
      env: ENV,
      client,
    });
    assert.equal(result.skipped, false);
    assert.equal(sent[0].subject, "Alta hit the stick");
    assert.equal(sent[0].text.includes("STILL WATCHING"), false);
    assert.equal(sent[0].html.includes("STILL WATCHING"), false);
    assert.match(sent[0].html, /alt="PowAlert"/);
  });

  it("skips a blank or invalid address and logs it masked", async () => {
    const cases = ["", "   ", null, undefined, "not-an-email", "pat@", "a@b", "@powalert.com"];
    for (const to of cases) {
      const { sent, client } = mockMail();
      const warnings = [];
      const original = console.warn;
      console.warn = (...args) => warnings.push(args.join(" "));
      try {
        const result = await sendEmail(to, "Alta hit the stick", "body", { client });
        assert.equal(result.skipped, true, `expected skip for ${JSON.stringify(to)}`);
        assert.equal(result.reason, "invalid_address");
        assert.equal(sent.length, 0);
        assert.equal(warnings.length, 1);
        const raw = to == null ? "" : String(to).trim();
        if (raw) assert.equal(warnings[0].includes(raw), false, warnings[0]);
        assert.match(warnings[0], /Skipping email to invalid address: /);
      } finally {
        console.warn = original;
      }
    }

    const { sent, client } = mockMail();
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      const result = await deliverStormAlertEmail({
        to: "not-an-email",
        userId: USER_ID,
        ...altaOnly(),
        env: {},
        client,
      });
      assert.equal(result.skipped, true);
      assert.equal(sent.length, 0);
      assert.equal(warnings[0].includes("not-an-email"), false);
      assert.match(warnings[0], /n\*\*\*/);
    } finally {
      console.warn = original;
    }
  });

  it("does not call SendGrid when the unsubscribe secret is missing", async () => {
    const { sent, client } = mockMail();
    await assert.rejects(
      () =>
        deliverStormAlertEmail({
          to: "pat@powalert.com",
          userId: USER_ID,
          ...altaOnly(),
          env: {},
          client,
        }),
      /STORM_EMAIL_UNSUBSCRIBE_SECRET is not set/
    );
    assert.equal(sent.length, 0);
  });

  it("still sends a plain text/plain message for the non-storm caller", async () => {
    const { sent, client } = mockMail();
    await sendEmail("ops@powalert.com", "Forecast alert", "stale resorts", { client });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, "stale resorts");
    assert.equal(sent[0].html, undefined);
    assert.equal(sent[0].headers, undefined);
  });
});

describe("one-click storm unsubscribe", () => {
  it("POST turns off email only, GET does not, and a bad token is rejected", async () => {
    const user = freshUser();
    const before = structuredClone(user);
    const updates = [];
    const updateOne = async (id, update) => {
      updates.push({ id, update });
      if (String(id) !== user._id) return { matchedCount: 0 };
      assert.deepEqual(update, { $set: { "notificationsActive.email": false } });
      user.notificationsActive.email = false;
      return { matchedCount: 1 };
    };

    const app = express();
    app.use(
      "/api/email/unsubscribe",
      createStormUnsubscribeRouter({
        secret: SECRET,
        updateOne,
        findUser: async (id) => (String(id) === user._id ? user : null),
      })
    );
    const server = await listen(app);
    try {
      const { sent, client } = mockMail();
      await deliverStormAlertEmail({
        to: "pat@powalert.com",
        userId: USER_ID,
        ...altaAndTwoMore(),
        env: ENV,
        client,
      });
      const header = sent[0].headers["List-Unsubscribe"];
      const token = header.match(/unsubscribe\/([^>]+)>/)[1];
      assert.equal(token.includes("."), true);
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/api/email/unsubscribe/${token}`;

      const got = await fetch(url);
      const gotBody = await got.text();
      assert.equal(got.status, 200);
      assert.match(got.headers.get("content-type"), /text\/html/);
      assert.equal(gotBody.includes("Nothing has changed"), false);
      assert.equal(gotBody.includes("Done. No more storm emails"), false);
      assert.match(gotBody, /<form method="post"/);
      assert.doesNotMatch(gotBody, /<script/i);
      assert.deepEqual(user, before);
      assert.equal(updates.length, 0);

      const badUrl = `${url.slice(0, -1)}${url.endsWith("a") ? "b" : "a"}`;
      const bad = await fetch(badUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      });
      assert.equal(bad.status, 400);
      assert.deepEqual(user, before);
      assert.equal(updates.length, 0);

      const posted = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      });
      const postedBody = await posted.text();
      assert.equal(posted.status, 200);
      assert.match(postedBody, /Done\. No more storm emails\. Texts stay on\./);
      assert.equal(postedBody.includes("Nothing has changed"), false);
      assert.equal(user.notificationsActive.email, false);
      assert.equal(user.notificationsActive.phone, true);
      assert.equal(user.notificationsActive.pushNotification, true);
      assert.equal(user.emailMarketingConsent, true);
      assert.equal(user.emailMarketingConsentAt, before.emailMarketingConsentAt);
      assert.equal(user.name, before.name);
      assert.equal(user.email, before.email);
      assert.equal(user.zipCode, before.zipCode);
      assert.equal(updates.length, 1);
      assert.deepEqual(updates[0].update, { $set: { "notificationsActive.email": false } });

      const again = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      });
      assert.equal(again.status, 200);
      assert.equal(user.notificationsActive.email, false);
      assert.equal(user.notificationsActive.phone, true);
      assert.equal(user.notificationsActive.pushNotification, true);
      assert.equal(updates.length, 2);

      const afterGet = await fetch(url);
      const afterBody = await afterGet.text();
      assert.equal(afterGet.status, 200);
      assert.match(afterBody, /Done\. No more storm emails\. Texts stay on\./);
      assert.equal(afterBody.includes("Nothing has changed"), false);
      assert.equal(user.notificationsActive.phone, true);
      assert.equal(updates.length, 2);
    } finally {
      await close(server);
    }
  });

  it("does not write when the secret is unset", async () => {
    let writes = 0;
    const app = express();
    app.use(
      "/api/email/unsubscribe",
      createStormUnsubscribeRouter({
        secret: "",
        updateOne: async () => {
          writes += 1;
          return { matchedCount: 1 };
        },
      })
    );
    const server = await listen(app);
    try {
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/api/email/unsubscribe/anything`;
      const got = await fetch(url);
      const posted = await fetch(url, { method: "POST" });
      assert.equal(got.status, 503);
      assert.equal(posted.status, 503);
      assert.equal(writes, 0);
    } finally {
      await close(server);
    }
  });
});

describe("sms copy is unchanged", () => {
  it("matches the snapshot taken before the email rebuild", () => {
    const snapshot = JSON.parse(
      readFileSync(join(root, "fixtures/stormSmsSnapshot.json"), "utf8")
    );
    const single = {
      resortId: "alta",
      resortName: "Alta",
      start: utcDay("2026-12-16"),
      end: utcDay("2026-12-17"),
      peakInches: 18,
      totalInches: 32,
      leadDays: 15,
      reason: "new",
    };
    const breck = {
      resortId: "breck",
      resortName: "Breck",
      start: utcDay("2026-12-16"),
      end: utcDay("2026-12-16"),
      peakInches: 16,
      totalInches: 16,
      leadDays: 14,
      reason: "new",
    };
    const altaWatching = {
      resortId: "alta",
      resortName: "Alta",
      start: utcDay("2026-12-16"),
      end: utcDay("2026-12-16"),
      peakInches: 18,
      totalInches: 18,
      leadDays: 14,
      reason: null,
    };

    assert.equal(
      buildStormMessages({ triggered: [single], monitoring: [] }).sms,
      snapshot.singleStorm
    );
    assert.equal(
      buildStormMessages({ triggered: [breck], monitoring: [altaWatching] }).sms,
      snapshot.breckNewAltaWatching
    );
    assert.equal(buildPowderAlertSms(VAIL_ASPEN_PARK_CITY_ALERTS), snapshot.threeHillPowderAlert);
    assert.equal(snapshot.capturedFrom, "main before storm email rebuild");
  });
});

describe("storm email wiring", () => {
  it("mounts the one-click route and leaves the SMS send in weatherAlertService", () => {
    const index = readFileSync(join(root, "../index.js"), "utf8");
    const service = readFileSync(join(root, "../services/weatherAlertService.js"), "utf8");
    assert.match(index, /app\.use\("\/api\/email\/unsubscribe", stormUnsubscribeRouter\)/);
    assert.match(service, /deliverStormAlertEmail\(\{/);
    assert.match(service, /sendTextMessage/);
    assert.match(service, /isPowderAlertCronEnabled/);
    assert.match(service, /splitAggregatedMessages\(\[copy\.sms\]\)/);
    assert.doesNotMatch(service, /copy\.pushTitle \|\| "New PowAlerts!"/);
    assert.doesNotMatch(service, /splitAggregatedEmailMessages/);
  });
});
