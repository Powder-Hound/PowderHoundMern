import { clientIp } from "./clientIp.js";
import { createMemoryStore } from "./otpRateLimit.js";
import {
  DEALS_FEED_RATE,
  bearerMatches,
  publicFeed,
  tokenConfigured,
  validateDealsFeed,
} from "./dealsFeed.js";

export function createDealsHandlers({
  read = async () => null,
  replace = async () => null,
  env = process.env,
  store = createMemoryStore(),
  limit = DEALS_FEED_RATE,
  now = () => new Date(),
} = {}) {

  async function getDeals(_req, res) {
    const doc = await read();
    if (!doc || !doc.feed) return res.status(404).json({ error: "no_feed" });
    return res.status(200).json(publicFeed(doc, doc.storedAt || now()));
  }

  async function postFeed(req, res) {
    if (!tokenConfigured(env)) {
      return res.status(503).json({ error: "feed_token_unconfigured" });
    }
    const key = `deals-feed:ip:${clientIp(req)}`;
    const hits = store.hit(key, limit.windowMs, now().getTime());
    if (hits > limit.max) {
      res.set("Retry-After", String(store.retryAfterSec(key, limit.windowMs, now().getTime())));
      return res.status(429).json({ error: "rate_limited" });
    }
    const header = req.get?.("authorization") || req.headers?.authorization;
    if (!bearerMatches(header, env.DEALS_FEED_TOKEN)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    const verdict = validateDealsFeed(req.body);
    if (!verdict.ok) return res.status(400).json({ error: "invalid_feed", details: verdict.errors });
    const storedAt = now();
    await replace(req.body, storedAt);
    return res.status(200).json({
      ok: true,
      generatedAt: publicFeed({ feed: req.body, storedAt }, storedAt).generatedAt,
      deals: req.body.deals.length,
    });
  }

  return { getDeals, postFeed };
}
