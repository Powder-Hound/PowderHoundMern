import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BACKFILL_STICK_INCHES,
  backfillMissingSticks,
  hasNumericStick,
  needsStickBackfill,
} from "../utils/stickBackfill.js";
import { DEFAULT_STICK_INCHES } from "../utils/stormRadar.js";
import { User } from "../models/users.model.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function clone(value) {
  return structuredClone(value);
}

class FakeUsers {
  constructor(docs) {
    this.docs = docs.map((doc) => ({ ...doc, alertThreshold: doc.alertThreshold == null ? doc.alertThreshold : { ...doc.alertThreshold } }));
  }

  find() {
    const docs = this.docs;
    return {
      async *[Symbol.asyncIterator]() {
        for (const doc of docs) yield clone(doc);
      },
    };
  }

  async findOne(filter) {
    const doc = this.docs.find((row) => row._id === filter._id);
    return doc ? clone(doc) : null;
  }

  async updateOne(filter, update) {
    const doc = this.docs.find((row) => row._id === filter._id);
    if (!doc) return { modifiedCount: 0 };
    const next = update.$set["alertThreshold.preferredResorts"];
    if (!doc.alertThreshold || typeof doc.alertThreshold !== "object") {
      doc.alertThreshold = {};
    }
    if (doc.alertThreshold.preferredResorts === next) {
      return { modifiedCount: 0 };
    }
    doc.alertThreshold.preferredResorts = next;
    return { modifiedCount: 1 };
  }
}

describe("stick 12 backfill predicate", () => {
  it("treats missing, null, and non-numeric sticks as needing 12", () => {
    assert.equal(BACKFILL_STICK_INCHES, 12);
    assert.equal(needsStickBackfill({}), true);
    assert.equal(needsStickBackfill({ alertThreshold: {} }), true);
    assert.equal(needsStickBackfill({ alertThreshold: { preferredResorts: null } }), true);
    assert.equal(needsStickBackfill({ alertThreshold: { preferredResorts: "12" } }), true);
    assert.equal(needsStickBackfill({ alertThreshold: { preferredResorts: "" } }), true);
    assert.equal(needsStickBackfill({ alertThreshold: { preferredResorts: Number.NaN } }), true);
    assert.equal(
      needsStickBackfill({ alertThreshold: { preferredResorts: Number.POSITIVE_INFINITY } }),
      true
    );
    assert.equal(hasNumericStick(0), true);
    assert.equal(hasNumericStick(6), true);
    assert.equal(hasNumericStick(12), true);
  });

  it("leaves any stored finite number alone, including 0, 6, and 12", () => {
    assert.equal(needsStickBackfill({ alertThreshold: { preferredResorts: 0 } }), false);
    assert.equal(needsStickBackfill({ alertThreshold: { preferredResorts: 6 } }), false);
    assert.equal(needsStickBackfill({ alertThreshold: { preferredResorts: 8 } }), false);
    assert.equal(needsStickBackfill({ alertThreshold: { preferredResorts: 12 } }), false);
  });
});

