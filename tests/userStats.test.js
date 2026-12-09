import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import express from "express";
import mongoose from "mongoose";
import { User } from "../models/users.model.js";
import { createMemoryStore } from "../utils/otpRateLimit.js";
import {
  createUserStatsHandler,
  createUserStatsRouter,
} from "../api/stats.routes.js";
import {
  ACTIVE_ALERT_USERS_FILTER,
  ACTIVE_ALERT_USERS_WITH_RESORTS_FILTER,
  SECONDS_PER_DAY,
  bearerMatches,
  buildDefinitions,
  collectUserStats,
  countQuery,
  cutoffSeconds,
  newUsersFilter,
  presentedBearer,
  statsTokenEnabled,
  timingSafeEqualString,
} from "../utils/userStats.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "stats-read-token-0123456789abcdef";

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
      this.headers[name.toLowerCase()] = value;
      return this;
    },
  };
}

function mockReq({ authorization, ip = "203.0.113.10" } = {}) {
  const headers = {};
  if (authorization !== undefined) headers.authorization = authorization;
  return {
    ip,
    headers,
    get(name) {
      return headers[String(name).toLowerCase()];
    },
  };
}

function fakeModel(resolveCount) {
  const calls = [];
  return {
    calls,
    countDocuments(filter) {
      const query = {
        options: {},
        read(pref) {
          this.options.readPreference = { mode: pref };
          return this;
        },
        then(onFulfilled, onRejected) {
          try {
            calls.push({
              filter,
              readPreference: query.options.readPreference?.mode,
            });
            return Promise.resolve(resolveCount(filter)).then(onFulfilled, onRejected);
          } catch (err) {
            return Promise.reject(err).then(onFulfilled, onRejected);
          }
        },
      };
      return query;
    },
  };
}

describe("stats token check", () => {
  it("stays disabled when STATS_READ_TOKEN is unset or shorter than 32 chars", () => {
    assert.equal(statsTokenEnabled({}), false);
    assert.equal(statsTokenEnabled({ STATS_READ_TOKEN: "" }), false);
    assert.equal(statsTokenEnabled({ STATS_READ_TOKEN: "x".repeat(31) }), false);
    assert.equal(statsTokenEnabled({ STATS_READ_TOKEN: "x".repeat(32) }), true);
    assert.equal(statsTokenEnabled({ STATS_READ_TOKEN: 12345678901234567890123456789012 }), false);
  });

  it("compares Bearer tokens with timingSafeEqual and rejects a length mismatch", () => {
    assert.equal(timingSafeEqualString(TOKEN, TOKEN), true);
    assert.equal(timingSafeEqualString("short", TOKEN), false);
    assert.equal(timingSafeEqualString("", TOKEN), false);
    assert.equal(bearerMatches(`Bearer ${TOKEN}`, TOKEN), true);
    assert.equal(bearerMatches(`Bearer ${"a".repeat(8)}`, TOKEN), false);
    assert.equal(bearerMatches("bearer " + TOKEN, TOKEN), false);
    assert.equal(bearerMatches(TOKEN, TOKEN), false);
    assert.equal(presentedBearer(["Bearer " + TOKEN]), "");
    assert.equal(bearerMatches(["Bearer " + TOKEN], TOKEN), false);
  });

  it("returns 404 and does not count when the token is disabled", async () => {
    let counts = 0;
    const handler = createUserStatsHandler({
      env: { STATS_READ_TOKEN: "too-short" },
      store: createMemoryStore(),
      collect: async () => {
        counts += 1;
        return {};
      },
    });
    const res = mockRes();
    await handler(mockReq({ authorization: `Bearer ${TOKEN}` }), res);
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.error, "not_found");
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(counts, 0);

    const unsetHandler = createUserStatsHandler({
      env: {},
      store: createMemoryStore(),
      collect: async () => {
        counts += 1;
        return {};
      },
    });
    const unset = mockRes();
    await unsetHandler(mockReq({ authorization: `Bearer ${TOKEN}` }), unset);
    assert.equal(unset.statusCode, 404);
    assert.equal(counts, 0);
  });

  it("returns 401 for a missing or wrong bearer and does not count", async () => {
    let counts = 0;
    const handler = createUserStatsHandler({
      env: { STATS_READ_TOKEN: TOKEN },
      store: createMemoryStore(),
      collect: async () => {
        counts += 1;
        return {};
      },
    });
    for (const authorization of [undefined, "Bearer wrong-token-0123456789abcdef", TOKEN]) {
      const res = mockRes();
      await handler(mockReq({ authorization }), res);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.error, "unauthorized");
      assert.equal(res.headers["cache-control"], "no-store");
      assert.equal(JSON.stringify(res.body).includes(TOKEN), false);
    }
    assert.equal(counts, 0);
  });

  it("rate-limits per IP without logging the token", async () => {
    const logs = [];
    const original = console.error;
    console.error = (...args) => logs.push(args.join(" "));
    try {
      const handler = createUserStatsHandler({
        env: { STATS_READ_TOKEN: TOKEN },
        store: createMemoryStore(),
        limit: { max: 2, windowMs: 60_000 },
        now: () => new Date("2026-12-09T00:00:00.000Z"),
        collect: async () => ({ ok: true }),
      });
      const auth = { authorization: `Bearer ${TOKEN}` };
      const first = mockRes();
      const second = mockRes();
      const third = mockRes();
      await handler(mockReq(auth), first);
      await handler(mockReq(auth), second);
      await handler(mockReq(auth), third);
      assert.equal(first.statusCode, 200);
      assert.equal(second.statusCode, 200);
      assert.equal(third.statusCode, 429);
      assert.equal(third.headers["retry-after"] !== undefined, true);
      assert.equal(third.headers["cache-control"], "no-store");

      const other = mockRes();
      await handler(mockReq({ ...auth, ip: "203.0.113.11" }), other);
      assert.equal(other.statusCode, 200);
      assert.equal(logs.some((line) => line.includes(TOKEN)), false);
    } finally {
      console.error = original;
    }
  });
});

