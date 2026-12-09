/* global process */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  ARAPAHOE_DUPLICATE_RESORT_ID,
  ARAPAHOE_RESORT_ID,
  CREATOR_LINK_RE,
  CRYSTAL_MI_RESORT_ID,
  CRYSTAL_WA_LINK,
  CRYSTAL_WA_RESORT_ID,
  DEGREES_49_KEEP_DOC_ID,
  DEGREES_49_RESORT_ID,
  EMPTY_SLUG_RESORT_IDS,
  LAKE_LOUISE_RESORT_ID,
  SHARED_CRYSTAL_SLUG,
  SNOWBIRD_BAD_DOC_ID,
  SNOWBIRD_RESORT_ID,
  chooseExpediaLinkDoc,
  isServableExpediaLink,
  linkListError,
  mongoId,
  parseCreatorLinksCsv,
  planExpediaLinkMigration,
  presentExpediaLinkDocs,
  sanitizeResortPayload,
  servableLinks,
} from "../utils/expediaAffiliateLinks.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const snapshotPath = join(root, "data", "test.expediaLinks_new.json");
const csvPath = join(root, "data", "expedia-creator-links-top40.csv");
const scriptPath = join(root, "scripts", "loadExpediaCreatorLinks.js");

const docs = JSON.parse(readFileSync(snapshotPath, "utf8"));
const assignments = parseCreatorLinksCsv(readFileSync(csvPath, "utf8"));

const SNOWBIRD_KEEP_DOC_ID = "67a554bd29ce461a1d84b6fc";
const DEGREES_49_DROP_DOC_ID = "67a5663629ce461a1d84b7ba";
const ARAPAHOE_DUP_DOC_ID = "67b105af3c600b23bbc9b8a7";
const EMPTY_SLUG_DOC_IDS = [
  "67b11d070d3f64d697a68dab",
  "67b11e2c0d3f64d697a68dd1",
  "67b124300d3f64d697a68deb",
];
const BARE_SLUG = "https://expedia.com/affiliates/powalert/";

function runScript(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: root,
      env: { ...process.env, MONGODB_URI: "mongodb://127.0.0.1:1/do-not-connect", ...env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`script timed out\n${stdout}\n${stderr}`));
    }, 8000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe("creator link CSV", () => {
  it("has 40 resorts, 39 unique Creator links, and the shared Park City link", () => {
    assert.equal(assignments.length, 40);
    assert.equal(new Set(assignments.map((row) => row.resortId)).size, 40);
    const links = assignments.map((row) => row.affiliateLink);
    for (const link of links) assert.match(link, CREATOR_LINK_RE);
    assert.equal(new Set(links).size, 39);
    const shared = assignments.filter((row) => row.affiliateLink === "https://expedia.com/affiliate/f43J4Un");
    assert.deepEqual(
      shared.map((row) => row.resortId).sort(),
      ["66eb1b97cbd1c8aacee63a71", "66eb1b97cbd1c8aacee63a72"].sort()
    );
    const crystal = assignments.find((row) => row.resortId === CRYSTAL_WA_RESORT_ID);
    assert.equal(crystal.affiliateLink, CRYSTAL_WA_LINK);
    assert.equal(
      assignments.find((row) => row.resortId === LAKE_LOUISE_RESORT_ID).affiliateLink,
      "https://expedia.com/affiliate/7jrc59c"
    );
    assert.equal(
      assignments.find((row) => row.resortId === SNOWBIRD_RESORT_ID).affiliateLink,
      "https://expedia.com/affiliate/xKXQFRj"
    );
    assert.equal(
      assignments.find((row) => row.resortId === ARAPAHOE_RESORT_ID).affiliateLink,
      "https://expedia.com/affiliate/4yKC5l9"
    );
  });
});

