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

const { createUser, updateUser, updateUserPreferences, deleteUser } = await import(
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

    const pole = resCapture();
    await createUser(
      {
        body: {
          phoneNumber: "7205550103",
          phoneVerifySID: "VE_TEST",
          name: "Ada",
          utm_source: "pole_sticker",
          from: "pole",
        },
      },
      pole
    );
    assert.equal(pole.statusCode, 201);
    assert.equal(pole.body.user.utm_source, "pole_sticker");
    assert.equal(pole.body.user.from, "pole");
    assert.equal(pole.body.user.signupSource, "go");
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
