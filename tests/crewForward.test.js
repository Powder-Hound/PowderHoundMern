import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCrewForwardUrl, buildEmailCrewBlock, buildSmsCrewLine } from "../utils/crewForward.js";
import { buildStormMessages } from "../utils/stormRadar.js";
import { estimateSmsSegments } from "../utils/smsUtils.js";
import slugs from "../data/crewSlugs.json" with { type: "json" };

const hill = { slug: "park-city", resortName: "Park City", peakIn: 18, windowText: "Jan 13-14" };

test("crew links encode fields and default to a resort ref", () => {
  assert.equal(buildCrewForwardUrl({ ...hill, channel: "sms" }),
    "https://powalert.com/go?hill=park-city&utm_source=crew_forward&utm_medium=sms&utm_campaign=crew-forward&ref=crew_park-city");
  const url = new URL(buildCrewForwardUrl({ ...hill, channel: "email", ref: "a&b" }));
  assert.equal(url.searchParams.get("ref"), "a&b");
  assert.equal(url.searchParams.get("utm_medium"), "email");
});

test("forward line stays GSM-7 even with accented names and smart punctuation", () => {
  const line = buildSmsCrewLine({ ...hill, resortName: "Mont Caf\u00e9", windowText: "Jan 13\u201414" });
  assert.match(line, /Mont Cafe 18" peak Jan 13-14/);
  assert.doesNotMatch(line, /[^ -~]/);
  assert.equal(estimateSmsSegments(line).encoding, "gsm7");
  assert.ok(estimateSmsSegments(line).segments <= 2);
});

test("both email actions carry the same copyable email referral", () => {
  const { html, text } = buildEmailCrewBlock({ ...hill, resortName: "A & <B>" });
  const url = buildCrewForwardUrl({ ...hill, channel: "email" });
  assert.ok(text.endsWith(url));
  assert.match(text, /Forward to your crew\nA & <B> 18" peak Jan 13-14. 15-day outlook/);
  assert.match(html, /A &amp; &lt;B&gt;/);
  assert.match(html, /mailto:\?subject=/);
  assert.match(html, /sms:\?&amp;body=/);
  assert.ok(html.includes(url.replaceAll("&", "&amp;")));
  assert.deepEqual([...html.matchAll(/body=([^"]+)/g)].map(m => decodeURIComponent(m[1])),
    Array(2).fill(text.split("\n").slice(1).join(" ")));
});

test("all mapped hills keep the leading storm and crew URL in two segments", () => {
  for (const [resortId, slug] of Object.entries(slugs)) {
    const lead = { resortId, resortName: slug.replaceAll("-", " "), peakInches: 18,
      totalInches: 21, start: new Date("2027-01-31"), end: new Date("2027-02-02") };
    const copy = buildStormMessages({ triggered: [lead], monitoring: Array(5).fill({ ...lead, peakInches: 22 }) });
    assert.match(copy.sms, /18" Jan 31-Feb 2/);
    if (slug === "alta") assert.match(copy.sms, /dashboard/);
    assert.ok(copy.sms.endsWith(buildCrewForwardUrl({ slug, channel: "sms" })));
    assert.equal(estimateSmsSegments(copy.sms).encoding, "gsm7");
    assert.ok(estimateSmsSegments(copy.sms).segments <= 2, slug);
    assert.match(copy.emailHtml, /mailto:/);
    assert.ok(copy.email.endsWith(buildCrewForwardUrl({ slug, channel: "email" })));
    assert.doesNotMatch(copy.pushBody, /crew/);
  }
});

test("the signup model retains crew attribution", async () => {
  const { User } = await import("../models/users.model.js");
  const url = new URL(buildCrewForwardUrl({ ...hill, channel: "email" }));
  const user = new User(Object.fromEntries(url.searchParams));
  assert.equal(user.ref, "crew_park-city");
  assert.equal(user.utm_source, "crew_forward");
  assert.equal(user.utm_medium, "email");
  assert.equal(user.utm_campaign, "crew-forward");
});
