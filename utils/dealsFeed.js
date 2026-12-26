import crypto from "node:crypto";

export const DEALS_FEED_MAX_BYTES = 2 * 1024 * 1024;
export const DEALS_FEED_RATE = { max: 10, windowMs: 60 * 60 * 1000 };
export const DEAL_STATUSES = new Set([
  "held",
  "stock_changed",
  "sold_out",
  "delisted",
  "price_changed",
]);

const TZ = "America/Denver";

export function denverIso(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value])
  );
  let offset = String(parts.timeZoneName || "").replace("GMT", "");
  const match = /^([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(offset);
  if (match) offset = `${match[1]}${match[2].padStart(2, "0")}:${match[3] || "00"}`;
  if (!offset) offset = "Z";
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

export function tokenConfigured(env = process.env) {
  return typeof env.DEALS_FEED_TOKEN === "string" && env.DEALS_FEED_TOKEN.length > 0;
}

/* SHA-256 both sides so length differences do not short-circuit the compare. */
export function bearerMatches(header, expected) {
  const match = /^Bearer\s+(\S+)\s*$/.exec(String(header || ""));
  const presented = match ? match[1] : "";
  const a = crypto.createHash("sha256").update(presented).digest();
  const b = crypto.createHash("sha256").update(String(expected ?? "")).digest();
  return crypto.timingSafeEqual(a, b);
}

function isIsoOffset(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) && /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
}

function isStringArray(value, max) {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every((entry) => typeof entry === "string" && entry.length <= 500)
  );
}

export function validateDealsFeed(body, { maxBytes = DEALS_FEED_MAX_BYTES } = {}) {
  const errors = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, errors: ["body must be an object"] };
  }
  const size = Buffer.byteLength(JSON.stringify(body));
  if (size > maxBytes) return { ok: false, errors: ["body exceeds 2mb"] };
  if (body.timezone !== "America/Denver") errors.push("timezone must be America/Denver");
  if (!body.liveCheck || typeof body.liveCheck !== "object" || typeof body.liveCheck.when !== "string") {
    errors.push("liveCheck.when must be a string");
  }
  if (!Array.isArray(body.shopWindows)) errors.push("shopWindows must be an array");
  else if (body.shopWindows.length > 100) errors.push("shopWindows is too long");
  else {
    body.shopWindows.forEach((row, index) => {
      if (!row || typeof row.shop !== "string" || !row.shop) errors.push(`shopWindows[${index}].shop`);
      if (row && row.url != null && typeof row.url !== "string") errors.push(`shopWindows[${index}].url`);
      if (row && row.httpStatus != null && typeof row.httpStatus !== "number") {
        errors.push(`shopWindows[${index}].httpStatus`);
      }
    });
  }
  if (!Array.isArray(body.fetchFailures)) errors.push("fetchFailures must be an array");
  else if (body.fetchFailures.length > 100) errors.push("fetchFailures is too long");
  else {
    body.fetchFailures.forEach((row, index) => {
      if (!row || typeof row.shop !== "string" || !row.shop) errors.push(`fetchFailures[${index}].shop`);
      if (!row || typeof row.error !== "string") errors.push(`fetchFailures[${index}].error`);
    });
  }
  if (!Array.isArray(body.deals)) errors.push("deals must be an array");
  else if (body.deals.length > 500) errors.push("deals is too long");
  else {
    const ids = new Set();
    body.deals.forEach((deal, index) => {
      if (!deal || typeof deal !== "object") {
        errors.push(`deals[${index}] must be an object`);
        return;
      }
      if (typeof deal.id !== "string" || !deal.id || deal.id.length > 120) errors.push(`deals[${index}].id`);
      else if (ids.has(deal.id)) errors.push(`deals[${index}].id duplicate`);
      else ids.add(deal.id);
      if (typeof deal.product !== "string" || deal.product.length > 300) errors.push(`deals[${index}].product`);
      if (typeof deal.shop !== "string" || !deal.shop || deal.shop.length > 120) errors.push(`deals[${index}].shop`);
      if (typeof deal.url !== "string" || !/^https:\/\//.test(deal.url) || deal.url.length > 2000) {
        errors.push(`deals[${index}].url`);
      }
      for (const key of ["salePrice", "listPrice", "percentOff"]) {
        if (deal[key] != null && (typeof deal[key] !== "number" || !Number.isFinite(deal[key]))) {
          errors.push(`deals[${index}].${key}`);
        }
      }
      if (!isStringArray(deal.inStock, 80)) errors.push(`deals[${index}].inStock`);
      if (!isStringArray(deal.outOfStock, 80)) errors.push(`deals[${index}].outOfStock`);
      if (deal.expiresDate != null && !/^\d{4}-\d{2}-\d{2}$/.test(deal.expiresDate)) {
        errors.push(`deals[${index}].expiresDate`);
      }
      if (typeof deal.expiresText !== "string") errors.push(`deals[${index}].expiresText`);
      if (!DEAL_STATUSES.has(deal.status)) errors.push(`deals[${index}].status`);
      if (deal.sizeKind != null && !["length", "size", "none"].includes(deal.sizeKind)) {
        errors.push(`deals[${index}].sizeKind`);
      }
      if (!isIsoOffset(deal.liveCheckedAt)) errors.push(`deals[${index}].liveCheckedAt`);
    });
  }
  return errors.length ? { ok: false, errors: errors.slice(0, 40) } : { ok: true, errors: [] };
}

export function publicFeed(doc, now = doc?.storedAt || new Date()) {
  const feed = doc?.feed && typeof doc.feed === "object" ? doc.feed : {};
  const generatedAt = denverIso(now instanceof Date ? now : new Date(now));
  const body = { ...feed, generatedAt };
  if (typeof feed.generatedAt === "string" && feed.generatedAt !== generatedAt) {
    body.writerGeneratedAt = feed.generatedAt;
  }
  return body;
}
