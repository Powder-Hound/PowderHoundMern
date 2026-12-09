import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import { createKitClient } from "../services/kitClient.js";
import {
  scheduleKitSync,
  syncUserToKit,
  welcomeSequenceEnabled,
} from "../services/kitSync.js";
import { runKitBackfill } from "../scripts/kitBackfill.js";
import {
  KIT_CUSTOM_FIELD_IDS,
  KIT_TAG_IDS,
  MANAGED_REMOVABLE_TAGS,
  applySignupAttribution,
  collectProfileFields,
  formatBackfillReport,
  mapUserToKit,
  maskEmail,
  normalizeHomeAirport,
  planKitAction,
  resolveDealsOptIn,
  summarizeKitBackfill,
} from "../utils/kitProfile.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "kit-test-key-should-not-leak";

const savedEnv = {
  KIT_API_KEY: process.env.KIT_API_KEY,
  KIT_WELCOME_SEQUENCE_ENABLED: process.env.KIT_WELCOME_SEQUENCE_ENABLED,
  KIT_WELCOME_SEQUENCE_ID: process.env.KIT_WELCOME_SEQUENCE_ID,
};

afterEach(() => {
  restoreEnv();
  globalThis.fetch = originalFetch;
});

const originalFetch = globalThis.fetch;

function restoreEnv() {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function capture(method) {
  const lines = [];
  const original = console[method];
  console[method] = (...args) => {
    lines.push(args.map((part) => String(part)).join(" "));
  };
  return {
    lines,
    restore() {
      console[method] = original;
    },
  };
}

function installFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const call = {
      method: init.method || "GET",
      pathname: parsed.pathname,
      search: parsed.search,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    return handler(call, init);
  };
  return calls;
}

