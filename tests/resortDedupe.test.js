import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  applyOperationsLocal,
  buildDedupeOperations,
  catalogPlan,
  chooseDisplayName,
  classifyResorts,
  harvestHiddenResortIds,
  loadJoinedCatalog,
  keeperDrift,
  renderMergeListCsv,
  renderMergeListMarkdown,
  resolveResortId,
  resolveResortIdList,
  resortAliasMap,
} from "../utils/resortDedupe.js";
import { aliasResortPreference } from "../controllers/user.controller.js";
import { RESORT_PAIRS } from "./fixtures/clientResortPairs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEPT = "66eb1b97cbd1c8aacee63a84";
const DROPPED = "67b0fae68ff4e2851cea446a";

function resort(fields) {
  return {
    Ikon: false,
    Epic: false,
    Indy: false,
    "Mountain Collective": false,
    Image: "",
    Website: "",
    snowStick: "",
    City: "",
    ...fields,
  };
}

describe("harvest catalog scan", () => {
  const plan = catalogPlan();

  it("scans all 327 harvest resorts", () => {
    assert.equal(plan.resortCount, 327);
    assert.equal(loadJoinedCatalog().length, 327);
  });

  it("classifies 9 CERTAIN groups and 3 REVIEW groups", () => {
    assert.equal(plan.certain.length, 9);
    assert.equal(plan.review.length, 3);
    assert.equal(plan.certain.every((group) => group.applied), true);
    assert.equal(plan.review.every((group) => group.applied), false);
  });

  it("keeps same-name resorts in different states apart", () => {
    const catalog = loadJoinedCatalog();
    const crystals = catalog.filter((row) => row.resortName === "Crystal Mountain");
    assert.deepEqual(
      crystals.map((row) => row.State).sort(),
      ["Michigan", "Washington"]
    );
    const grouped = plan.groups.flatMap((group) => [
      group.kept.name,
      ...group.dropped.map((dropped) => dropped.name),
    ]);
    assert.equal(grouped.includes("Crystal Mountain"), false);
    assert.equal(grouped.includes("Magic Mountain"), false);
    assert.equal(grouped.includes("Magic Mountain Ski Area"), false);
  });

  it("keeps all nine Studio pairs and does not union Arapahoe's conflict", () => {
    const names = plan.certain.map((group) => group.kept.name).sort();
    assert.deepEqual(names, [
      "Arapahoe Basin",
      "Lost Trail Powder Mountain",
      "Mount Baker",
      "Mt. Rose Ski Tahoe",
      "Nordic Valley",
      "Red River Ski Area",
      "Sipapu Ski & Summer Resort",
      "Stevens Pass",
      "Whiteface Mountain",
    ]);
    const arapahoe = plan.certain.find((row) => row.kept.id === KEPT);
    assert.equal(arapahoe.dropped[0].id, DROPPED);
    assert.equal(arapahoe.displayName, "Arapahoe Basin");
    assert.equal(arapahoe.passConfirm, false);
    assert.equal(arapahoe.passStatus, "sourced");
    assert.equal(arapahoe.passes.Ikon, true);
    assert.equal(arapahoe.passes.Indy, false);
    assert.equal(arapahoe.passes["Mountain Collective"], false);
    assert.equal(arapahoe.passes.Epic, false);
    assert.match(arapahoe.reason, /ikonpass\.com\/en\/destinations\/arapahoe-basin/);
    assert.equal(arapahoe.reason.includes("CONFIRM with Colin"), false);
    assert.equal(arapahoe.kept.followers, null);

    const redRiver = plan.certain.find((row) => row.kept.name === "Red River Ski Area");
    const lostTrail = plan.certain.find((row) => row.kept.name === "Lost Trail Powder Mountain");
    const stevens = plan.certain.find((row) => row.kept.name === "Stevens Pass");
    assert.equal(redRiver.passConfirm, false);
    assert.equal(redRiver.passStatus, "indy-not-listed");
    assert.equal(redRiver.passes.Indy, false);
    assert.match(redRiver.reason, /indyskipass\.com\/our-resorts/);
    assert.match(redRiver.reason, /Indy false/);
    assert.match(redRiver.reason, /enchanted-forest-xc/);
    assert.equal(lostTrail.passConfirm, false);
    assert.equal(lostTrail.passStatus, "indy-confirmed");
    assert.equal(lostTrail.passes.Indy, true);
    assert.match(lostTrail.reason, /indyskipass\.com\/our-resorts\/lost-trail-powder-mountain/);
    assert.equal(stevens.passConfirm, false);
    assert.equal(stevens.passes.Epic, true);
  });

  it("writes Red River Indy false when the stored kept row is still true", () => {
    const keptId = "66eb1b97cbd1c8aacee63ab8";
    const droppedId = "67b0fae68ff4e2851cea44db";
    const kept = resort({
      _id: keptId,
      id: keptId,
      resortName: "Red River Ski Area",
      State: "New Mexico",
      City: "Red River",
      Website: "https://www.redriverskiarea.com/",
      Latitude: 36.7078,
      Longitude: -105.4052,
      Indy: true,
      Image: "photo",
    });
    const dropped = resort({
      _id: droppedId,
      id: droppedId,
      resortName: "Red River",
      State: "New Mexico",
      City: "Red River",
      Website: "https://www.redriverskiarea.com",
      Latitude: 36.7085,
      Longitude: -105.4061,
    });
    const group = classifyResorts([kept, dropped]);
    const built = buildDedupeOperations({ resorts: [kept, dropped] }, group);
    const after = applyOperationsLocal({ resorts: [kept, dropped] }, built.ops);
    assert.equal(after.resorts.find((row) => row.id === keptId).Indy, false);
  });

  it("uses the better-known display name for each CERTAIN group", () => {
    const byDropped = new Map(
      plan.certain.map((group) => [group.dropped[0].name, group.displayName])
    );
    assert.equal(byDropped.get("Arapahoe Basin Ski Area"), "Arapahoe Basin");
    assert.equal(byDropped.get("Stevens Pass Resort"), "Stevens Pass");
    assert.equal(byDropped.get("Nordic Valley Resort"), "Nordic Valley");
    assert.equal(byDropped.get("Whiteface Mountain Resort"), "Whiteface Mountain");
    assert.equal(byDropped.get("Mt. Baker"), "Mount Baker");
    assert.equal(byDropped.get("Mt. Rose - Ski Tahoe"), "Mt. Rose Ski Tahoe");
    assert.equal(byDropped.get("Lost Trail - Powder Mtn"), "Lost Trail Powder Mountain");
    assert.equal(byDropped.get("Red River"), "Red River Ski Area");
    assert.equal(byDropped.get("Sipapu Ski Resort"), "Sipapu Ski & Summer Resort");
  });

  it("does not auto-merge the review pairs", () => {
    const names = plan.review.map((group) =>
      [group.kept.name, ...group.dropped.map((dropped) => dropped.name)].sort()
    );
    assert.deepEqual(names, [
      ["Alpental", "The Summit at Snoqualmie"],
      ["Big Bear Mountain Resort", "Snow Summit"],
      ["Boston Mills", "Brandywine"],
    ]);
    assert.equal(plan.dropToKept.has("66eb1b97cbd1c8aacee63a94"), false);
  });

  it("hides dropped ids from harvest only when RESORT_DEDUPE_HIDE=true", () => {
    assert.equal(harvestHiddenResortIds({}).size, 0);
    assert.equal(harvestHiddenResortIds({ RESORT_DEDUPE_HIDE: "" }).size, 0);
    assert.equal(harvestHiddenResortIds({ RESORT_DEDUPE_HIDE: "false" }).size, 0);
    const hidden = harvestHiddenResortIds({ RESORT_DEDUPE_HIDE: "true" });
    assert.equal(hidden.size, 9);
    assert.equal(hidden.has(DROPPED), true);
    assert.equal(hidden.has(KEPT), false);
    assert.equal(hidden.has("66eb1b97cbd1c8aacee63a94"), false);
  });

  it("agrees with client RESORT_PAIRS and the zero-follower live keeper", () => {
    const aliases = resortAliasMap();
    const live = classifyResorts(loadJoinedCatalog(), {
      followersKnown: true,
      followers: new Map(),
    });
    assert.equal(RESORT_PAIRS.length, 9);
    assert.equal(aliases.size, 9);
    for (const pair of RESORT_PAIRS) {
      assert.equal(pair.also.length, 1);
      assert.equal(aliases.get(pair.also[0]), pair.keep);
      const committed = plan.certain.find((group) => group.kept.id === pair.keep);
      assert.ok(committed, pair.name);
      assert.deepEqual(
        committed.dropped.map((row) => row.id),
        pair.also
      );
      const members = new Set([pair.keep, ...pair.also]);
      const chosen = live.certain.find(
        (group) =>
          members.has(group.kept.id) &&
          group.dropped.every((row) => members.has(row.id)) &&
          members.size === group.dropped.length + 1
      );
      assert.equal(chosen.kept.id, pair.keep, pair.name);
    }
  });

  it("resolves a dropped follow on the create and get user shape", () => {
    const stored = aliasResortPreference({
      name: "Ada",
      resortPreference: { resorts: [DROPPED, KEPT, DROPPED], skiPass: { Ikon: true } },
    });
    assert.deepEqual(stored.resortPreference.resorts, [KEPT]);
    assert.equal(stored.resortPreference.skiPass.Ikon, true);
    assert.equal(stored.name, "Ada");
  });

  it("matches the committed merge list", () => {
    const markdown = readFileSync(join(root, "docs/resort-dedupe-merge-list.md"), "utf8");
    const csv = readFileSync(join(root, "docs/resort-dedupe-merge-list.csv"), "utf8");
    assert.equal(markdown, renderMergeListMarkdown(plan));
    assert.equal(csv, renderMergeListCsv(plan));
    assert.match(markdown, /CERTAIN groups: 9/);
    assert.match(markdown, /REVIEW groups: 3/);
    assert.match(csv, /unknown — prod dry-run required/);
  });
});

