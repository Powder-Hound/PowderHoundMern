import "./stormEmailTestEnv.js";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import express from "express";
import { createStormCardHandler } from "../api/emailCard.routes.js";
import { altaAndTwoMore, altaOnly } from "./fixtures/stormEmailSamples.js";
import {
  renderStormEmailHtml,
  stormCardUrl,
  stormEmailPlainText,
} from "../utils/emailUtils.js";
import { deliverStormAlertEmail } from "../utils/sendgridService.js";
import {
  parseStormCardQuery,
  renderStormCardPng,
  resetStormCardCache,
  stormCardRenderCount,
} from "../utils/stormCard.js";
import { buildStormMessages } from "../utils/stormRadar.js";
import { cleanBedUrl } from "../utils/stormTravel.js";

const ALTA_BED = "https://expedia.com/affiliates/powalert/altaskiarea";
const root = dirname(fileURLToPath(import.meta.url));
const ENV = {
  STORM_EMAIL_UNSUBSCRIBE_SECRET: "test-unsubscribe-secret",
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

function withBed(sample, url) {
  return {
    ...sample,
    triggered: sample.triggered.map((storm, index) =>
      index === 0 ? { ...storm, bedUrl: url } : { ...storm, bedUrl: "" }
    ),
  };
}

describe("storm email graphics and travel link", () => {
  it("includes the wordmark image and keeps the lead inches in the body", () => {
    const email = {
      ...withBed(altaOnly(), ALTA_BED),
      subject: "Alta hit the stick",
      text: "ignored",
      cardUrl: stormCardUrl(
        {
          hill: "Alta",
          inches: 14,
          start: "2026-12-16",
          end: "2026-12-17",
          stick: 12,
        },
        ENV
      ),
    };
    email.triggered = email.triggered;
    const composed = {
      subject: "Alta hit the stick",
      text: "",
      triggered: email.triggered,
      monitoring: [],
      cardUrl: email.cardUrl,
    };
    const html = renderStormEmailHtml(composed);
    assert.match(html, /alt="PowAlert"/);
    assert.match(html, /width="120" height="45"/);
    assert.match(html, /https:\/\/powalert\.com\/email\/wordmark-120@2x\.png/);
    assert.match(html, /alt="Alta, 14 inches"/);
    assert.match(html, /width="560" height="248"/);
    assert.match(html, /14&quot; peak/);
    assert.match(
      html,
      /https:\/\/powalert\.com\/api\/email\/card\.png\?hill=Alta&amp;in=14&amp;start=2026-12-16&amp;end=2026-12-17&amp;stick=12/
    );
    const outside = html.replace(/<style[\s\S]*?<\/style>/, "");
    assert.equal((outside.match(/#C4452D/g) || []).length, 0);
    assert.match(html, /Bed near Alta/);
    assert.match(html, new RegExp(ALTA_BED.replaceAll("/", "\\/")));
    assert.equal(html.includes("?"), true);
    assert.equal(html.includes("utm"), false);
    assert.equal(html.includes("Book Now"), false);
    const text = stormEmailPlainText({
      text: buildStormMessages(altaOnly()).email,
      triggered: composed.triggered,
    });
    assert.match(text, new RegExp(`Bed near Alta: ${ALTA_BED.replaceAll("/", "\\/")}`));
    assert.equal(text.includes("utm"), false);
    assert.equal(text.includes("Book Now"), false);
  });

  it("omits the bed line when a triggered hill has no link, and never on a monitoring hill", () => {
    const sample = altaAndTwoMore();
    const triggered = sample.triggered.map((storm) => ({ ...storm, bedUrl: "" }));
    const monitoring = sample.monitoring.map((storm) => ({
      ...storm,
      bedUrl: ALTA_BED,
    }));
    const html = renderStormEmailHtml({
      subject: "Alta and 2 more hit the stick",
      text: "",
      triggered,
      monitoring,
      cardUrl: "https://powalert.com/api/email/card.png?hill=Alta&in=14&start=2026-12-16&end=2026-12-17&stick=12",
    });
    assert.equal(html.includes("Bed near"), false);
    assert.equal(html.includes("expedia.com"), false);
    const text = stormEmailPlainText({
      text: buildStormMessages({ triggered: sample.triggered, monitoring: sample.monitoring }).email,
      triggered,
    });
    assert.equal(text.includes("expedia"), false);
    assert.equal(text.includes("Bed near"), false);
  });

  it("keeps the SMS dashboard close and out of Expedia", () => {
    const copy = buildStormMessages(altaOnly());
    assert.match(copy.sms, /Open -> https:\/\/powalert\.com\/dashboard$/);
    assert.equal(copy.sms.includes("expedia"), false);
    assert.equal(copy.sms.includes("Bed near"), false);
    assert.equal(copy.email.includes("expedia"), false);
    const source = readFileSync(join(root, "../services/weatherAlertService.js"), "utf8");
    assert.match(source, /expediaLinksSent:\s*false/);
    assert.doesNotMatch(source, /Book Now/);
  });

  it("still sends when the card renderer throws, without a card image", async () => {
    const { sent, client } = mockMail();
    const result = await deliverStormAlertEmail({
      to: "pat@powalert.com",
      userId: "507f1f77bcf86cd799439011",
      ...withBed(altaOnly(), ALTA_BED),
      travelLinks: [ALTA_BED],
      stickInches: 12,
      env: ENV,
      client,
      renderCard: async () => {
        throw new Error("card broke");
      },
    });
    assert.equal(result.skipped, false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].html.includes("card.png"), false);
    assert.match(sent[0].html, /alt="PowAlert"/);
    assert.match(sent[0].html, /Bed near Alta/);
    assert.match(sent[0].html, /<span class="pow-peak"/);
    assert.equal(sent[0].trackingSettings.openTracking.enable, false);
    assert.equal(sent[0].trackingSettings.clickTracking.enable, false);
    assert.match(sent[0].text, /Bed near Alta: https:\/\/expedia\.com\/affiliates\/powalert\/altaskiarea/);
  });

  it("rejects a bed URL that is not the plain affiliate path", () => {
    assert.equal(cleanBedUrl(ALTA_BED), ALTA_BED);
    assert.equal(cleanBedUrl(`${ALTA_BED}?utm=1`), "");
    assert.equal(cleanBedUrl("https://example.com/altaskiarea"), "");
  });
});

function cardInkPadding(png) {
  let off = 8;
  const chunks = [];
  let width = 0;
  let height = 0;
  let colorType = 2;
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    off += 4;
    const type = png.subarray(off, off + 4).toString("ascii");
    off += 4;
    const data = png.subarray(off, off + len);
    off += len + 4;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    }
    if (type === "IDAT") chunks.push(data);
    if (type === "IEND") break;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(chunks));
  const stride = width * bpp;
  let cursor = 0;
  let prev = Buffer.alloc(stride);
  const rows = [];
  for (let y = 0; y < height; y++) {
    const filter = raw[cursor++];
    const row = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      let value = raw[cursor++];
      if (filter === 1) value = (value + left) & 255;
      else if (filter === 2) value = (value + up) & 255;
      else if (filter === 3) value = (value + ((left + up) >> 1)) & 255;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const pa = Math.abs(estimate - left);
        const pb = Math.abs(estimate - up);
        const pc = Math.abs(estimate - upLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        value = (value + predictor) & 255;
      }
      row[i] = value;
    }
    prev = row;
    rows.push(row);
  }
  const pixel = (x, y) => {
    const index = x * bpp;
    return [rows[y][index], rows[y][index + 1], rows[y][index + 2]];
  };
  const paper = (r, g, b) => Math.abs(r - 242) + Math.abs(g - 237) + Math.abs(b - 228) < 36;
  const border = (r, g, b) => Math.abs(r - 92) + Math.abs(g - 87) + Math.abs(b - 78) < 40;
  let innerTop = 0;
  while (innerTop < height && border(...pixel(width >> 1, innerTop))) innerTop += 1;
  let innerBottom = height - 1;
  while (innerBottom > 0 && border(...pixel(width >> 1, innerBottom))) innerBottom -= 1;
  const content = [];
  for (let y = innerTop; y <= innerBottom; y++) {
    let ink = 0;
    for (let x = innerTop + 8; x < width - innerTop - 8; x++) {
      const [r, g, b] = pixel(x, y);
      if (!paper(r, g, b) && !border(r, g, b)) ink += 1;
    }
    if (ink > 12) content.push(y);
  }
  return {
    width,
    height,
    top: content[0] - innerTop,
    bottom: innerBottom - content[content.length - 1],
  };
}