describe("user stats window math", () => {
  const now = new Date("2026-12-09T12:00:00.900Z");

  it("uses rolling 86400-second windows from the floored unix second", () => {
    const nowSeconds = Math.floor(now.getTime() / 1000);
    assert.equal(cutoffSeconds(now, 1), nowSeconds - SECONDS_PER_DAY);
    assert.equal(cutoffSeconds(now, 7), nowSeconds - 7 * SECONDS_PER_DAY);
    assert.equal(cutoffSeconds(now, 30), nowSeconds - 30 * SECONDS_PER_DAY);
    assert.equal(
      new Date(cutoffSeconds(now, 1) * 1000).toISOString(),
      "2026-12-08T12:00:00.000Z"
    );
    assert.equal(
      new Date(cutoffSeconds(now, 30) * 1000).toISOString(),
      "2026-11-09T12:00:00.000Z"
    );
  });

  it("builds an ObjectId lower bound with createFromTime", () => {
    const filter = newUsersFilter(now, 1);
    const expected = mongoose.Types.ObjectId.createFromTime(cutoffSeconds(now, 1));
    assert.equal(String(filter._id.$gte), String(expected));
    assert.equal(filter._id.$gte.getTimestamp().toISOString(), "2026-12-08T12:00:00.000Z");
    assert.deepEqual(Object.keys(filter), ["_id"]);
  });

  it("states the ObjectId filter in each window definition", () => {
    const definitions = buildDefinitions(now);
    for (const [key, days] of [
      ["newUsers.last1d", 1],
      ["newUsers.last7d", 7],
      ["newUsers.last30d", 30],
    ]) {
      const seconds = cutoffSeconds(now, days);
      assert.match(definitions[key], new RegExp(`ObjectId.createFromTime\\(${seconds}\\)`));
      assert.match(definitions[key], /not createdAt/);
      assert.match(definitions[key], /secondaryPreferred/);
    }
    assert.match(definitions["totals.users"], /Filter: \{\}/);
    assert.match(
      definitions.activeAlertUsers,
      /notificationsActive\.phone":true/
    );
    assert.match(definitions.activeAlertUsers, /no Alert subscription collection/);
    assert.equal(
      definitions.activeAlertUsersWithResorts.includes(
        JSON.stringify(ACTIVE_ALERT_USERS_WITH_RESORTS_FILTER)
      ),
      true
    );
    assert.match(
      definitions.activeAlertUsersWithResorts,
      /phone defaults to true, so activeAlertUsers is close to the total and this stricter number is the better proxy for users who chose alerts/
    );
  });
});

