import { createMemoryStore } from "../utils/otpRateLimit.js";
import { DEALS_FEED_RATE } from "../utils/dealsFeed.js";
import { createDealsHandlers } from "../utils/dealsHandlers.js";
import { readDealsFeed, replaceDealsFeed } from "../models/dealsFeed.model.js";

const handlers = createDealsHandlers({
  read: readDealsFeed,
  replace: replaceDealsFeed,
  store: createMemoryStore(),
  limit: DEALS_FEED_RATE,
});

export const getDeals = (req, res, next) => handlers.getDeals(req, res).catch(next);
export const postDealsFeed = (req, res, next) => handlers.postFeed(req, res).catch(next);
