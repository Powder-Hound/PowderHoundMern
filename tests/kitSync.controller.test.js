import assert from "node:assert/strict";
import { mock, describe, it, after } from "node:test";

const store = new Map();

class FakeUser {
  constructor(doc = {}) {
    Object.assign(this, doc);
    if (!this._id) this._id = "64b000000000000000000010";
  }

  async save() {
    store.set(String(this._id), this);
    return this;
  }

  toObject() {
    return { ...this };
  }
}

FakeUser.findById = async (id) => store.get(String(id)) || null;

FakeUser.findByIdAndUpdate = async (id, update) => {
  const existing = store.get(String(id));
  const plain = existing?.toObject ? existing.toObject() : {};
  const next = new FakeUser({ ...plain, ...(update?.$set || {}), _id: String(id) });
  store.set(String(id), next);
  return next;
};

FakeUser.findByIdAndDelete = async (id) => {
  const existing = store.get(String(id)) || null;
  store.delete(String(id));
  return existing;
};

mock.module("../models/users.model.js", {
  namedExports: { User: FakeUser },
});

const { createUser, getUser, updateUser, updateUserPreferences, deleteUser } = await import(
  "../controllers/user.controller.js"
);
const { kitHooks, scheduleKitSync } = await import("../services/kitSync.js");

const originalSchedule = kitHooks.schedule;
const scheduled = [];

kitHooks.schedule = (event) => {
  scheduled.push(event);
};

after(() => {
  kitHooks.schedule = originalSchedule;
});

function resCapture() {
  return {
    statusCode: 0,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };
}