describe("stick 12 backfill writes", () => {
  it("sets only missing sticks to 12 and is a no-op on the second run", async () => {
    const users = new FakeUsers([
      { _id: "missing" },
      { _id: "null-threshold", alertThreshold: null },
      { _id: "null-stick", alertThreshold: { preferredResorts: null, anyResort: 18 } },
      { _id: "string-stick", alertThreshold: { preferredResorts: "10" } },
      { _id: "nan-stick", alertThreshold: { preferredResorts: Number.NaN } },
      { _id: "saved-12", alertThreshold: { preferredResorts: 12, anyResort: 18 } },
      { _id: "saved-8", alertThreshold: { preferredResorts: 8 } },
      { _id: "saved-6", alertThreshold: { preferredResorts: 6 } },
      { _id: "saved-0", alertThreshold: { preferredResorts: 0 } },
    ]);
    const logs = [];

    const first = await backfillMissingSticks({
      collection: users,
      log: (line) => logs.push(line),
    });
    assert.equal(first.updated, 5);
    assert.equal(first.scanned, 9);
    assert.match(logs[0], /updated 5 users/);

    const byId = Object.fromEntries(users.docs.map((doc) => [doc._id, doc]));
    assert.equal(byId.missing.alertThreshold.preferredResorts, 12);
    assert.equal(byId["null-threshold"].alertThreshold.preferredResorts, 12);
    assert.equal(byId["null-stick"].alertThreshold.preferredResorts, 12);
    assert.equal(byId["null-stick"].alertThreshold.anyResort, 18);
    assert.equal(byId["string-stick"].alertThreshold.preferredResorts, 12);
    assert.equal(Number.isNaN(byId["nan-stick"].alertThreshold.preferredResorts), false);
    assert.equal(byId["nan-stick"].alertThreshold.preferredResorts, 12);
    assert.equal(byId["saved-12"].alertThreshold.preferredResorts, 12);
    assert.equal(byId["saved-8"].alertThreshold.preferredResorts, 8);
    assert.equal(byId["saved-6"].alertThreshold.preferredResorts, 6);
    assert.equal(byId["saved-0"].alertThreshold.preferredResorts, 0);

    const second = await backfillMissingSticks({
      collection: users,
      log: (line) => logs.push(line),
    });
    assert.equal(second.updated, 0);
    assert.match(logs[1], /updated 0 users/);
    assert.equal(byId["saved-8"].alertThreshold.preferredResorts, 8);
    assert.equal(byId["saved-6"].alertThreshold.preferredResorts, 6);
  });

  it("does not overwrite a stick saved after the scan", async () => {
    const users = new FakeUsers([{ _id: "racy" }]);
    const originalFindOne = users.findOne.bind(users);
    users.findOne = async (filter) => {
      users.docs[0].alertThreshold = { preferredResorts: 8 };
      return originalFindOne(filter);
    };

    const result = await backfillMissingSticks({
      collection: users,
      log: () => {},
    });
    assert.equal(result.updated, 0);
    assert.equal(users.docs[0].alertThreshold.preferredResorts, 8);
  });

  it("does not use the new 6 inch schema default as a stored stick", () => {
    assert.equal(DEFAULT_STICK_INCHES, 6);
    const fresh = new User({
      phoneNumber: "17205550100",
      phoneVerifySID: "VE_TEST_SID",
    });
    assert.equal(fresh.alertThreshold.preferredResorts, 6);
    assert.equal(needsStickBackfill({}), true);
    assert.equal(needsStickBackfill(fresh.toObject()), false);
  });
});

describe("stick 12 backfill wiring", () => {
  it("runs at startup after Mongo connects and before alert crons", () => {
    const index = readFileSync(join(root, "index.js"), "utf8");
    const connectAt = index.indexOf("await connectDB()");
    const backfillAt = index.indexOf("await backfillMissingSticks()");
    const listenAt = index.indexOf("app.listen");
    const cronAt = index.indexOf("startVisualCrossingCron()");
    assert.equal(connectAt > -1, true);
    assert.equal(backfillAt > connectAt, true);
    assert.equal(listenAt > backfillAt, true);
    assert.equal(cronAt > backfillAt, true);
    assert.match(index, /Stick backfill failed/);
    assert.match(index, /process\.exit\(1\)/);
  });

  it("exposes npm run backfill:stick12 and reads the raw users collection", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const script = readFileSync(join(root, "scripts/backfillStick12.js"), "utf8");
    const util = readFileSync(join(root, "utils/stickBackfill.js"), "utf8");
    assert.equal(pkg.scripts["backfill:stick12"], "node scripts/backfillStick12.js");
    assert.match(script, /MONGODB_URI/);
    assert.match(script, /backfillMissingSticks/);
    assert.match(util, /USERS_COLLECTION = "users"/);
    assert.match(util, /db\.collection\(USERS_COLLECTION\)/);
    assert.doesNotMatch(util, /User\.find/);
  });
});