function jsonResponse(status, body) {
  return new Response(body == null ? "" : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function subscriber(id, email, extra = {}) {
  return {
    id,
    email_address: email,
    first_name: extra.first_name ?? "Pat",
    state: "active",
    fields: extra.fields || {},
  };
}

/**
 * Happy-path Kit. Tag list includes a runtime src-linkedin id that is not hardcoded.
 */
function installHappyKit({
  putStatus = 200,
  existing = null,
  createdId = 10,
  linkedinId = 424242,
  existingTagIds = [],
} = {}) {
  return installFetch(async (call, init) => {
    const { method, pathname, search } = call;
    if (method === "GET" && pathname === "/v4/tags") {
      return jsonResponse(200, {
        tags: [
          { id: linkedinId, name: "src-linkedin" },
          { id: 424243, name: "src-tiktok" },
          { id: 424244, name: "src-instagram" },
          { id: 424245, name: "src-x" },
          { id: 424246, name: "src-facebook" },
          { id: 424247, name: "src-calendar" },
          { id: 424248, name: "src-optimizer" },
          { id: 424249, name: "src-forecast-page" },
        ],
        pagination: {
          has_previous_page: false,
          has_next_page: false,
          start_cursor: "a",
          end_cursor: "b",
          per_page: 500,
        },
      });
    }
    if (method === "GET" && pathname === "/v4/subscribers") {
      const email = new URLSearchParams(search).get("email_address");
      const rows =
        existing && existing.email_address === email ? [existing] : [];
      return jsonResponse(200, { subscribers: rows });
    }
    if (method === "GET" && /\/v4\/subscribers\/\d+\/tags$/.test(pathname)) {
      return jsonResponse(200, {
        tags: existingTagIds.map((id) => ({ id, name: `tag-${id}` })),
      });
    }
    if (method === "POST" && pathname === "/v4/subscribers") {
      return jsonResponse(201, {
        subscriber: subscriber(createdId, call.body.email_address, {
          first_name: call.body.first_name,
          fields: call.body.fields,
        }),
      });
    }
    if (method === "PUT" && /^\/v4\/subscribers\/\d+$/.test(pathname)) {
      if (putStatus === 422) {
        return jsonResponse(422, { errors: ["Email address has already been taken"] });
      }
      const id = Number(pathname.split("/").pop());
      return jsonResponse(200, {
        subscriber: subscriber(id, call.body.email_address, {
          first_name: call.body.first_name,
          fields: call.body.fields,
        }),
      });
    }
    if (method === "POST" && /\/unsubscribe$/.test(pathname)) {
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && pathname.startsWith("/v4/tags/")) {
      return jsonResponse(200, { subscriber: subscriber(createdId, "tagged@powalert.com") });
    }
    if (method === "DELETE" && pathname.startsWith("/v4/tags/")) {
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && pathname.startsWith("/v4/sequences/")) {
      return jsonResponse(201, { subscriber: subscriber(createdId, "seq@powalert.com") });
    }
    if (init.signal?.aborted) {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    }
    return jsonResponse(500, { errors: [`unmocked ${method} ${pathname}`] });
  });
}

function syncOptions(extra = {}) {
  return {
    fetchImpl: globalThis.fetch,
    sleep: async () => {},
    backoffMs: [0, 0, 0],
    maxAttempts: 3,
    timeoutMs: 8000,
    loadResortNames: async (ids) => {
      const map = new Map();
      for (const id of ids) {
        if (id === "64b0000000000000000000aa") map.set(id, "Alta");
        if (id === "64b0000000000000000000bb") map.set(id, "Snowbird");
      }
      return map;
    },
    ...extra,
  };
}

const baseUser = {
  _id: "64b000000000000000000001",
  name: "Pat",
  email: "pat@powalert.com",
  zipCode: "80202",
  emailSource: "go",
  emailMarketingConsent: false,
  resortPreference: {
    skiPass: { Ikon: true, Epic: true, Indy: false, MountainCollective: false },
    resorts: [
      { _id: "64b0000000000000000000aa", resortName: "Alta" },
      "64b0000000000000000000bb",
    ],
  },
};

describe("kit profile mapping", () => {
  it("maps zip, passes, followed resorts, and emailSource", () => {
    const profile = mapUserToKit(baseUser, new Map([["64b0000000000000000000bb", "Snowbird"]]));
    assert.equal(profile.fields.zip, "80202");
    assert.equal(profile.fields.pass, "Ikon, Epic");
    assert.equal(profile.fields.home_mountain, "Alta, Snowbird");
    assert.equal(profile.fields.source, "go");
    assert.equal(profile.fields.home_airport, "");
    assert.equal(profile.fields.japan_interest, "");
    assert.equal(profile.fields.ref, undefined);
    assert.equal(profile.firstName, "Pat");
    assert.deepEqual(profile.tagNames, [
      "pass-ikon",
      "pass-epic",
      "src-go",
      "want-powder-brief",
    ]);
    assert.equal(profile.wantDeals, false);
  });

  it("uses pass-none only when the user holds no pass", () => {
    const profile = mapUserToKit({
      email: "pat@powalert.com",
      resortPreference: { skiPass: {}, resorts: [] },
    });
    assert.equal(profile.fields.pass, "none");
    assert.ok(profile.tagNames.includes("pass-none"));
    assert.equal(profile.tagNames.filter((tag) => tag.startsWith("pass-")).length, 1);
  });

  it("treats legacy MC and IndyPass keys as those passes", () => {
    const profile = mapUserToKit({
      resortPreference: {
        skiPass: { MC: true, IndyPass: true, MountainCollective: false, Indy: false },
      },
    });
    assert.equal(profile.fields.pass, "Indy, Mountain Collective");
    assert.ok(profile.tagNames.includes("pass-indy"));
    assert.ok(profile.tagNames.includes("pass-mountain-collective"));
    assert.equal(profile.tagNames.includes("pass-none"), false);
  });

  it("falls back to legacy travelInformation.zipCode and leaves airport unset", () => {
    const profile = mapUserToKit({
      travelInformation: { zipCode: "80301" },
      resortPreference: { skiPass: { Epic: true } },
    });
    assert.equal(profile.fields.zip, "80301");
    assert.equal(profile.fields.home_airport, "");
    assert.equal(profile.fields.japan_interest, "");
  });

  it("maps utm_source onto the src tag and ref onto the ref field, and ignores contest refCode", () => {
    const profile = mapUserToKit({
      emailSource: "preferences",
      utm_source: "linkedin",
      ref: "summer",
      refCode: "Ab3Cd4Ef",
    });
    assert.equal(profile.fields.source, "linkedin");
    assert.equal(profile.fields.ref, "summer");
    assert.equal(profile.fields.ref.includes("Ab3Cd4Ef"), false);
    assert.ok(profile.tagNames.includes("src-linkedin"));
    assert.equal(profile.tagNames.includes("src-go"), false);
  });

  it("stores go on create when no source was sent, without writing emailSource", () => {
    const blank = applySignupAttribution({});
    assert.equal(blank.signupSource, "go");
    assert.equal(blank.ref, "");
    assert.equal(blank.utm_source, "");
    assert.equal(blank.from, "");
    assert.equal(Object.hasOwn(blank, "emailSource"), false);

    const linked = applySignupAttribution({
      utm_source: "LinkedIn",
      ref: "summer",
      from: "optimizer",
      emailSource: "preferences",
    });
    assert.equal(linked.signupSource, "linkedin");
    assert.equal(linked.utm_source, "LinkedIn");
    assert.equal(linked.ref, "summer");
    assert.equal(linked.from, "optimizer");
    assert.equal(Object.hasOwn(linked, "emailSource"), false);

    const junk = applySignupAttribution({
      ref: { campaign: "nope" },
      from: `share-${"x".repeat(200)}`,
      utm_source: ["tiktok"],
    });
    assert.equal(junk.ref, "");
    assert.equal(junk.utm_source, "");
    assert.equal(junk.from.length, 64);
    assert.equal(junk.signupSource, "go");
  });

  it("tags src-go for a recorded signup and leaves historical rows untagged", () => {
    const created = mapUserToKit({
      signupSource: "go",
      emailSource: "preferences",
    });
    assert.equal(created.fields.source, "go");
    assert.ok(created.tagNames.includes("src-go"));

    const historical = mapUserToKit({
      emailSource: "preferences",
      dealsInterest: true,
    });
    assert.equal(historical.fields.source, "preferences");
    assert.equal(historical.tagNames.some((tag) => tag.startsWith("src-")), false);
    assert.equal(historical.tagNames.includes("want-deals"), false);
    assert.equal(historical.wantDeals, false);
  });

  it("sets unknown sources on the field and applies no src tag", () => {
    const profile = mapUserToKit({ emailSource: "newsletter" });
    assert.equal(profile.fields.source, "newsletter");
    assert.equal(profile.tagNames.some((tag) => tag.startsWith("src-")), false);
  });

  it("does not treat emailMarketingConsent as deals interest", () => {
    const profile = mapUserToKit({
      emailMarketingConsent: true,
      notificationsActive: { email: true },
    });
    assert.equal(profile.wantDeals, false);
    assert.equal(profile.tagNames.includes("want-deals"), false);
  });

  it("applies want-deals only from dealsOptIn", () => {
    const legacy = mapUserToKit({
      dealsInterest: true,
      wantDeals: true,
      emailMarketingConsent: true,
      emailSource: "go",
      notificationsActive: { deals: true },
    });
    assert.equal(legacy.wantDeals, false);
    assert.equal(legacy.tagNames.includes("want-deals"), false);

    const optedIn = mapUserToKit({
      email: "pat@powalert.com",
      dealsOptIn: true,
      emailMarketingConsent: false,
    });
    assert.equal(optedIn.wantDeals, true);
    assert.ok(optedIn.tagNames.includes("want-deals"));

    const noEmail = mapUserToKit({ dealsOptIn: true, emailMarketingConsent: true });
    assert.equal(noEmail.wantDeals, false);
    assert.equal(noEmail.tagNames.includes("want-deals"), false);

    const badEmail = mapUserToKit({ email: "not-an-email", dealsOptIn: true });
    assert.equal(badEmail.wantDeals, false);
    assert.equal(badEmail.tagNames.includes("want-deals"), false);

    const optedOut = mapUserToKit({
      email: "pat@powalert.com",
      dealsOptIn: false,
    });
    assert.equal(optedOut.wantDeals, false);
    assert.equal(optedOut.tagNames.includes("want-deals"), false);

    assert.deepEqual(resolveDealsOptIn({ requested: true, email: "" }), {
      write: true,
      value: false,
    });
    assert.deepEqual(resolveDealsOptIn({ requested: true, email: "not-an-email" }), {
      write: true,
      value: false,
    });
    assert.deepEqual(
      resolveDealsOptIn({ requested: true, email: "pat@powalert.com" }),
      { write: true, value: true }
    );
    assert.deepEqual(
      resolveDealsOptIn({ requested: true, email: "pat@powalert.com", emailCleared: true }),
      { write: true, value: false }
    );
    assert.deepEqual(resolveDealsOptIn({ email: "pat@powalert.com", emailCleared: true }), {
      write: true,
      value: false,
    });
    assert.deepEqual(resolveDealsOptIn({ requested: false, email: "pat@powalert.com" }), {
      write: true,
      value: false,
    });

    const unset = mapUserToKit({});
    assert.equal(unset.wantDeals, false);
    assert.equal(unset.tagNames.includes("want-deals"), false);
  });

  it("maps homeAirport and japanInterest onto Kit fields", () => {
    const set = mapUserToKit({
      homeAirport: " nrt ",
      japanInterest: true,
      dealsOptIn: true,
    });
    assert.equal(set.fields.home_airport, "NRT");
    assert.equal(set.fields.japan_interest, "yes");
    assert.equal(KIT_CUSTOM_FIELD_IDS.home_airport, 1459874);
    assert.equal(KIT_CUSTOM_FIELD_IDS.japan_interest, 1459877);
    assert.equal(KIT_TAG_IDS["want-deals"], 26974811);
    assert.ok(MANAGED_REMOVABLE_TAGS.includes("want-deals"));

    const no = mapUserToKit({ japanInterest: false, homeAirport: "" });
    assert.equal(no.fields.home_airport, "");
    assert.equal(no.fields.japan_interest, "no");

    const unset = mapUserToKit({});
    assert.equal(unset.fields.home_airport, "");
    assert.equal(unset.fields.japan_interest, "");

    const junk = mapUserToKit({ homeAirport: "denver" });
    assert.equal(junk.fields.home_airport, "");
  });

  it("normalizes an IATA code and rejects everything else", () => {
    assert.deepEqual(normalizeHomeAirport(" den "), { ok: true, value: "DEN" });
    assert.deepEqual(normalizeHomeAirport("sfo"), { ok: true, value: "SFO" });
    assert.deepEqual(normalizeHomeAirport("   "), { ok: true, value: "" });
    assert.deepEqual(normalizeHomeAirport(null), { ok: true, value: "" });
    assert.deepEqual(normalizeHomeAirport(undefined), { ok: true, value: "" });
    assert.equal(normalizeHomeAirport("DENVER").ok, false);
    assert.equal(normalizeHomeAirport("AB").ok, false);
    assert.equal(normalizeHomeAirport("A1B").ok, false);
    assert.equal(normalizeHomeAirport(123).ok, false);

    const strict = collectProfileFields({
      homeAirport: "nope",
      japanInterest: "yes",
      dealsOptIn: 1,
    });
    assert.equal(strict.ok, false);
    assert.equal(strict.status, 400);
    assert.match(strict.message, /homeAirport/);

    const badJapan = collectProfileFields({ japanInterest: "yes" });
    assert.equal(badJapan.ok, false);
    assert.equal(badJapan.status, 400);
    assert.match(badJapan.message, /japanInterest/);

    const badDeals = collectProfileFields({ dealsOptIn: "true" });
    assert.equal(badDeals.ok, false);
    assert.equal(badDeals.status, 400);
    assert.match(badDeals.message, /dealsOptIn/);

    const dropped = collectProfileFields(
      { homeAirport: "DENVER", japanInterest: "yes", dealsOptIn: "true" },
      { dropInvalid: true }
    );
    assert.equal(dropped.ok, true);
    assert.equal(dropped.fields.homeAirport, "");
    assert.equal(Object.hasOwn(dropped.fields, "japanInterest"), false);
    assert.equal(Object.hasOwn(dropped.fields, "dealsOptIn"), false);

    const kept = collectProfileFields({
      homeAirport: " lax ",
      japanInterest: false,
      dealsOptIn: true,
    });
    assert.deepEqual(kept.fields, {
      homeAirport: "LAX",
      japanInterest: false,
      dealsOptIn: true,
    });
  });

  it("does not hardcode runtime src tag ids", () => {
    assert.equal(KIT_TAG_IDS["src-linkedin"], undefined);
    assert.equal(KIT_TAG_IDS["src-forecast-page"], undefined);
    assert.equal(KIT_TAG_IDS["src-go"], 26974800);
    const source = readFileSync(join(root, "utils/kitProfile.js"), "utf8");
    assert.doesNotMatch(source, /src-linkedin"\s*:\s*\d+/);
  });
});

describe("kit action plan", () => {
  it("plans create, change, and clear", () => {
    assert.equal(
      planKitAction({ previousEmail: "", user: { email: "pat@powalert.com" } }).type,
      "upsert"
    );
    assert.deepEqual(
      planKitAction({
        previousEmail: "old@powalert.com",
        user: { email: "new@powalert.com" },
      }),
      { type: "change", from: "old@powalert.com", to: "new@powalert.com" }
    );
    assert.deepEqual(
      planKitAction({
        previousEmail: "old@powalert.com",
        user: { email: "" },
      }),
      { type: "unsubscribe", email: "old@powalert.com" }
    );
  });

  it("keeps a subscriber when consent flips and the email stays", () => {
    const plan = planKitAction({
      previousEmail: "pat@powalert.com",
      user: { email: "pat@powalert.com", emailMarketingConsent: false },
    });
    assert.equal(plan.type, "upsert");
  });
});

describe("kit sync http", () => {
  it("upserts on create with first name, mapped fields, and tags", async () => {
    process.env.KIT_API_KEY = KEY;
    delete process.env.KIT_WELCOME_SEQUENCE_ENABLED;
    process.env.KIT_WELCOME_SEQUENCE_ID = "3002500";
    const calls = installHappyKit();
    const result = await syncUserToKit(
      { user: baseUser, previousEmail: "", userId: baseUser._id },
      syncOptions()
    );
    assert.equal(result.ok, true);
    assert.equal(result.subscriberId, 10);
    const create = calls.find(
      (call) => call.method === "POST" && call.pathname === "/v4/subscribers"
    );
    assert.equal(create.body.first_name, "Pat");
    assert.equal(create.body.email_address, "pat@powalert.com");
    assert.equal(create.body.fields.zip, "80202");
    assert.equal(create.body.fields.home_mountain, "Alta, Snowbird");
    assert.equal(create.body.fields.source, "go");
    assert.equal(create.body.fields.home_airport, "");
    assert.equal(create.body.fields.japan_interest, "");
    assert.equal(create.headers["X-Kit-Api-Key"], KEY);
    const tagged = calls
      .filter((call) => call.method === "POST" && call.pathname.startsWith("/v4/tags/"))
      .map((call) => call.pathname);
    assert.ok(tagged.includes("/v4/tags/26974793/subscribers/10"));
    assert.ok(tagged.includes("/v4/tags/26974794/subscribers/10"));
    assert.ok(tagged.includes("/v4/tags/26974800/subscribers/10"));
    assert.ok(tagged.includes("/v4/tags/26974810/subscribers/10"));
    assert.equal(tagged.some((path) => path.includes("/26974799/")), false);
    assert.equal(tagged.some((path) => path.includes("/26974811/")), false);
    assert.equal(calls.some((call) => call.pathname.includes("/sequences")), false);
    assert.equal(calls.some((call) => call.pathname.includes("/forms")), false);
    assert.equal(welcomeSequenceEnabled(), false);
  });

  it("adds want-deals and removes it with the v4 delete when dealsOptIn flips", async () => {
    process.env.KIT_API_KEY = KEY;
    delete process.env.KIT_WELCOME_SEQUENCE_ENABLED;
    const addCalls = installHappyKit();
    await syncUserToKit(
      {
        user: {
          ...baseUser,
          homeAirport: "den",
          japanInterest: true,
          dealsOptIn: true,
          emailMarketingConsent: false,
        },
        previousEmail: "",
        userId: baseUser._id,
      },
      syncOptions()
    );
    const create = addCalls.find(
      (call) => call.method === "POST" && call.pathname === "/v4/subscribers"
    );
    assert.equal(create.body.fields.home_airport, "DEN");
    assert.equal(create.body.fields.japan_interest, "yes");
    assert.ok(
      addCalls.some(
        (call) =>
          call.method === "POST" &&
          call.pathname === "/v4/tags/26974811/subscribers/10"
      )
    );
    assert.equal(
      addCalls.some((call) => call.method === "DELETE"),
      false
    );
    assert.equal(addCalls.some((call) => call.pathname.includes("/sequences")), false);
    assert.equal(addCalls.some((call) => call.pathname.includes("/broadcasts")), false);

    const removeCalls = installHappyKit({
      existingTagIds: [KIT_TAG_IDS["want-deals"], KIT_TAG_IDS["pass-ikon"]],
    });
    await syncUserToKit(
      {
        user: {
          ...baseUser,
          homeAirport: "",
          japanInterest: false,
          dealsOptIn: false,
        },
        previousEmail: "",
        userId: baseUser._id,
      },
      syncOptions()
    );
    assert.ok(
      removeCalls.some(
        (call) =>
          call.method === "DELETE" &&
          call.pathname === "/v4/tags/26974811/subscribers/10"
      )
    );
    assert.equal(
      removeCalls.some(
        (call) => call.method === "POST" && call.pathname.includes("/26974811/")
      ),
      false
    );
    assert.equal(
      removeCalls.some(
        (call) =>
          call.method === "DELETE" && call.pathname.includes("/26974793/")
      ),
      false
    );
    const cleared = removeCalls.find(
      (call) => call.method === "POST" && call.pathname === "/v4/subscribers"
    );
    assert.equal(cleared.body.fields.home_airport, "");
    assert.equal(cleared.body.fields.japan_interest, "no");
    assert.equal(removeCalls.some((call) => call.pathname.includes("/sequences")), false);
  });

  it("makes no sequence call when the welcome flag is off", async () => {
    process.env.KIT_API_KEY = KEY;
    process.env.KIT_WELCOME_SEQUENCE_ENABLED = "false";
    process.env.KIT_WELCOME_SEQUENCE_ID = "3002500";
    const calls = installHappyKit();
    await syncUserToKit(
      { user: baseUser, previousEmail: "", userId: baseUser._id },
      syncOptions()
    );
    assert.equal(
      calls.some((call) => call.pathname.includes("/sequences")),
      false
    );
    assert.equal(
      calls.some((call) => String(call.pathname).includes("3002500")),
      false
    );
  });

  it("enrolls the welcome sequence only when the flag is true", async () => {
    process.env.KIT_API_KEY = KEY;
    process.env.KIT_WELCOME_SEQUENCE_ENABLED = "true";
    process.env.KIT_WELCOME_SEQUENCE_ID = "3002500";
    const calls = installHappyKit();
    await syncUserToKit(
      { user: baseUser, previousEmail: "", userId: baseUser._id },
      syncOptions()
    );
    const sequences = calls.filter((call) => call.pathname.includes("/sequences"));
    assert.deepEqual(
      sequences.map((call) => `${call.method} ${call.pathname}`),
      ["POST /v4/sequences/3002500/subscribers/10"]
    );
  });

  it("updates the existing subscriber when the email changes", async () => {
    process.env.KIT_API_KEY = KEY;
    delete process.env.KIT_WELCOME_SEQUENCE_ENABLED;
    const calls = installHappyKit({
      existing: subscriber(7, "old@powalert.com"),
    });
    const result = await syncUserToKit(
      {
        user: { ...baseUser, email: "new@powalert.com" },
        previousEmail: "old@powalert.com",
        userId: baseUser._id,
      },
      syncOptions()
    );
    assert.equal(result.subscriberId, 7);
    const put = calls.find((call) => call.method === "PUT");
    assert.equal(put.pathname, "/v4/subscribers/7");
    assert.equal(put.body.email_address, "new@powalert.com");
    assert.equal(
      calls.some((call) => call.method === "POST" && call.pathname === "/v4/subscribers"),
      false
    );
    assert.equal(calls.some((call) => call.pathname.endsWith("/unsubscribe")), false);
  });

  it("unsubscribes the old subscriber and upserts when v4 rejects the email change", async () => {
    process.env.KIT_API_KEY = KEY;
    delete process.env.KIT_WELCOME_SEQUENCE_ENABLED;
    const calls = installHappyKit({
      putStatus: 422,
      existing: subscriber(7, "old@powalert.com"),
      createdId: 99,
    });
    const result = await syncUserToKit(
      {
        user: { ...baseUser, email: "new@powalert.com" },
        previousEmail: "old@powalert.com",
        userId: baseUser._id,
      },
      syncOptions()
    );
    assert.equal(result.subscriberId, 99);
    assert.ok(calls.some((call) => call.method === "PUT" && call.pathname === "/v4/subscribers/7"));
    assert.ok(
      calls.some(
        (call) =>
          call.method === "POST" && call.pathname === "/v4/subscribers/7/unsubscribe"
      )
    );
    assert.ok(
      calls.some((call) => call.method === "POST" && call.pathname === "/v4/subscribers")
    );
  });

  it("unsubscribes when the email is cleared and does not create a subscriber", async () => {
    process.env.KIT_API_KEY = KEY;
    process.env.KIT_WELCOME_SEQUENCE_ENABLED = "true";
    const calls = installHappyKit({
      existing: subscriber(7, "old@powalert.com"),
    });
    const result = await syncUserToKit(
      {
        user: { ...baseUser, email: "" },
        previousEmail: "old@powalert.com",
        userId: baseUser._id,
        deleted: false,
      },
      syncOptions()
    );
    assert.equal(result.ok, true);
    assert.equal(result.subscriberId, 7);
    assert.ok(
      calls.some(
        (call) =>
          call.method === "POST" && call.pathname === "/v4/subscribers/7/unsubscribe"
      )
    );
    assert.equal(
      calls.some((call) => call.method === "POST" && call.pathname === "/v4/subscribers"),
      false
    );
    const removedAt = calls.findIndex(
      (call) =>
        call.method === "DELETE" &&
        call.pathname === "/v4/tags/26974811/subscribers/7"
    );
    const unsubscribedAt = calls.findIndex(
      (call) => call.pathname === "/v4/subscribers/7/unsubscribe"
    );
    assert.ok(removedAt >= 0);
    assert.ok(unsubscribedAt > removedAt);
    assert.equal(calls.some((call) => call.pathname.includes("/sequences")), false);
    assert.equal(calls.some((call) => call.pathname.includes("/broadcasts")), false);
  });

  it("does not tag want-deals when dealsOptIn is true and the email is missing", async () => {
    process.env.KIT_API_KEY = KEY;
    delete process.env.KIT_WELCOME_SEQUENCE_ENABLED;
    const calls = installHappyKit();
    const missing = await syncUserToKit(
      {
        user: { ...baseUser, email: "", dealsOptIn: true },
        previousEmail: "",
        userId: baseUser._id,
      },
      syncOptions()
    );
    assert.equal(missing.ok, true);
    assert.equal(missing.plan.type, "noop");
    assert.equal(calls.length, 0);

    const invalid = await syncUserToKit(
      {
        user: { ...baseUser, email: "not-an-email", dealsOptIn: true },
        previousEmail: "",
        userId: baseUser._id,
      },
      syncOptions()
    );
    assert.equal(invalid.plan.type, "skip");
    assert.equal(calls.some((call) => String(call.pathname).includes("26974811")), false);
    assert.equal(calls.some((call) => call.pathname.includes("/sequences")), false);
  });

  it("resolves src-linkedin from GET /tags instead of a constant", async () => {
    process.env.KIT_API_KEY = KEY;
    delete process.env.KIT_WELCOME_SEQUENCE_ENABLED;
    const calls = installHappyKit({ linkedinId: 424242 });
    await syncUserToKit(
      {
        user: { ...baseUser, emailSource: "linkedin", utm_source: "" },
        previousEmail: "",
        userId: baseUser._id,
      },
      syncOptions()
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === "POST" &&
          call.pathname === "/v4/tags/424242/subscribers/10"
      )
    );
    assert.equal(
      calls.some((call) => call.pathname.includes("/26974800/")),
      false
    );
    assert.equal(Object.values(KIT_TAG_IDS).includes(424242), false);
  });

  it("is a no-op that logs one line when KIT_API_KEY is unset", async () => {
    delete process.env.KIT_API_KEY;
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      throw new Error("network");
    };
    const info = capture("info");
    try {
      const result = await syncUserToKit(
        { user: baseUser, previousEmail: "", userId: baseUser._id },
        syncOptions()
      );
      assert.equal(result.skipped, "no-key");
      assert.equal(called, false);
      assert.equal(info.lines.length, 1);
      assert.match(info.lines[0], /KIT_API_KEY unset/);
      assert.equal(info.lines[0].includes(KEY), false);
    } finally {
      info.restore();
    }
  });

  it("fails soft on Kit 500 and keeps the key out of the log", async () => {
    process.env.KIT_API_KEY = KEY;
    const calls = installFetch(async () => jsonResponse(500, { errors: ["down"] }));
    const jobs = [];
    const errors = capture("error");
    try {
      const result = await syncUserToKit(
        { user: baseUser, previousEmail: "", userId: baseUser._id },
        syncOptions({
          maxAttempts: 3,
          saveJob: async (job) => {
            jobs.push(job);
          },
        })
      );
      assert.equal(result.ok, false);
      assert.equal(calls.length, 3);
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].email, "pat@powalert.com");
      assert.equal(jobs[0].action, "upsert");
      const logged = errors.lines.join("\n");
      assert.equal(logged.includes(KEY), false);
      assert.equal(logged.includes("pat@powalert.com"), false);
      assert.match(logged, /p\*\*\*@p\*\*\*\.com/);
      assert.equal(logged.includes("X-Kit-Api-Key"), false);
    } finally {
      errors.restore();
    }
  });

  it("fails soft on a Kit timeout", async () => {
    process.env.KIT_API_KEY = KEY;
    installFetch(
      (call, init) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(jsonResponse(200, {})), 60_000);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            const error = new Error("The operation was aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );
    const jobs = [];
    const result = await syncUserToKit(
      { user: baseUser, previousEmail: "", userId: baseUser._id },
      syncOptions({
        timeoutMs: 30,
        maxAttempts: 2,
        saveJob: async (job) => {
          jobs.push(job);
        },
      })
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /timed out/);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].lastError.includes(KEY), false);
  });

  it("does not block the caller while the sync runs", async () => {
    process.env.KIT_API_KEY = KEY;
    let started = false;
    installHappyKit();
    const original = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      started = true;
      return original(...args);
    };
    const returned = scheduleKitSync(
      { user: baseUser, previousEmail: "", userId: baseUser._id },
      syncOptions()
    );
    assert.equal(started, false);
    await returned;
    assert.equal(started, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(started, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});

describe("kit backfill dry-run", () => {
  const users = [
    {
      ...baseUser,
      homeAirport: " den ",
      japanInterest: false,
      dealsOptIn: false,
    },
    {
      _id: "64b000000000000000000002",
      name: "Sam",
      email: "sam@powalert.com",
      emailSource: "linkedin",
      utm_source: "summer",
      homeAirport: "TOKYO",
      japanInterest: true,
      resortPreference: { skiPass: {}, resorts: [] },
    },
    {
      _id: "64b000000000000000000003",
      name: "Bad",
      email: "not-an-email",
      emailSource: "go",
      homeAirport: "DEN",
      japanInterest: true,
      dealsOptIn: true,
    },
    {
      _id: "64b000000000000000000004",
      name: "Dee",
      email: "dee@powalert.com",
      emailSource: "newsletter",
      dealsInterest: true,
      homeAirport: "HND",
      japanInterest: false,
      dealsOptIn: true,
      resortPreference: {
        skiPass: { Epic: true, MC: true },
      },
    },
    {
      _id: "64b000000000000000000005",
      name: "NoMail",
      email: "",
      dealsOptIn: true,
      japanInterest: true,
      homeAirport: "DEN",
    },
  ];

  it("counts passes, sources, deals, and invalid emails", () => {
    const summary = summarizeKitBackfill(users);
    assert.equal(summary.totalWithEmail, 4);
    assert.equal(summary.invalidEmails, 1);
    assert.equal(summary.wouldUpsert, 3);
    assert.equal(summary.wouldSkip, 2);
    assert.equal(summary.wouldUnsubscribe, 0);
    assert.equal(summary.homeAirportSet, 2);
    assert.equal(summary.japanInterestTrue, 1);
    assert.equal(summary.wantDeals, 1);
    const unaddressed = summarizeKitBackfill([
      { email: "", dealsOptIn: true },
      { dealsOptIn: true },
      { email: "not-an-email", dealsOptIn: true },
    ]);
    assert.equal(unaddressed.wantDeals, 0);
    assert.equal(
      summarizeKitBackfill([{ email: "dee@powalert.com", dealsOptIn: true }]).wantDeals,
      1
    );
    assert.equal(summary.noRecognisedSrc, 1);
    assert.equal(summary.passTags["pass-ikon"], 1);
    assert.equal(summary.passTags["pass-epic"], 2);
    assert.equal(summary.passTags["pass-mountain-collective"], 1);
    assert.equal(summary.passTags["pass-none"], 1);
    assert.equal(summary.srcTags["src-go"], 1);
    assert.equal(summary.srcTags["src-linkedin"], 1);
    assert.equal(summary.srcTags.none, undefined);
    assert.equal(summary.sources.go, 1);
    assert.equal(summary.sources.linkedin, 1);
    assert.equal(summary.sources.newsletter, 1);
    const report = formatBackfillReport(summary);
    assert.match(report, /Kit backfill dry-run/);
    assert.match(report, /home_airport set: 2/);
    assert.match(report, /japan_interest true: 1/);
    assert.match(report, /want-deals: 1/);
    assert.match(report, /no recognised src: 1/);
    assert.equal(maskEmail("pat@powalert.com"), "p***@p***.com");
  });

  it("makes zero network calls", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw new Error("dry-run must not use the network");
    };
    const sync = async () => {
      calls += 1;
    };
    const result = await runKitBackfill({ write: false, users, sync });
    assert.equal(calls, 0);
    assert.equal(result.kitCalls, 0);
    assert.equal(result.summary.wouldUpsert, 3);
  });

  it("says --write needs Colin's yes and the cli does not call Kit without Mongo", async () => {
    const script = readFileSync(join(root, "scripts/kitBackfill.js"), "utf8");
    const readme = readFileSync(join(root, "README.md"), "utf8");
    assert.match(script, /--write needs Colin's yes/);
    assert.match(readme, /--write needs Colin's yes/);
    const child = spawn(process.execPath, ["scripts/kitBackfill.js"], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        MONGODB_URI: "",
        KIT_API_KEY: KEY,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(code, 1);
    assert.match(stderr, /MONGODB_URI is not set/);
    assert.match(stderr, /prod DB access/);
    assert.equal(stdout.includes("api.kit.com"), false);
    assert.equal(stderr.includes(KEY), false);
    assert.equal(stderr.includes("api.kit.com"), false);
  });
});