describe("user writes queue kit sync after the response", () => {
  it("create queues an upsert and still returns 201 if scheduling throws", async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
    scheduled.length = 0;
    kitHooks.schedule = () => {
      throw new Error("kit down");
    };
    const res = resCapture();
    await createUser(
      {
        body: {
          phoneNumber: "7205550100",
          phoneVerifySID: "VE_TEST",
          name: "Pat",
          email: "pat@powalert.com",
          emailSource: "go",
        },
      },
      res
    );
    assert.equal(res.statusCode, 201);
    kitHooks.schedule = (event) => {
      scheduled.push(event);
    };
    const res2 = resCapture();
    await createUser(
      {
        body: {
          phoneNumber: "7205550101",
          phoneVerifySID: "VE_TEST",
          name: "Pat",
          email: "pat@powalert.com",
          emailSource: "go",
          zipCode: "80202",
        },
      },
      res2
    );
    assert.equal(res2.statusCode, 201);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].previousEmail, "");
    assert.equal(scheduled[0].user.email, "pat@powalert.com");
    assert.equal(scheduled[0].user.signupSource, "go");
    assert.equal(scheduled[0].deleted, false);

    const attributed = resCapture();
    await createUser(
      {
        body: {
          phoneNumber: "7205550102",
          phoneVerifySID: "VE_TEST",
          name: "Pat",
          email: "pat@powalert.com",
          emailSource: "preferences",
          ref: { ignored: true },
          utm_source: "tiktok",
          from: "y".repeat(80),
        },
      },
      attributed
    );
    assert.equal(attributed.statusCode, 201);
    assert.equal(attributed.body.user.emailSource, "preferences");
    assert.equal(attributed.body.user.signupSource, "tiktok");
    assert.equal(attributed.body.user.utm_source, "tiktok");
    assert.equal(attributed.body.user.ref, "");
    assert.equal(attributed.body.user.from.length, 64);
    assert.notEqual(attributed.body.user.emailSource, "go");
  });

  it("stores profile fields on signup and never fails when the airport is invalid", async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
    scheduled.length = 0;
    const created = resCapture();
    await createUser(
      {
        body: {
          phoneNumber: "7205550190",
          phoneVerifySID: "VE_TEST",
          name: "Pat",
          email: "pat@powalert.com",
          emailMarketingConsent: false,
          homeAirport: " den ",
          japanInterest: true,
          dealsOptIn: true,
        },
      },
      created
    );
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.user.homeAirport, "DEN");
    assert.equal(created.body.user.japanInterest, true);
    assert.equal(created.body.user.dealsOptIn, true);
    assert.equal(created.body.user.emailMarketingConsent, false);
    assert.equal(scheduled.at(-1).user.homeAirport, "DEN");
    assert.equal(scheduled.at(-1).user.japanInterest, true);
    assert.equal(scheduled.at(-1).user.dealsOptIn, true);

    const bad = resCapture();
    await createUser(
      {
        body: {
          phoneNumber: "7205550191",
          phoneVerifySID: "VE_TEST",
          name: "Pat",
          email: "pat@powalert.com",
          homeAirport: "DENVER",
          japanInterest: "yes",
          dealsOptIn: "true",
        },
      },
      bad
    );
    assert.equal(bad.statusCode, 201);
    assert.equal(bad.body.user.homeAirport, "");
    assert.equal(bad.body.user.japanInterest, undefined);
    assert.notEqual(bad.body.user.dealsOptIn, true);
    assert.equal(scheduled.at(-1).user.homeAirport, "");
    assert.notEqual(scheduled.at(-1).user.japanInterest, true);
    assert.notEqual(scheduled.at(-1).user.dealsOptIn, true);
  });

  it("persists profile fields on preferences and user update, and rejects a bad airport", async () => {
    const id = "64b000000000000000000077";
    store.set(
      id,
      new FakeUser({
        _id: id,
        email: "pat@powalert.com",
        emailMarketingConsent: true,
        homeAirport: "",
        dealsOptIn: false,
        name: "Pat",
        phoneNumber: "17205550177",
        phoneVerifySID: "VE",
      })
    );
    scheduled.length = 0;

    const bad = resCapture();
    await updateUserPreferences(
      {
        params: { id },
        permissions: "admin",
        body: { homeAirport: "nope" },
      },
      bad
    );
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body.message, /homeAirport/);
    assert.equal(store.get(id).homeAirport, "");
    assert.equal(scheduled.length, 0);

    const badBool = resCapture();
    await updateUserPreferences(
      {
        params: { id },
        permissions: "admin",
        body: { japanInterest: "yes", dealsOptIn: true },
      },
      badBool
    );
    assert.equal(badBool.statusCode, 400);
    assert.match(badBool.body.message, /japanInterest/);
    assert.equal(store.get(id).dealsOptIn, false);
    assert.equal(store.get(id).japanInterest, undefined);
    assert.equal(scheduled.length, 0);

    const prefs = resCapture();
    await updateUserPreferences(
      {
        params: { id },
        permissions: "admin",
        body: {
          homeAirport: " hnd ",
          japanInterest: false,
          dealsOptIn: true,
        },
      },
      prefs
    );
    assert.equal(prefs.statusCode, 200);
    assert.equal(prefs.body.data.homeAirport, "HND");
    assert.equal(prefs.body.data.japanInterest, false);
    assert.equal(prefs.body.data.dealsOptIn, true);
    assert.equal(prefs.body.data.emailMarketingConsent, true);
    assert.equal(scheduled.at(-1).user.homeAirport, "HND");
    assert.equal(scheduled.at(-1).user.dealsOptIn, true);

    const badUpdate = resCapture();
    await updateUser(
      {
        params: { id },
        permissions: "admin",
        body: { homeAirport: "AB1", dealsOptIn: false },
      },
      badUpdate
    );
    assert.equal(badUpdate.statusCode, 400);
    assert.equal(store.get(id).homeAirport, "HND");
    assert.equal(store.get(id).dealsOptIn, true);

    const updated = resCapture();
    await updateUser(
      {
        params: { id },
        permissions: "admin",
        body: { homeAirport: "lax", japanInterest: true, dealsOptIn: false },
      },
      updated
    );
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.body.data.homeAirport, "LAX");
    assert.equal(updated.body.data.japanInterest, true);
    assert.equal(updated.body.data.dealsOptIn, false);
    assert.equal(updated.body.data.emailMarketingConsent, true);

    const fetched = resCapture();
    await getUser({ params: { id }, permissions: "admin", userID: id }, fetched);
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.body.data.homeAirport, "LAX");
    assert.equal(fetched.body.data.japanInterest, true);
    assert.equal(fetched.body.data.dealsOptIn, false);
    assert.equal(fetched.body.data.emailMarketingConsent, true);
  });

  it("does not keep dealsOptIn without a valid email, including on signup", async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
    scheduled.length = 0;
    const created = resCapture();
    await createUser(
      {
        body: {
          phoneNumber: "7205550180",
          phoneVerifySID: "VE_TEST",
          name: "Pat",
          dealsOptIn: true,
          homeAirport: "",
          japanInterest: false,
        },
      },
      created
    );
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.user.dealsOptIn, false);
    assert.equal(created.body.user.homeAirport, "");
    assert.equal(created.body.user.japanInterest, false);
    assert.equal(scheduled.at(-1).user.dealsOptIn, false);

    const blank = resCapture();
    await createUser(
      {
        body: {
          phoneNumber: "7205550181",
          phoneVerifySID: "VE_TEST",
          name: "Pat",
          email: "   ",
          dealsOptIn: true,
        },
      },
      blank
    );
    assert.equal(blank.statusCode, 201);
    assert.equal(blank.body.user.dealsOptIn, false);
  });

  it("accepts explicit false clears and drops deals when the email is cleared", async () => {
    const id = "64b000000000000000000066";
    store.set(
      id,
      new FakeUser({
        _id: id,
        email: "",
        dealsOptIn: false,
        homeAirport: "DEN",
        japanInterest: true,
        emailMarketingConsent: true,
        name: "Pat",
        phoneNumber: "17205550166",
        phoneVerifySID: "VE",
      })
    );
    scheduled.length = 0;

    const noEmail = resCapture();
    await updateUser(
      {
        params: { id },
        permissions: "admin",
        body: { dealsOptIn: true },
      },
      noEmail
    );
    assert.equal(noEmail.statusCode, 200);
    assert.equal(noEmail.body.data.dealsOptIn, false);
    assert.equal(store.get(id).dealsOptIn, false);

    const prefs = resCapture();
    await updateUserPreferences(
      {
        params: { id },
        permissions: "admin",
        body: {
          email: "pat@powalert.com",
          dealsOptIn: false,
          homeAirport: "",
          japanInterest: false,
        },
      },
      prefs
    );
    assert.equal(prefs.statusCode, 200);
    assert.equal(prefs.body.data.email, "pat@powalert.com");
    assert.equal(prefs.body.data.dealsOptIn, false);
    assert.equal(prefs.body.data.homeAirport, "");
    assert.equal(prefs.body.data.japanInterest, false);
    assert.equal(prefs.body.data.emailMarketingConsent, true);

    const optedIn = resCapture();
    await updateUserPreferences(
      {
        params: { id },
        permissions: "admin",
        body: { dealsOptIn: true },
      },
      optedIn
    );
    assert.equal(optedIn.statusCode, 200);
    assert.equal(optedIn.body.data.dealsOptIn, true);

    const cleared = resCapture();
    await updateUserPreferences(
      {
        params: { id },
        permissions: "admin",
        body: { email: "" },
      },
      cleared
    );
    assert.equal(cleared.statusCode, 200);
    assert.equal(cleared.body.data.email, "");
    assert.equal(cleared.body.data.dealsOptIn, false);
    assert.equal(scheduled.at(-1).previousEmail, "pat@powalert.com");
    assert.equal(scheduled.at(-1).user.email, "");
    assert.equal(scheduled.at(-1).user.dealsOptIn, false);

    store.set(
      id,
      new FakeUser({
        _id: id,
        email: "pat@powalert.com",
        dealsOptIn: true,
        homeAirport: "SFO",
        japanInterest: true,
        emailMarketingConsent: true,
        name: "Pat",
      })
    );
    const putClear = resCapture();
    await updateUser(
      {
        params: { id },
        permissions: "admin",
        body: { email: "" },
      },
      putClear
    );
    assert.equal(putClear.statusCode, 200);
    assert.equal(putClear.body.data.email, "");
    assert.equal(putClear.body.data.dealsOptIn, false);

    const putFields = resCapture();
    await updateUser(
      {
        params: { id },
        permissions: "admin",
        body: { dealsOptIn: false, homeAirport: "", japanInterest: false },
      },
      putFields
    );
    assert.equal(putFields.statusCode, 200);
    assert.equal(putFields.body.data.dealsOptIn, false);
    assert.equal(putFields.body.data.homeAirport, "");
    assert.equal(putFields.body.data.japanInterest, false);
  });

  it("preference and user updates queue a change, a clear, and not a consent unsubscribe", async () => {
    scheduled.length = 0;
    const id = "64b000000000000000000099";
    store.set(
      id,
      new FakeUser({
        _id: id,
        email: "old@powalert.com",
        emailMarketingConsent: true,
        name: "Pat",
        phoneNumber: "17205550199",
        phoneVerifySID: "VE",
      })
    );
    const changed = resCapture();
    await updateUser(
      {
        params: { id },
        permissions: "admin",
        body: { email: "new@powalert.com" },
      },
      changed
    );
    assert.equal(changed.statusCode, 200);
    assert.equal(scheduled.at(-1).previousEmail, "old@powalert.com");
    assert.equal(scheduled.at(-1).user.email, "new@powalert.com");

    const cleared = resCapture();
    await updateUserPreferences(
      {
        params: { id },
        permissions: "admin",
        body: { email: "" },
      },
      cleared
    );
    assert.equal(cleared.statusCode, 200);
    assert.equal(scheduled.at(-1).previousEmail, "new@powalert.com");
    assert.equal(scheduled.at(-1).user.email, "");

    store.set(
      id,
      new FakeUser({
        _id: id,
        email: "stay@powalert.com",
        emailMarketingConsent: true,
        name: "Pat",
      })
    );
    const consent = resCapture();
    await updateUserPreferences(
      {
        params: { id },
        permissions: "admin",
        body: { emailMarketingConsent: false },
      },
      consent
    );
    assert.equal(consent.statusCode, 200);
    assert.equal(scheduled.at(-1).previousEmail, "stay@powalert.com");
    assert.equal(scheduled.at(-1).user.email, "stay@powalert.com");
  });

  it("delete queues an unsubscribe and returns before a hung schedule", async () => {
    const id = "64b000000000000000000098";
    store.set(
      id,
      new FakeUser({
        _id: id,
        email: "gone@powalert.com",
        name: "Pat",
      })
    );
    scheduled.length = 0;
    kitHooks.schedule = (event) => {
      scheduled.push(event);
      return new Promise(() => {});
    };
    const res = resCapture();
    await deleteUser({ params: { id }, permissions: "admin" }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].deleted, true);
    assert.equal(scheduled[0].previousEmail, "gone@powalert.com");
    assert.equal(scheduled[0].user.email, "");
    kitHooks.schedule = (event) => {
      scheduled.push(event);
    };
    assert.equal(typeof scheduleKitSync, "function");
  });
});
