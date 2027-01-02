import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it, mock } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { OPEN_STICKER_REQUEST_MESSAGE } from "../utils/stickerRequest.js";

const JWT_SECRET = "sticker-request-route-secret";
process.env.JWT_SECRET = JWT_SECRET;

const USER_ID = "64b000000000000000000099";
const docs = [];

const FakeStickerRequest = {
  async findOne(query) {
    return (
      docs.find(
        (doc) =>
          String(doc.userId) === String(query.userId) &&
          doc.status === query.status
      ) || null
    );
  },
  async create(doc) {
    const saved = {
      ...doc,
      _id: new mongoose.Types.ObjectId(),
      status: doc.status || "received",
    };
    docs.push(saved);
    return saved;
  },
};

mock.module("../models/stickerRequest.model.js", {
  namedExports: { StickerRequest: FakeStickerRequest },
});

const { default: stickerRequestRouter } = await import(
  "../api/stickerRequest.routes.js"
);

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

function signToken(userID = USER_ID) {
  return jwt.sign({ userID, permissions: "user" }, JWT_SECRET);
}

async function withServer(run) {
  const app = express();
  app.use(express.json());
  app.use("/api/sticker-requests", stickerRequestRouter);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await run(port);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

async function postSticker(port, { token, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${port}/api/sticker-requests`, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? sampleBody()),
  });
  return { status: res.status, json: await res.json() };
}

describe("POST /api/sticker-requests", () => {
  it("returns 401 when the bearer token is missing", async () => {
    docs.length = 0;
    await withServer(async (port) => {
      const res = await postSticker(port);
      assert.equal(res.status, 401);
      assert.equal(docs.length, 0);
    });
  });

  it("returns 400 when a required shipping field is blank", async () => {
    docs.length = 0;
    await withServer(async (port) => {
      const res = await postSticker(port, {
        token: signToken(),
        body: sampleBody({ postalCode: "  " }),
      });
      assert.equal(res.status, 400);
      assert.deepEqual(res.json, {
        success: false,
        message: "postalCode is required",
      });
      assert.equal(docs.length, 0);
    });
  });

  it("creates a received request for the signed-in user", async () => {
    docs.length = 0;
    await withServer(async (port) => {
      const res = await postSticker(port, {
        token: signToken(),
        body: sampleBody({ userId: "64b000000000000000000001" }),
      });
      assert.equal(res.status, 201);
      assert.equal(res.json.success, true);
      assert.equal(res.json.data.status, "received");
      assert.equal(typeof res.json.data._id, "string");
      assert.equal(docs.length, 1);
      assert.equal(String(docs[0].userId), USER_ID);
      assert.equal(docs[0].fullName, "Ada West");
      assert.equal(docs[0].utm_source, "pole_sticker");
      assert.equal(docs[0].source, "pole_sticker");
    });
  });

  it("returns 409 when the user already has an open request", async () => {
    docs.length = 0;
    await withServer(async (port) => {
      const first = await postSticker(port, { token: signToken() });
      assert.equal(first.status, 201);

      const second = await postSticker(port, { token: signToken() });
      assert.equal(second.status, 409);
      assert.deepEqual(second.json, {
        success: false,
        message: OPEN_STICKER_REQUEST_MESSAGE,
      });
      assert.equal(docs.length, 1);
    });
  });
});