describe("servable link guard", () => {
  it("drops empty, bare powalert, and malformed links", () => {
    assert.equal(isServableExpediaLink(""), false);
    assert.equal(isServableExpediaLink("   "), false);
    assert.equal(isServableExpediaLink(null), false);
    assert.equal(isServableExpediaLink(BARE_SLUG), false);
    assert.equal(isServableExpediaLink("https://expedia.com/affiliates/powalert"), false);
    assert.equal(isServableExpediaLink("https://www.expedia.com/affiliates/powalert/"), false);
    assert.equal(isServableExpediaLink("https://expedia.com/affiliate/"), false);
    assert.equal(isServableExpediaLink("https://example.com/affiliate/abc"), false);
    assert.equal(isServableExpediaLink("not-a-url"), false);
    assert.equal(isServableExpediaLink("https://expedia.com/affiliate/xKXQFRj"), true);
    assert.equal(isServableExpediaLink("https://expedia.com/affiliates/powalert/snowbird"), true);
    assert.equal(isServableExpediaLink("https://expedia.com/affiliates/powalert/49degreesnorth"), true);
    assert.deepEqual(servableLinks([BARE_SLUG, "", "https://expedia.com/affiliate/xKXQFRj"]), [
      "https://expedia.com/affiliate/xKXQFRj",
    ]);
    assert.deepEqual(
      servableLinks([
        "https://expedia.com/affiliate/xKXQFRj",
        "https://expedia.com/affiliate/7jrc59c",
      ]),
      ["https://expedia.com/affiliate/xKXQFRj"]
    );
    assert.equal(linkListError([BARE_SLUG]), "Expedia link is empty or malformed");
    assert.equal(linkListError([]), "Links should be a non-empty array");
    assert.equal(linkListError(["https://expedia.com/affiliates/powalert/snowbird"]), null);
  });

  it("returns at most one link document per resort and skips the bad Snowbird doc", () => {
    const bad = {
      _id: { $oid: SNOWBIRD_BAD_DOC_ID },
      resortId: { $oid: SNOWBIRD_RESORT_ID },
      links: ["https://expedia.com/affiliates/powalert/lakelouise"],
    };
    const good = {
      _id: { $oid: SNOWBIRD_KEEP_DOC_ID },
      resortId: { $oid: SNOWBIRD_RESORT_ID },
      links: ["https://expedia.com/affiliates/powalert/snowbird"],
    };
    const empty = {
      _id: { $oid: EMPTY_SLUG_DOC_IDS[0] },
      resortId: { $oid: EMPTY_SLUG_RESORT_IDS[0] },
      links: [BARE_SLUG],
    };
    const other = {
      _id: { $oid: "67a54eaa29ce461a1d84b6c0" },
      resortId: { $oid: "66eb1b97cbd1c8aacee63a77" },
      links: ["https://expedia.com/affiliates/powalert/beavermountain"],
    };
    const chosen = chooseExpediaLinkDoc([bad, good]);
    assert.equal(mongoId(chosen._id), SNOWBIRD_KEEP_DOC_ID);
    assert.deepEqual(chosen.links, ["https://expedia.com/affiliates/powalert/snowbird"]);
    assert.equal(chooseExpediaLinkDoc([empty]), null);
    const listed = presentExpediaLinkDocs([bad, empty, good, other]);
    assert.equal(listed.length, 2);
    assert.deepEqual(
      listed.map((doc) => mongoId(doc.resortId)).sort(),
      [SNOWBIRD_RESORT_ID, "66eb1b97cbd1c8aacee63a77"].sort()
    );
    assert.equal(listed.filter((doc) => mongoId(doc.resortId) === SNOWBIRD_RESORT_ID).length, 1);
  });

  it("shapes a resort payload to one object or null without mutating the input", () => {
    const bad = {
      _id: { $oid: SNOWBIRD_BAD_DOC_ID },
      resortId: { $oid: SNOWBIRD_RESORT_ID },
      links: ["https://expedia.com/affiliates/powalert/lakelouise"],
    };
    const good = {
      _id: { $oid: SNOWBIRD_KEEP_DOC_ID },
      resortId: { $oid: SNOWBIRD_RESORT_ID },
      links: ["https://expedia.com/affiliates/powalert/snowbird", BARE_SLUG],
    };
    const input = {
      _id: SNOWBIRD_RESORT_ID,
      resortName: "Snowbird",
      expediaLink: [bad, good],
    };
    const shaped = sanitizeResortPayload(input);
    assert.equal(Array.isArray(shaped.expediaLink), false);
    assert.equal(mongoId(shaped.expediaLink._id), SNOWBIRD_KEEP_DOC_ID);
    assert.deepEqual(shaped.expediaLink.links, ["https://expedia.com/affiliates/powalert/snowbird"]);
    assert.equal(input.expediaLink.length, 2);
    assert.equal(input.expediaLink[1].links.length, 2);

    const bare = sanitizeResortPayload({
      _id: EMPTY_SLUG_RESORT_IDS[0],
      resortName: "Nordic Mountain",
      expediaLink: {
        _id: { $oid: EMPTY_SLUG_DOC_IDS[0] },
        resortId: { $oid: EMPTY_SLUG_RESORT_IDS[0] },
        links: [BARE_SLUG],
      },
    });
    assert.equal(bare.expediaLink, null);

    const legacy = sanitizeResortPayload({
      resortName: "Beaver Mountain",
      expediaLink: {
        _id: { $oid: "67a54eaa29ce461a1d84b6c0" },
        links: ["https://expedia.com/affiliates/powalert/beavermountain"],
      },
    });
    assert.deepEqual(legacy.expediaLink.links, [
      "https://expedia.com/affiliates/powalert/beavermountain",
    ]);
  });
});

