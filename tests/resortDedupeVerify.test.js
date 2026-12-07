import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  committedDroppedIds,
  formatVerifyReport,
  verifyDatabase,
  verifyResortIdRefs,
} from "../scripts/dedupeResorts.js";

const DROPPED = "67b0fae68ff4e2851cea446a";
const KEPT = "66eb1b97cbd1c8aacee63a84";

function cursor(rows) {
  return {
    toArray: async () => rows,
    async *[Symbol.asyncIterator]() {
      for (const row of rows) yield row;
    },
  };
}

describe("--verify", () => {
  it("uses the nine committed dropped ids", () => {
    const dropped = committedDroppedIds();
    assert.equal(dropped.length, 9);
    assert.equal(dropped.some((row) => row.id === DROPPED), true);
    assert.equal(dropped.some((row) => row.id === KEPT), false);
  });

  it("exits clean when users and notifications have no dropped ids", () => {
    const dropped = committedDroppedIds();
    const report = verifyResortIdRefs({
      users: [
        {
          _id: "user-kept",
          resortPreference: { resorts: [KEPT] },
          alertThreshold: { preferredResorts: 12 },
        },
      ],
      notifications: [{ _id: "note-kept", resortId: KEPT, message: "snow" }],
      dropped,
    });
    assert.equal(report.ok, true);
    assert.equal(report.userResortDocs, 0);
    assert.equal(report.userThresholdDocs, 0);
    assert.equal(report.notificationDocs, 0);
    const text = formatVerifyReport(report).join("\n");
    assert.match(text, /no dropped ids remain/);
  });

  it("lists counts and fails when a dropped id remains", async () => {
    const dropped = committedDroppedIds();
    const users = [
      {
        _id: "user-follow",
        resortPreference: { resorts: [DROPPED, KEPT] },
        alertThreshold: { preferredResorts: 12 },
      },
      {
        _id: "user-threshold",
        resortPreference: { resorts: [KEPT] },
        alertThreshold: { byResort: { [DROPPED]: 8 } },
      },
    ];
    const notifications = [
      { _id: "note-old", resortId: DROPPED, message: "snow" },
      { _id: "note-kept", resortId: KEPT, message: "snow" },
    ];
    const report = verifyResortIdRefs({ users, notifications, dropped });
    assert.equal(report.ok, false);
    assert.equal(report.userResortDocs, 1);
    assert.equal(report.userThresholdDocs, 1);
    assert.equal(report.notificationDocs, 1);
    const text = formatVerifyReport(report).join("\n");
    assert.match(text, /users\.resortPreference\.resorts docs: 1/);
    assert.match(text, /users\.alertThreshold docs: 1/);
    assert.match(text, /notifications\.resortId docs: 1/);
    assert.match(text, new RegExp(`${DROPPED} Arapahoe Basin Ski Area: resorts 1, alertThreshold 1, notifications 1`));
    assert.match(text, /Verify failed/);

    const db = {
      collection(name) {
        const rows = name === "users" ? users : name === "notifications" ? notifications : [];
        return { find() { return cursor(rows); } };
      },
    };
    const fromDb = await verifyDatabase(db, dropped);
    assert.equal(fromDb.ok, false);
    assert.equal(fromDb.notificationDocs, 1);
    assert.equal(fromDb.userResortDocs, 1);
  });
});
