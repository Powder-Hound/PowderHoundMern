import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { StickerRequest } from "../models/stickerRequest.model.js";
import { User } from "../models/users.model.js";
import { applySignupAttribution } from "../utils/kitProfile.js";
import { parseStickerRequestBody } from "../utils/stickerRequest.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const USER_ID = "64b000000000000000000099";

function sampleBody(overrides = {}) {
  return {
    fullName: "Ada West",
    streetAddress: "12 Snowbird Center",
    aptUnit: "4",
    city: "Snowbird",
    state: "UT",
    postalCode: "84092",
    country: "US",
    homeResort: "Snowbird",
    socialHandle: "adaski",
    utm_source: "pole_sticker",
    utm_medium: "qr",
    utm_campaign: "pole_depth_sticker",
    source: "pole_sticker",
    ...overrides,
  };
}

describe("StickerRequest model", () => {
  it("stores shipping, attribution, status, and timestamps", () => {
    const request = new StickerRequest({
      userId: USER_ID,
      ...sampleBody(),
    });
    assert.equal(request.validateSync(), undefined);
    assert.equal(request.status, "received");
    assert.equal(request.source, "pole_sticker");
    assert.equal(String(request.userId), USER_ID);
    assert.equal(StickerRequest.collection.collectionName, "stickerRequests");
    assert.equal(StickerRequest.schema.path("userId").options.ref, "User");
    assert.deepEqual(StickerRequest.schema.path("status").enumValues, [
      "received",
      "shipped",
      "canceled",
    ]);
    assert.equal(StickerRequest.schema.options.timestamps, true);
  });

  it("rejects an unknown status", () => {
    const request = new StickerRequest({
      userId: USER_ID,
      ...sampleBody(),
      status: "lost",
    });
    const err = request.validateSync();
    assert.ok(err);
    assert.equal(err.errors.status.name, "ValidatorError");
  });
});

describe("sticker request body parsing", () => {
  it("trims required fields and defaults source", () => {
    const parsed = parseStickerRequestBody(
      sampleBody({
        fullName: "  Ada West  ",
        source: "  ",
        aptUnit: "  4 ",
      })
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.fields.fullName, "Ada West");
    assert.equal(parsed.fields.aptUnit, "4");
    assert.equal(parsed.fields.source, "pole_sticker");
  });

  it("rejects a missing required field", () => {
    const parsed = parseStickerRequestBody(sampleBody({ city: "   " }));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.message, "city is required");
  });
});

describe("pole signup attribution", () => {
  it("stores utm_source and from from /pole without blocking signup", () => {
    const attributed = applySignupAttribution({
      utm_source: "pole_sticker",
      from: "pole",
    });
    assert.equal(attributed.utm_source, "pole_sticker");
    assert.equal(attributed.from, "pole");
    assert.equal(attributed.signupSource, "go");

    const user = new User({
      phoneNumber: "17205550199",
      phoneVerifySID: "VE_TEST_SID",
      ...attributed,
    });
    assert.equal(user.validateSync(), undefined);
    assert.equal(user.utm_source, "pole_sticker");
    assert.equal(user.from, "pole");
  });
});

describe("sticker request route mount", () => {
  it("mounts POST /api/sticker-requests behind verifyToken", () => {
    const index = readFileSync(join(root, "index.js"), "utf8");
    const routes = readFileSync(join(root, "api/stickerRequest.routes.js"), "utf8");
    assert.match(index, /app\.use\("\/api\/sticker-requests", stickerRequestRouter\)/);
    assert.match(routes, /stickerRequestRouter\.post\("\/", verifyToken, createStickerRequest\)/);
  });
});