describe("creator link migration plan", () => {
  const plan = planExpediaLinkMigration(docs, assignments);

  it("maps each of the 40 resorts to its exact affiliate link", () => {
    const byResort = new Map();
    for (const doc of plan.nextDocs) {
      const resortId = mongoId(doc.resortId);
      assert.equal(byResort.has(resortId), false, `duplicate resort ${resortId}`);
      byResort.set(resortId, doc);
      assert.equal(doc.links.length, 1);
    }
    const creatorLinks = [];
    for (const row of assignments) {
      const doc = byResort.get(row.resortId);
      assert.ok(doc, row.resortId);
      assert.equal(doc.links[0], row.affiliateLink);
      assert.match(doc.links[0], CREATOR_LINK_RE);
      creatorLinks.push(doc.links[0]);
    }
    assert.equal(new Set(creatorLinks).size, 39);
  });

  it("reports the snapshot diff and leaves every other resort unchanged", () => {
    assert.equal(plan.summary.docsIn, 329);
    assert.equal(plan.summary.rowsChanged, 40);
    assert.equal(plan.summary.rowsRemoved, 6);
    assert.equal(plan.summary.rowsUnchanged, 283);
    assert.equal(plan.summary.rowsInserted, 0);
    assert.equal(docs.length, 329);

    const changed = new Set(plan.changes.map((change) => change.docId));
    const removed = new Set(plan.removals.map((removal) => removal.docId));
    assert.equal(changed.size, 40);
    assert.equal(removed.size, 6);
    for (const doc of docs) {
      const docId = mongoId(doc._id);
      if (changed.has(docId) || removed.has(docId)) continue;
      const next = plan.nextDocs.find((item) => mongoId(item._id) === docId);
      assert.ok(next);
      assert.deepEqual(next.links, doc.links);
    }

    const again = planExpediaLinkMigration(plan.nextDocs, assignments);
    assert.equal(again.summary.rowsChanged, 0);
    assert.equal(again.summary.rowsRemoved, 0);
    assert.equal(again.summary.rowsInserted, 0);
    assert.equal(again.summary.rowsUnchanged, plan.nextDocs.length);
  });

  it("repairs Snowbird, Lake Louise, empty slugs, 49 Degrees North, and Arapahoe Basin", () => {
    const removed = new Map(plan.removals.map((removal) => [removal.docId, removal.reason]));
    assert.equal(removed.get(SNOWBIRD_BAD_DOC_ID), "snowbird-wrong-lake-louise");
    assert.equal(removed.get(DEGREES_49_DROP_DOC_ID), "duplicate-doc");
    assert.equal(removed.get(ARAPAHOE_DUP_DOC_ID), "arapahoe-duplicate-seed");
    for (const docId of EMPTY_SLUG_DOC_IDS) {
      assert.equal(removed.get(docId), "empty-powalert-slug");
    }
    assert.equal(removed.size, 6);

    const snowbird = plan.nextDocs.filter((doc) => mongoId(doc.resortId) === SNOWBIRD_RESORT_ID);
    assert.equal(snowbird.length, 1);
    assert.equal(mongoId(snowbird[0]._id), SNOWBIRD_KEEP_DOC_ID);
    assert.deepEqual(snowbird[0].links, ["https://expedia.com/affiliate/xKXQFRj"]);

    const louise = plan.nextDocs.find((doc) => mongoId(doc.resortId) === LAKE_LOUISE_RESORT_ID);
    assert.deepEqual(louise.links, ["https://expedia.com/affiliate/7jrc59c"]);

    const degrees = plan.nextDocs.filter((doc) => mongoId(doc.resortId) === DEGREES_49_RESORT_ID);
    assert.equal(degrees.length, 1);
    assert.equal(mongoId(degrees[0]._id), DEGREES_49_KEEP_DOC_ID);
    assert.deepEqual(degrees[0].links, ["https://expedia.com/affiliates/powalert/49degreesnorth"]);

    const arapahoe = plan.nextDocs.find((doc) => mongoId(doc.resortId) === ARAPAHOE_RESORT_ID);
    assert.deepEqual(arapahoe.links, ["https://expedia.com/affiliate/4yKC5l9"]);
    assert.equal(
      plan.nextDocs.some((doc) => mongoId(doc.resortId) === ARAPAHOE_DUPLICATE_RESORT_ID),
      false
    );
    for (const resortId of EMPTY_SLUG_RESORT_IDS) {
      assert.equal(plan.nextDocs.some((doc) => mongoId(doc.resortId) === resortId), false);
    }
    assert.equal(
      plan.nextDocs.some((doc) => (doc.links || []).some((link) => String(link).includes("/affiliates/powalert/"))),
      true
    );
    assert.equal(
      plan.nextDocs.some((doc) => (doc.links || []).includes(BARE_SLUG)),
      false
    );
  });

  it("puts the Enumclaw link only on Washington Crystal and flags Michigan", () => {
    const holders = plan.nextDocs.filter((doc) => doc.links.includes(CRYSTAL_WA_LINK));
    assert.equal(holders.length, 1);
    assert.equal(mongoId(holders[0].resortId), CRYSTAL_WA_RESORT_ID);

    const michigan = plan.nextDocs.filter((doc) => mongoId(doc.resortId) === CRYSTAL_MI_RESORT_ID);
    assert.equal(michigan.length, 1);
    assert.deepEqual(michigan[0].links, [SHARED_CRYSTAL_SLUG]);
    assert.equal(michigan[0].links.includes(CRYSTAL_WA_LINK), false);
    assert.equal(
      plan.flags.some(
        (flag) =>
          flag.resortId === CRYSTAL_MI_RESORT_ID &&
          flag.reason === "michigan-still-on-shared-crystalmountain-slug" &&
          flag.link === SHARED_CRYSTAL_SLUG
      ),
      true
    );
    assert.equal(
      plan.changes.some((change) => change.resortId === CRYSTAL_MI_RESORT_ID),
      false
    );
    assert.equal(
      plan.removals.some((removal) => removal.resortId === CRYSTAL_MI_RESORT_ID),
      false
    );
  });

  it("refuses to assign the Enumclaw link to any other resort", () => {
    assert.throws(
      () =>
        planExpediaLinkMigration(docs, [
          {
            rank: 1,
            resortId: CRYSTAL_MI_RESORT_ID,
            resortName: "Crystal Mountain",
            affiliateLink: CRYSTAL_WA_LINK,
          },
        ]),
      /Michigan Crystal Mountain/
    );
    assert.throws(
      () =>
        planExpediaLinkMigration(docs, [
          {
            rank: 1,
            resortId: "66eb1b97cbd1c8aacee63a77",
            resortName: "Beaver Mountain",
            affiliateLink: CRYSTAL_WA_LINK,
          },
        ]),
      /Enumclaw/
    );
  });

  it("keeps an untouched resort's previous link on a small fixture", () => {
    const before = [
      {
        _id: { $oid: "doc-untouched" },
        resortId: { $oid: "resort-untouched" },
        links: ["https://expedia.com/affiliates/powalert/beavermountain"],
      },
      {
        _id: { $oid: "doc-target" },
        resortId: { $oid: "66eb1b97cbd1c8aacee63a72" },
        links: ["https://expedia.com/affiliates/powalert/parkcity"],
      },
    ];
    const result = planExpediaLinkMigration(before, [
      {
        rank: 1,
        resortId: "66eb1b97cbd1c8aacee63a72",
        resortName: "Park City Mountain Resort",
        affiliateLink: "https://expedia.com/affiliate/f43J4Un",
      },
    ]);
    const untouched = result.nextDocs.find((doc) => mongoId(doc.resortId) === "resort-untouched");
    assert.deepEqual(untouched.links, ["https://expedia.com/affiliates/powalert/beavermountain"]);
    assert.deepEqual(before[0].links, ["https://expedia.com/affiliates/powalert/beavermountain"]);
    assert.equal(result.summary.rowsChanged, 1);
    assert.equal(result.summary.rowsUnchanged, 1);
    assert.equal(result.summary.rowsRemoved, 0);
  });
});