describe("collectUserStats is count-only", () => {
  it("counts with secondaryPreferred and returns counts without PII", async () => {
    const now = new Date("2026-12-09T12:00:00.900Z");
    const model = fakeModel((filter) => {
      if (filter.$and) return 5;
      if (filter.$or) return 4;
      if (filter._id) {
        const seconds = filter._id.$gte.getTimestamp().getTime() / 1000;
        if (seconds === cutoffSeconds(now, 1)) return 1;
        if (seconds === cutoffSeconds(now, 7)) return 2;
        if (seconds === cutoffSeconds(now, 30)) return 3;
      }
      if (Object.keys(filter).length === 0) return 10;
      return -1;
    });

    const stats = await collectUserStats({ model, now });
    assert.deepEqual(stats.totals, { users: 10 });
    assert.deepEqual(stats.newUsers, { last1d: 1, last7d: 2, last30d: 3 });
    assert.equal(stats.activeAlertUsers, 4);
    assert.equal(stats.activeAlertUsersWithResorts, 5);
    assert.equal(stats.generatedAt, now.toISOString());
    assert.equal(model.calls.length, 6);
    for (const call of model.calls) {
      assert.equal(call.readPreference, "secondaryPreferred");
    }
    const active = model.calls.find((call) => call.filter.$or);
    assert.deepEqual(active.filter, ACTIVE_ALERT_USERS_FILTER);
    const withResorts = model.calls.find((call) => call.filter.$and);
    assert.deepEqual(withResorts.filter, ACTIVE_ALERT_USERS_WITH_RESORTS_FILTER);
    assert.deepEqual(withResorts.filter, {
      $and: [
        ACTIVE_ALERT_USERS_FILTER,
        { "resortPreference.resorts.0": { $exists: true } },
      ],
    });
    assert.equal(withResorts.readPreference, "secondaryPreferred");

    const text = JSON.stringify(stats);
    assert.equal(text.includes("phoneNumber"), false);
    assert.equal(text.includes("email"), true); // definition names the email flag
    assert.equal(text.includes("@"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(stats, "users"), false);
  });

  it("refuses $out and $merge before calling the model", () => {
    const model = fakeModel(() => 0);
    assert.throws(() => countQuery(model, { $out: "users" }), /write stages/);
    assert.throws(
      () => countQuery(model, { $or: [{ $merge: { into: "users" } }] }),
      /write stages/
    );
    assert.equal(model.calls.length, 0);
  });

  it("pins a real User countDocuments query to secondaryPreferred without executing it", () => {
    const query = countQuery(User, {});
    assert.equal(query.options.readPreference.mode, "secondaryPreferred");
    assert.equal(typeof query.exec, "function");
  });

  it("does not put the bearer token in a count failure body", async () => {
    const logs = [];
    const original = console.error;
    console.error = (...args) => logs.push(args.join(" "));
    try {
      const handler = createUserStatsHandler({
        env: { STATS_READ_TOKEN: TOKEN },
        store: createMemoryStore(),
        collect: async () => {
          throw new Error("count failed");
        },
      });
      const res = mockRes();
      await handler(mockReq({ authorization: `Bearer ${TOKEN}` }), res);
      assert.equal(res.statusCode, 500);
      assert.equal(res.body.error, "stats_failed");
      assert.equal(JSON.stringify(res.body).includes(TOKEN), false);
      assert.equal(logs.some((line) => line.includes(TOKEN)), false);
      assert.match(logs.join("\n"), /count failed/);
    } finally {
      console.error = original;
    }
  });
});

describe("GET /api/internal/stats/users", () => {
  it("is mounted under the /api prefix and the shell script shares collectUserStats", () => {
    const index = readFileSync(join(root, "index.js"), "utf8");
    const script = readFileSync(join(root, "scripts/user-stats.js"), "utf8");
    const pkg = readFileSync(join(root, "package.json"), "utf8");
    const example = readFileSync(join(root, ".env.example"), "utf8");
    assert.match(index, /app\.use\("\/api\/internal\/stats", statsRouter\)/);
    assert.match(script, /MONGODB_URI/);
    assert.match(script, /collectUserStats/);
    assert.doesNotMatch(script, /process\.env\.STATS_READ_TOKEN/);
    assert.match(pkg, /"stats:users": "node scripts\/user-stats\.js"/);
    assert.match(example, /^STATS_READ_TOKEN=$/m);
    assert.doesNotMatch(example, /STATS_READ_TOKEN=.+/);
  });

  it("serves the stats JSON on the router path", async () => {
    const now = new Date("2026-12-09T12:00:00.000Z");
    const app = express();
    app.use(
      "/api/internal/stats",
      createUserStatsRouter({
        env: { STATS_READ_TOKEN: TOKEN },
        store: createMemoryStore(),
        now: () => now,
        collect: async () => collectUserStats({
          model: fakeModel((filter) =>
            filter.$and ? 3 : filter.$or ? 2 : filter._id ? 1 : 9
          ),
          now,
        }),
      })
    );
    const server = await new Promise((resolve, reject) => {
      const listening = app.listen(0, "127.0.0.1");
      listening.once("listening", () => resolve(listening));
      listening.once("error", reject);
    });
    try {
      const { port } = server.address();
      const response = await fetch(`http://127.0.0.1:${port}/api/internal/stats/users`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(body.totals.users, 9);
      assert.equal(body.newUsers.last1d, 1);
      assert.equal(body.newUsers.last7d, 1);
      assert.equal(body.newUsers.last30d, 1);
      assert.equal(body.activeAlertUsers, 2);
      assert.equal(body.activeAlertUsersWithResorts, 3);
      assert.equal(body.generatedAt, now.toISOString());
      assert.equal(typeof body.definitions["totals.users"], "string");
      assert.equal(typeof body.definitions.activeAlertUsers, "string");
      assert.match(
        body.definitions.activeAlertUsersWithResorts,
        /"resortPreference\.resorts\.0":\{"\$exists":true\}/
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
