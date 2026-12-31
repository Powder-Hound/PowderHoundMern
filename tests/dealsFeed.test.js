import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import express from "express";
import { createMemoryStore } from "../utils/otpRateLimit.js";
import { createDealsHandlers } from "../utils/dealsHandlers.js";
import {
  bearerMatches,
  DEALS_FEED_MAX_BYTES,
  publicFeed,
  validateDealsFeed,
} from "../utils/dealsFeed.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function sample() {
  return {
    timezone: "America/Denver",
    liveCheck: { when: "Sat Dec 5, 2026, about 9:15 PM MT" },
    shopWindows: [{ shop: "evo", url: "https://www.evo.com/", httpStatus: 200, windowText: null, checkedAt: "2026-12-05T21:14:00-07:00", note: "" }],
    fetchFailures: [],
    deals: [
      {
        id: "evo-one",
        product: "Example Ski",
        shop: "evo",
        url: "https://www.evo.com/products/example",
        salePrice: 100,
        listPrice: 200,
        percentOff: 50,
        inStock: ["160 cm"],
        outOfStock: [],
        expiresDate: null,
        expiresText: "No end date posted (sale price, while stock lasts)",
        status: "held",
        liveCheckedAt: "2026-12-05T21:15:00-07:00",
      },
    ],
  };
}

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
  };
}