describe("keeper rule", () => {
  const older = resort({
    id: KEPT,
    resortName: "Arapahoe Basin",
    State: "Colorado",
    City: "Dillon",
    Website: "https://www.arapahoebasin.com/",
    Latitude: 39.6428,
    Longitude: -105.8717,
    Indy: true,
    "Mountain Collective": true,
    Image: "https://images.example/abasin.png",
    snowStick: "https://www.arapahoebasin.com/snow",
  });
  const newer = resort({
    id: DROPPED,
    resortName: "Arapahoe Basin Ski Area",
    State: "Colorado",
    City: "Dillon",
    Website: "https://arapahoebasin.com",
    Latitude: 39.6425,
    Longitude: -105.8719,
    Ikon: true,
    "Mountain Collective": true,
    snowStick: "https://arapahoebasin.com/snow",
  });

  it("keeps the richer older id when followers tie", () => {
    const plan = classifyResorts([older, newer], { followersKnown: true, followers: new Map() });
    assert.equal(plan.certain[0].kept.id, KEPT);
    assert.equal(plan.certain[0].displayName, "Arapahoe Basin");
  });

  it("keeps the id with more followers even when it is newer", () => {
    const plan = classifyResorts([older, newer], {
      followersKnown: true,
      followers: new Map([
        [KEPT, 1],
        [DROPPED, 4],
      ]),
    });
    assert.equal(plan.certain[0].kept.id, DROPPED);
    assert.equal(plan.certain[0].kept.followers, 4);
    assert.equal(plan.certain[0].displayName, "Arapahoe Basin");
  });

  it("keeps Red River Ski Area when the short name is only the town", () => {
    const name = chooseDisplayName([
      resort({ resortName: "Red River", City: "Red River", State: "New Mexico" }),
      resort({ resortName: "Red River Ski Area", City: "Red River", State: "New Mexico" }),
    ]);
    assert.equal(name, "Red River Ski Area");
  });

  it("does not pair Crystal Mountain across states", () => {
    const plan = classifyResorts([
      resort({
        id: "66eb1b97cbd1c8aacee63a9d",
        resortName: "Crystal Mountain",
        State: "Washington",
        City: "Enumclaw",
        Website: "https://www.crystalmountainresort.com/",
        Latitude: 46.93,
        Longitude: -121.47,
      }),
      resort({
        id: "66eb1b97cbd1c8aacee63ae1",
        resortName: "Crystal Mountain",
        State: "Michigan",
        City: "Thompsonville",
        Website: "https://www.crystalmountain.com/",
        Latitude: 44.52,
        Longitude: -85.99,
      }),
    ]);
    assert.equal(plan.groups.length, 0);
  });
});

