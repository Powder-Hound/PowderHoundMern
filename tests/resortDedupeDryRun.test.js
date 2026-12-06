import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadJoinedCatalog } from "../utils/resortDedupe.js";
import { analyzeDatabase, printSummary } from "../scripts/dedupeResorts.js";
import { RESORT_PAIRS } from "./fixtures/clientResortPairs.js";

const ARAPAHOE_DROPPED = "67b0fae68ff4e2851cea446a";
const ARAPAHOE_KEPT = "66eb1b97cbd1c8aacee63a84";
const NORDIC_DROPPED = "67b0fae68ff4e2851cea44c9";

function idValue(value) {
  if (value == null) return "";
  if (typeof value === "object" && value.$in) return value;
  return String(value);
}

function matches(row, query) {
  if (!query || Object.keys(query).length === 0) return true;
  if (query.$or) return query.$or.some((clause) => matches(row, clause));
  return Object.entries(query).every(([key, expected]) => {
    const actual = key.split(".").reduce((cursor, part) => cursor?.[part], row);
    if (expected && typeof expected === "object" && expected.$in) {
      const allowed = new Set(expected.$in.map((item) => String(item)));
      if (Array.isArray(actual)) return actual.some((item) => allowed.has(String(item)));
      return allowed.has(String(actual));
    }
    return String(actual) === idValue(expected);
  });
}

function cursor(rows) {
  return {
    toArray: async () => rows,
    async *[Symbol.asyncIterator]() {
      for (const row of rows) yield row;
    },
  };
}

function memoryDb(collections) {
  return {
    databaseName: "powalert-test",
    collection(name) {
      const rows = collections[name] || [];
      return {
        find(query = {}) {
          return cursor(rows.filter((row) => matches(row, query)));
        },
        aggregate(pipeline) {
          let current = rows.map((row) => structuredClone(row));
          for (const stage of pipeline) {
            if (stage.$unwind) {
              const path = String(stage.$unwind).replace(/^\$/, "").split(".");
              const next = [];
              for (const row of current) {
                let list = row;
                for (const part of path) list = list?.[part];
                if (!Array.isArray(list)) continue;
                for (const item of list) {
                  const copy = structuredClone(row);
                  let cursorRow = copy;
                  for (let index = 0; index < path.length - 1; index += 1) {
                    cursorRow = cursorRow[path[index]];
                  }
                  cursorRow[path[path.length - 1]] = item;
                  next.push(copy);
                }
              }
              current = next;
            }
            if (stage.$group) {
              const expr = stage.$group._id;
              const field = String(expr).replace(/^\$/, "").split(".");
              const counts = new Map();
              for (const row of current) {
                let value = row;
                for (const part of field) value = value?.[part];
                const key = String(value);
                counts.set(key, (counts.get(key) || 0) + 1);
              }
              current = [...counts].map(([_id, n]) => ({ _id, n }));
            }
          }
          return { toArray: async () => current };
        },
      };
    },
    listCollections() {
      return {
        toArray: async () => Object.keys(collections).map((name) => ({ name })),
      };
    },
  };
}

describe("seeded test database dry-run", () => {
  it("prints each dropped id's followers and the user and notification docs", async () => {
    const resorts = loadJoinedCatalog().map((resort) => ({ ...resort, _id: resort.id }));
    const users = [
      {
        _id: "user-both",
        resortPreference: { resorts: [ARAPAHOE_DROPPED, ARAPAHOE_KEPT] },
        alertThreshold: { preferredResorts: 12, byResort: { [ARAPAHOE_DROPPED]: 8 } },
      },
      {
        _id: "user-nordic",
        resortPreference: {
          resorts: [NORDIC_DROPPED, "66eb1b97cbd1c8aacee63a7a"],
        },
        alertThreshold: { preferredResorts: 12 },
      },
      {
        _id: "user-other",
        resortPreference: { resorts: ["66eb1b97cbd1c8aacee63a77"] },
        alertThreshold: { preferredResorts: 12 },
      },
    ];
    const notifications = [
      { _id: "note-abasin", resortId: ARAPAHOE_DROPPED, message: "Powder at A-Basin" },
      { _id: "note-kept", resortId: ARAPAHOE_KEPT, message: "Powder at the kept hill" },
    ];
    const db = memoryDb({
      resorts,
      users,
      notifications,
      forecastSnapshots: [],
      resortWeatherData: [],
      expediaLinks: [],
      stormAlertStates: [],
      obsDaily: [],
      forecastIngestRuns: [],
      admin_audit: [],
    });

    const analyzed = await analyzeDatabase(db);
    const lines = [];
    const original = console.log;
    console.log = (...args) => lines.push(args.join(" "));
    try {
      printSummary({
        plan: analyzed.live,
        built: analyzed.built,
        source: "MongoDB database powalert-test (read-only until --write)",
        drift: analyzed.drift,
        mode: "dry-run",
      });
    } finally {
      console.log = original;
    }
    const text = lines.join("\n");
    assert.match(text, /Mode: dry-run \(no writes\)/);
    assert.equal(text.includes("Mode: --write"), false);
    for (const pair of RESORT_PAIRS) {
      const followers = pair.also[0] === ARAPAHOE_DROPPED || pair.also[0] === NORDIC_DROPPED ? 1 : 0;
      assert.match(text, new RegExp(`${pair.also[0]} [^:]+: ${followers} followers`));
    }
    assert.match(text, /User docs that would be rewritten: 2/);
    assert.match(text, /user-both fields: alertThreshold, resortPreference\.resorts/);
    assert.match(text, /user-nordic fields: resortPreference\.resorts/);
    assert.equal(text.includes("user-other"), false);
    assert.match(text, /Notification docs that would be rewritten: 1/);
    assert.match(text, new RegExp(`note-abasin resortId -> ${ARAPAHOE_KEPT}`));
    assert.equal(text.includes("note-kept"), false);
    assert.equal(analyzed.drift.length, 0);
  });
});
