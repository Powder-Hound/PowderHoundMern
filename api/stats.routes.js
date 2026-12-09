import express from "express";
import { User } from "../models/users.model.js";
import { clientIp } from "../utils/clientIp.js";
import { createMemoryStore } from "../utils/otpRateLimit.js";
import {
  bearerMatches,
  collectUserStats,
  statsTokenEnabled,
} from "../utils/userStats.js";

/**
 * Light per-IP cap for the internal stats read. Same in-memory sliding
 * window as the forecast health and deals limiters, with its own bucket.
 * A daily ops pull is one request; this only slows token guessing.
 */
export const USER_STATS_RATE_LIMIT = {
  max: 30,
  windowMs: 60 * 1000,
};

function setNoStore(res) {
  res.set("Cache-Control", "no-store");
  res.set("Pragma", "no-cache");
}

function authorizationHeader(req) {
  const value = req.get?.("authorization") ?? req.headers?.authorization;
  return typeof value === "string" ? value : "";
}

export function createUserStatsHandler({
  env = process.env,
  store = createMemoryStore(),
  limit = USER_STATS_RATE_LIMIT,
  now = () => new Date(),
  collect = (at) => collectUserStats({ model: User, now: at }),
} = {}) {
  return async (req, res) => {
    setNoStore(res);

    // Disabled until a long token is configured. Do not query or compare.
    if (!statsTokenEnabled(env)) {
      return res.status(404).json({ error: "not_found" });
    }

    const at = now();
    const key = `user-stats:ip:${clientIp(req)}`;
    const hits = store.hit(key, limit.windowMs, at.getTime());
    if (hits > limit.max) {
      res.set(
        "Retry-After",
        String(store.retryAfterSec(key, limit.windowMs, at.getTime()))
      );
      return res.status(429).json({ error: "rate_limited" });
    }

    // Never log the header or STATS_READ_TOKEN.
    if (!bearerMatches(authorizationHeader(req), env.STATS_READ_TOKEN)) {
      return res.status(401).json({ error: "unauthorized" });
    }

    try {
      const stats = await collect(at);
      return res.status(200).json(stats);
    } catch (err) {
      console.error("user stats count failed:", err?.message || "unknown error");
      return res.status(500).json({ error: "stats_failed" });
    }
  };
}

export function createUserStatsRouter(options = {}) {
  const router = express.Router();
  router.get("/users", createUserStatsHandler(options));
  return router;
}

const statsRouter = createUserStatsRouter();

export default statsRouter;