describe("reference remap", () => {
  const older = resort({
    _id: KEPT,
    id: KEPT,
    resortName: "Arapahoe Basin",
    State: "Colorado",
    City: "Dillon",
    Website: "https://www.arapahoebasin.com/",
    Latitude: 39.6428,
    Longitude: -105.8717,
    Indy: true,
    "Mountain Collective": true,
    Image: "photo",
    snowStick: "stick",
  });
  const newer = resort({
    _id: DROPPED,
    id: DROPPED,
    resortName: "Arapahoe Basin Ski Area",
    State: "Colorado",
    City: "Dillon",
    Website: "https://arapahoebasin.com",
    Latitude: 39.6425,
    Longitude: -105.8719,
    Ikon: true,
    "Mountain Collective": true,
    snowStick: "stick",
  });
  const plan = classifyResorts([older, newer]);

  function dataset() {
    return {
      resorts: [older, newer],
      users: [
        {
          _id: "user-both",
          resortPreference: { resorts: [DROPPED, KEPT, DROPPED] },
          alertThreshold: { preferredResorts: 12, anyResort: 18 },
          message: `Powder alert for ${DROPPED}`,
        },
        {
          _id: "user-other",
          resortPreference: { resorts: ["66eb1b97cbd1c8aacee63a77"] },
          alertThreshold: { preferredResorts: 12 },
        },
        {
          _id: "user-map",
          resortPreference: { resorts: [DROPPED] },
          alertThreshold: { byResort: { [DROPPED]: 8, [KEPT]: 4 } },
        },
      ],
      forecastSnapshots: [
        {
          _id: "snap-collision",
          resortId: DROPPED,
          source: "visualCrossing",
          issuedAt: "2026-01-01T00:00:00.000Z",
          runDateMT: "2026-01-01",
          targetDate: "2026-01-02",
        },
        {
          _id: "snap-kept",
          resortId: KEPT,
          source: "visualCrossing",
          issuedAt: "2026-01-01T00:00:00.000Z",
          runDateMT: "2026-01-01",
          targetDate: "2026-01-02",
        },
        {
          _id: "snap-move",
          resortId: DROPPED,
          source: "visualCrossing",
          issuedAt: "2026-01-02T00:00:00.000Z",
          runDateMT: "2026-01-02",
          targetDate: "2026-01-03",
        },
      ],
      resortWeatherData: [
        { _id: "wx-old", resortId: KEPT, lastChecked: "2026-01-01T00:00:00.000Z" },
        { _id: "wx-new", resortId: DROPPED, lastChecked: "2026-02-01T00:00:00.000Z" },
      ],
      expediaLinks: [
        { _id: "ex-kept", resortId: KEPT, links: ["https://expedia.com/affiliates/powalert/arapahoebasin"] },
        { _id: "ex-drop", resortId: DROPPED, links: ["https://expedia.com/affiliates/powalert/arapahoebasinskiarea"] },
      ],
      notifications: [
        { _id: "note-1", resortId: DROPPED, message: "Heavy snow at Arapahoe Basin Ski Area" },
      ],
      stormAlertStates: [
        { _id: "storm-kept", userId: "user-both", resortId: KEPT, stormStart: "2026-01-01T00:00:00.000Z" },
        { _id: "storm-drop", userId: "user-both", resortId: DROPPED, stormStart: "2026-01-01T00:00:00.000Z" },
        { _id: "storm-move", userId: "user-both", resortId: DROPPED, stormStart: "2026-02-01T00:00:00.000Z" },
      ],
      obsDaily: [
        { _id: "obs-kept", resortId: KEPT, source: "snotel", date: "2026-01-01" },
        { _id: "obs-drop", resortId: DROPPED, source: "snotel", date: "2026-01-01" },
        { _id: "obs-move", resortId: DROPPED, source: "snotel", date: "2026-01-02" },
      ],
      forecastIngestRuns: [
        { _id: "run-1", failedIds: [DROPPED, "ingest-job", DROPPED] },
      ],
      admin_audit: [
        { _id: "audit-1", filters: { followsResort: DROPPED }, action: "list" },
      ],
      extraByResortId: {
        contestPicks: [{ _id: "pick-1", resortId: DROPPED }],
      },
    };
  }

  it("remaps every resort id reference once and is idempotent", () => {
    const before = dataset();
    const first = buildDedupeOperations(before, plan);
    assert.equal(first.errors.length, 0);
    assert.equal(first.followersRemapped, 3);
    const after = applyOperationsLocal(before, first.ops);

    assert.deepEqual(after.users[0].resortPreference.resorts, [KEPT]);
    assert.equal(after.users[0].message, `Powder alert for ${DROPPED}`);
    assert.equal(after.users[0].alertThreshold.preferredResorts, 12);
    assert.deepEqual(after.users[1].resortPreference.resorts, ["66eb1b97cbd1c8aacee63a77"]);
    assert.deepEqual(after.users[2].resortPreference.resorts, [KEPT]);
    assert.deepEqual(after.users[2].alertThreshold.byResort, { [KEPT]: 4 });

    assert.equal(after.resorts.find((row) => row.id === KEPT).Ikon, true);
    assert.equal(after.resorts.find((row) => row.id === KEPT).Epic, false);
    assert.equal(after.resorts.find((row) => row.id === KEPT).Indy, false);
    assert.equal(after.resorts.find((row) => row.id === KEPT)["Mountain Collective"], false);
    assert.equal(after.resorts.some((row) => row.id === DROPPED), false);

    assert.equal(after.forecastSnapshots.some((row) => row._id === "snap-collision"), false);
    assert.equal(after.forecastSnapshots.find((row) => row._id === "snap-move").resortId, KEPT);
    assert.equal(after.forecastSnapshots.find((row) => row._id === "snap-kept").resortId, KEPT);

    assert.equal(after.resortWeatherData.length, 1);
    assert.equal(after.resortWeatherData[0]._id, "wx-new");
    assert.equal(after.resortWeatherData[0].resortId, KEPT);

    assert.equal(after.expediaLinks.length, 1);
    assert.equal(after.expediaLinks[0].resortId, KEPT);
    assert.deepEqual(after.expediaLinks[0].links, [
      "https://expedia.com/affiliates/powalert/arapahoebasin",
      "https://expedia.com/affiliates/powalert/arapahoebasinskiarea",
    ]);

    assert.equal(after.notifications[0].resortId, KEPT);
    assert.equal(after.notifications[0].message, "Heavy snow at Arapahoe Basin Ski Area");

    assert.equal(after.stormAlertStates.some((row) => row._id === "storm-drop"), false);
    assert.equal(after.stormAlertStates.find((row) => row._id === "storm-move").resortId, KEPT);

    assert.equal(after.obsDaily.some((row) => row._id === "obs-drop"), false);
    assert.equal(after.obsDaily.find((row) => row._id === "obs-move").resortId, KEPT);

    assert.deepEqual(after.forecastIngestRuns[0].failedIds, [KEPT, "ingest-job"]);
    assert.equal(after.admin_audit[0].filters.followsResort, KEPT);
    assert.equal(after.extraByResortId.contestPicks[0].resortId, KEPT);

    const second = buildDedupeOperations(after, plan);
    assert.equal(second.ops.length, 0);
    assert.equal(second.followersRemapped, 0);
  });

  it("still remaps lingering references after the dropped resort document is gone", () => {
    const partial = dataset();
    partial.resorts = partial.resorts.filter((row) => row.id !== DROPPED);
    const built = buildDedupeOperations(partial, {
      certain: plan.certain,
      dropToKept: plan.dropToKept,
    });
    const after = applyOperationsLocal(partial, built.ops);
    assert.deepEqual(after.users[2].resortPreference.resorts, [KEPT]);
    assert.equal(after.notifications[0].resortId, KEPT);
    assert.equal(built.errors.length, 0);
  });
});

describe("resort id aliases", () => {
  it("resolves a dropped id to the kept id and leaves other ids alone", () => {
    assert.equal(resolveResortId(DROPPED), KEPT);
    assert.equal(resolveResortId(KEPT), KEPT);
    assert.equal(resolveResortId("66eb1b97cbd1c8aacee63a9d"), "66eb1b97cbd1c8aacee63a9d");
    assert.deepEqual(resolveResortIdList([DROPPED, KEPT, DROPPED]), [KEPT]);
  });
});

describe("committed list guard", () => {
  it("flags a live keeper that disagrees with the committed list", () => {
    const committed = {
      certain: [
        {
          kept: { id: KEPT, name: "Arapahoe Basin" },
          dropped: [{ id: DROPPED, name: "Arapahoe Basin Ski Area" }],
        },
      ],
    };
    const live = {
      certain: [
        {
          kept: { id: DROPPED, name: "Arapahoe Basin Ski Area", followers: 9 },
          dropped: [{ id: KEPT, name: "Arapahoe Basin" }],
        },
      ],
    };
    const drift = keeperDrift(committed, live);
    assert.equal(drift.length, 1);
    assert.match(drift[0], /list keeps 66eb1b97cbd1c8aacee63a84/);
  });
});