describe("storm card route", () => {
  it("returns a PNG for valid params, 400 for bad params, and caches the PNG", async () => {
    resetStormCardCache();
    const app = express();
    app.get("/api/email/card.png", createStormCardHandler());
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    try {
      const { port } = server.address();
      const good = `http://127.0.0.1:${port}/api/email/card.png?hill=Alta&in=14&start=2026-12-16&end=2026-12-17&stick=12`;
      const first = await fetch(good);
      const bytes = Buffer.from(await first.arrayBuffer());
      assert.equal(first.status, 200);
      assert.match(first.headers.get("content-type"), /image\/png/);
      assert.match(first.headers.get("cache-control"), /public, max-age=86400/);
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(bytes.readUInt32BE(16), 1120);
      assert.equal(bytes.readUInt32BE(20), 496);
      assert.equal(stormCardRenderCount(), 1);

      const second = await fetch(good);
      assert.equal(second.status, 200);
      assert.equal(stormCardRenderCount(), 1);

      const bad = await fetch(
        `http://127.0.0.1:${port}/api/email/card.png?hill=&in=0&start=nope&end=2026-12-17&stick=100`
      );
      assert.equal(bad.status, 400);
      assert.equal(stormCardRenderCount(), 1);
      assert.equal(parseStormCardQuery({ hill: "A".repeat(81), in: "14", start: "2026-12-16", end: "2026-12-17", stick: "12" }).ok, false);
    } finally {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("keeps the first and last ink the same distance from the inner border", async () => {
    const png = await renderStormCardPng(
      { hill: "Alta", inches: 14, stick: 12, start: "2026-12-16", end: "2026-12-17" },
      new Date("2026-12-07T12:00:00.000Z")
    );
    const gaps = cardInkPadding(png);
    assert.equal(gaps.width, 1120);
    assert.equal(gaps.height, 496);
    assert.ok(
      Math.abs(gaps.top - gaps.bottom) <= 4,
      `top ${gaps.top}px, bottom ${gaps.bottom}px`
    );
    console.log(`CARD PADDING top ${gaps.top}px bottom ${gaps.bottom}px`);
  });

  it("uses the API base for the card src when that env is set", () => {
    const url = stormCardUrl(
      { hill: "Alta", inches: 14, start: "2026-12-16", end: "2026-12-17", stick: 12 },
      {
        STORM_EMAIL_PUBLIC_BASE_URL: "https://powalert.com",
        STORM_EMAIL_API_BASE_URL: "https://powderhoundmern.onrender.com",
      }
    );
    assert.equal(
      url,
      "https://powderhoundmern.onrender.com/api/email/card.png?hill=Alta&in=14&start=2026-12-16&end=2026-12-17&stick=12"
    );
  });
});