describe("deals feed auth and shape", () => {
  it("compares the bearer token in constant time and rejects a mismatch", () => {
    assert.equal(bearerMatches("Bearer night-token", "night-token"), true);
    assert.equal(bearerMatches("Bearer night-token", "day-token"), false);
    assert.equal(bearerMatches("night-token", "night-token"), false);
    assert.equal(bearerMatches("", "night-token"), false);
  });

  it("rejects a bad shape and accepts the contract", () => {
    assert.equal(validateDealsFeed(sample()).ok, true);
    const bad = sample();
    bad.deals[0].url = "http://insecure.example/x";
    assert.equal(validateDealsFeed(bad).ok, false);
    const huge = sample();
    huge.deals[0].product = "x".repeat(400);
    assert.equal(validateDealsFeed(huge).ok, false);
    const kind = sample();
    kind.deals[0].sizeKind = "length";
    assert.equal(validateDealsFeed(kind).ok, true);
    kind.deals[0].sizeKind = "color";
    assert.equal(validateDealsFeed(kind).ok, false);
  });

  it("accepts a feed larger than 256 KB and rejects one over 2 MB", () => {
    assert.equal(DEALS_FEED_MAX_BYTES, 2 * 1024 * 1024);

    const grown = sample();
    grown.archiveNote = "x".repeat(300 * 1024);
    const grownBytes = Buffer.byteLength(JSON.stringify(grown));
    assert.equal(grownBytes > 256 * 1024, true);
    assert.equal(grownBytes < DEALS_FEED_MAX_BYTES, true);
    assert.equal(validateDealsFeed(grown).ok, true);

    const oversized = sample();
    oversized.archiveNote = "x".repeat(DEALS_FEED_MAX_BYTES);
    const verdict = validateDealsFeed(oversized);
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.errors, ["body exceeds 2mb"]);
  });

  it("returns 503 when the token env is unset", async () => {
    const { postFeed } = createDealsHandlers({ env: {}, store: createMemoryStore() });
    const res = mockRes();
    await postFeed({ get: () => "Bearer x", headers: {}, ip: "1.1.1.1" }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.error, "feed_token_unconfigured");
  });

  it("stores a feed larger than 256 KB and rejects one over 2 MB", async () => {
    let writes = 0;
    const { postFeed } = createDealsHandlers({
      env: { DEALS_FEED_TOKEN: "night-token" },
      store: createMemoryStore(),
      replace: async () => {
        writes += 1;
      },
    });

    const grown = sample();
    grown.archiveNote = "x".repeat(300 * 1024);
    const grownRes = mockRes();
    await postFeed(
      { get: () => "Bearer night-token", headers: {}, ip: "203.0.113.9", body: grown },
      grownRes
    );
    assert.equal(grownRes.statusCode, 200);
    assert.equal(writes, 1);

    const oversized = sample();
    oversized.archiveNote = "x".repeat(DEALS_FEED_MAX_BYTES);
    const oversizedRes = mockRes();
    await postFeed(
      { get: () => "Bearer night-token", headers: {}, ip: "203.0.113.9", body: oversized },
      oversizedRes
    );
    assert.equal(oversizedRes.statusCode, 400);
    assert.equal(oversizedRes.body.error, "invalid_feed");
    assert.deepEqual(oversizedRes.body.details, ["body exceeds 2mb"]);
    assert.equal(writes, 1);
  });

  it("parses deals feed JSON up to 2 MB and rejects a larger body", async () => {
    const app = express();
    app.use("/api/deals/feed", express.json({ limit: DEALS_FEED_MAX_BYTES }));
    app.post("/api/deals/feed", (req, res) => {
      res.status(200).json({ bytes: Buffer.byteLength(JSON.stringify(req.body)) });
    });
    app.use((err, _req, res, _next) => {
      res.status(err.status || 500).json({ type: err.type });
    });

    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    async function post(body) {
      const res = await fetch(`http://127.0.0.1:${port}/api/deals/feed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      return { status: res.status, json: await res.json() };
    }

    try {
      const grown = sample();
      grown.archiveNote = "x".repeat(300 * 1024);
      const grownBody = JSON.stringify(grown);
      assert.equal(Buffer.byteLength(grownBody) > 256 * 1024, true);
      const accepted = await post(grownBody);
      assert.equal(accepted.status, 200);

      const oversizedBody = JSON.stringify({ pad: "x".repeat(DEALS_FEED_MAX_BYTES) });
      const rejected = await post(oversizedBody);
      assert.equal(rejected.status, 413);
    } finally {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("returns 401 for a wrong token and does not store", async () => {
    let writes = 0;
    const { postFeed } = createDealsHandlers({
      env: { DEALS_FEED_TOKEN: "night-token" },
      store: createMemoryStore(),
      replace: async () => {
        writes += 1;
      },
    });
    const res = mockRes();
    await postFeed(
      { get: () => "Bearer nope", headers: { authorization: "Bearer nope" }, ip: "1.1.1.1", body: sample() },
      res
    );
    assert.equal(res.statusCode, 401);
    assert.equal(writes, 0);
  });

  it("replaces the whole feed and serves server generatedAt", async () => {
    const saved = [];
    const { getDeals, postFeed } = createDealsHandlers({
      env: { DEALS_FEED_TOKEN: "night-token" },
      store: createMemoryStore(),
      now: () => new Date("2026-12-06T12:00:00Z"),
      replace: async (feed, storedAt) => {
        saved[0] = { feed, storedAt };
        return saved[0];
      },
      read: async () => saved[0],
    });
    const first = sample();
    const res = mockRes();
    await postFeed(
      { get: () => "Bearer night-token", headers: {}, ip: "203.0.113.8", body: first },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.deals, 1);
    assert.match(res.body.generatedAt, /2026-12-06T05:00:00-07:00/);

    const second = sample();
    second.deals[0].id = "evo-two";
    second.deals[0].salePrice = 80;
    const res2 = mockRes();
    await postFeed(
      { get: () => "Bearer night-token", headers: {}, ip: "203.0.113.8", body: second },
      res2
    );
    assert.equal(saved[0].feed.deals.length, 1);
    assert.equal(saved[0].feed.deals[0].id, "evo-two");
    assert.equal(saved[0].feed.deals.some((row) => row.id === "evo-one"), false);

    const got = mockRes();
    await getDeals({}, got);
    assert.equal(got.statusCode, 200);
    assert.equal(got.body.deals[0].id, "evo-two");
    assert.equal(got.body.deals[0].inStock[0], "160 cm");
    assert.equal(got.body.generatedAt, publicFeed(saved[0], saved[0].storedAt).generatedAt);
    assert.equal(got.body.timezone, "America/Denver");
  });

  it("404s when no feed is stored", async () => {
    const { getDeals } = createDealsHandlers({ read: async () => null });
    const res = mockRes();
    await getDeals({}, res);
    assert.equal(res.statusCode, 404);
  });

  it("rate limits the upload", async () => {
    const { postFeed } = createDealsHandlers({
      env: { DEALS_FEED_TOKEN: "night-token" },
      store: createMemoryStore(),
      limit: { max: 2, windowMs: 60_000 },
      now: () => new Date("2026-12-06T12:00:00Z"),
      replace: async () => ({}),
    });
    const req = { get: () => "Bearer night-token", headers: {}, ip: "198.51.100.4", body: sample() };
    const a = mockRes();
    const b = mockRes();
    const c = mockRes();
    await postFeed(req, a);
    await postFeed(req, b);
    await postFeed(req, c);
    assert.equal(a.statusCode, 200);
    assert.equal(b.statusCode, 200);
    assert.equal(c.statusCode, 429);
    assert.equal(c.headers["Retry-After"] > 0, true);
  });

  it("does not import storm, stick SMS, or the alert cron", () => {
    const files = [
      "controllers/deals.controller.js",
      "api/deals.routes.js",
      "models/dealsFeed.model.js",
      "utils/dealsFeed.js",
      "utils/dealsHandlers.js",
    ];
    for (const file of files) {
      const text = readFileSync(join(root, file), "utf8");
      assert.doesNotMatch(text, /weatherAlertService|stormAlertGate|ENABLE_POWDER_ALERT_CRON|twilio/i);
    }
    const index = readFileSync(join(root, "index.js"), "utf8");
    assert.match(index, /dealsRouter/);
    assert.match(index, /\/api\/deals/);
    assert.match(index, /DEALS_FEED_MAX_BYTES/);
    assert.match(index, /express\.json\(\{\s*limit:\s*DEALS_FEED_MAX_BYTES\s*\}\)/);
    assert.doesNotMatch(index, /256kb/);
  });
});
