import express from "express";
import { User } from "../models/users.model.js";
import {
  renderUnsubscribeConfirmPage,
  renderUnsubscribeDonePage,
  verifyStormUnsubscribeToken,
  STORM_EMAIL_UNSUBSCRIBE_SECRET_ENV,
} from "../utils/emailUtils.js";

/** The only write the one-click endpoint is allowed to make. */
export function stormEmailOffUpdate() {
  return { $set: { "notificationsActive.email": false } };
}

export async function disableStormEmail(userId, { updateOne } = {}) {
  const id = String(userId ?? "");
  if (!/^[a-f0-9]{24}$/i.test(id)) return { matchedCount: 0 };
  const write =
    updateOne || ((nextId, update) => User.updateOne({ _id: nextId }, update));
  const result = await write(id, stormEmailOffUpdate());
  return { matchedCount: Number(result?.matchedCount ?? 0) };
}

async function stormEmailAlreadyOff(userId, findUser) {
  const read =
    findUser ||
    (async (id) => {
      if (!/^[a-f0-9]{24}$/i.test(String(id))) return null;
      return User.findById(id).select("notificationsActive").lean();
    });
  const user = await read(userId);
  return user?.notificationsActive?.email === false;
}

function secretFrom(deps) {
  if (deps && Object.hasOwn(deps, "secret")) return String(deps.secret || "").trim();
  return String(process.env[STORM_EMAIL_UNSUBSCRIBE_SECRET_ENV] || "").trim();
}

export function createStormUnsubscribeHandlers(deps = {}) {
  const secret = secretFrom(deps);

  function reject(res, status) {
    return res.status(status).type("text").send(
      status === 503 ? "Unsubscribe is not available." : "This link is not valid."
    );
  }

  async function getUnsubscribe(req, res) {
    try {
      if (!secret) return reject(res, 503);
      const token = String(req.params?.token || "");
      const verified = verifyStormUnsubscribeToken(token, secret);
      if (!verified) return reject(res, 400);
      const alreadyOff = await stormEmailAlreadyOff(verified.userId, deps.findUser);
      res.set("Cache-Control", "no-store");
      if (alreadyOff) {
        return res.status(200).type("html").send(renderUnsubscribeDonePage());
      }
      const action = `/api/email/unsubscribe/${encodeURIComponent(token)}`;
      return res.status(200).type("html").send(renderUnsubscribeConfirmPage(action));
    } catch (error) {
      console.error("storm unsubscribe GET failed:", error.message);
      return reject(res, 503);
    }
  }

  async function postUnsubscribe(req, res) {
    try {
      if (!secret) return reject(res, 503);
      const token = String(req.params?.token || "");
      const verified = verifyStormUnsubscribeToken(token, secret);
      if (!verified) return reject(res, 400);
      const result = await disableStormEmail(verified.userId, {
        updateOne: deps.updateOne,
      });
      if (!result.matchedCount) return reject(res, 404);
      res.set("Cache-Control", "no-store");
      return res.status(200).type("html").send(renderUnsubscribeDonePage());
    } catch (error) {
      console.error("storm unsubscribe POST failed:", error.message);
      return reject(res, 503);
    }
  }

  return { getUnsubscribe, postUnsubscribe };
}

export function createStormUnsubscribeRouter(deps = {}) {
  const router = express.Router();
  router.use(express.urlencoded({ extended: false }));
  const { getUnsubscribe, postUnsubscribe } = createStormUnsubscribeHandlers(deps);
  router.get("/:token", getUnsubscribe);
  router.post("/:token", postUnsubscribe);
  return router;
}

const stormUnsubscribeRouter = createStormUnsubscribeRouter();
export default stormUnsubscribeRouter;