describe("load script", () => {
  it("does not request affiliate URLs from the planner or the script", () => {
    for (const relativePath of [
      "utils/expediaAffiliateLinks.js",
      "scripts/loadExpediaCreatorLinks.js",
      "controllers/expediaLink.controller.js",
      "controllers/resort.controller.js",
    ]) {
      const source = readFileSync(join(root, relativePath), "utf8");
      assert.doesNotMatch(source, /\bfetch\s*\(/);
      assert.doesNotMatch(source, /\bhttps?\.(?:get|request)\s*\(/);
      assert.doesNotMatch(source, /\baxios\b/);
      assert.doesNotMatch(source, /\bnode-fetch\b/);
      assert.doesNotMatch(source, /\bcurl\b/);
    }
  });

  it("dry-run prints the planned diff and does not open a database", async () => {
    const result = await runScript([]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /mode: dry-run/);
    assert.match(result.stdout, /rows changed: 40/);
    assert.match(result.stdout, /rows removed: 6/);
    assert.match(result.stdout, /rows unchanged: 283/);
    assert.match(result.stdout, /rows inserted: 0/);
    assert.match(result.stdout, /Dry-run only\. No database write\./);
    assert.match(result.stdout, /michigan-still-on-shared-crystalmountain-slug/);
    assert.doesNotMatch(result.stdout, /Write finished/);
    assert.equal(result.stderr, "");
  });

  it("refuses --write when MONGODB_URI is unset", async () => {
    const result = await runScript(["--write"], { MONGODB_URI: "" });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /MONGODB_URI is not set/);
    assert.doesNotMatch(result.stdout, /Write finished/);
    assert.doesNotMatch(result.stdout, /Applying /);
  });
});
