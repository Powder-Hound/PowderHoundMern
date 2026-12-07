/**
 * Map a PowAlert user onto Kit custom fields and tags.
 * home_airport and japan_interest have no source and stay unset.
 * signupSource is written only by POST /auth/signup. emailSource is separate.
 * refCode is the contest code (unmerged #49), not /go attribution, and is ignored.
 * want-deals is never applied: the user model has no deals preference.
 */

import { isValidEmail, normalizeEmail } from "./email.js";

export const KIT_TAG_IDS = {
  "pass-ikon": 26974793,
  "pass-epic": 26974794,
  "pass-indy": 26974797,
  "pass-mountain-collective": 26974798,
  "pass-none": 26974799,
  "src-go": 26974800,
  "want-powder-brief": 26974810,
  "want-deals": 26974811,
};

/** Resolved at runtime from GET /v4/tags. Ids are not hardcoded. */
export const RUNTIME_SRC_TAG_NAMES = [
  "src-linkedin",
  "src-tiktok",
  "src-instagram",
  "src-x",
  "src-facebook",
  "src-calendar",
  "src-optimizer",
  "src-forecast-page",
];

export const MANAGED_REMOVABLE_TAGS = [
  "pass-ikon",
  "pass-epic",
  "pass-indy",
  "pass-mountain-collective",
  "pass-none",
  "src-go",
  ...RUNTIME_SRC_TAG_NAMES,
];

const PASS_LABEL = {
  Ikon: "Ikon",
  Epic: "Epic",
  Indy: "Indy",
  MountainCollective: "Mountain Collective",
};

const PASS_TAG = {
  Ikon: "pass-ikon",
  Epic: "pass-epic",
  Indy: "pass-indy",
  MountainCollective: "pass-mountain-collective",
};

const SRC_BY_TOKEN = {
  go: "src-go",
  "/go": "src-go",
  linkedin: "src-linkedin",
  tiktok: "src-tiktok",
  instagram: "src-instagram",
  ig: "src-instagram",
  x: "src-x",
  twitter: "src-x",
  facebook: "src-facebook",
  fb: "src-facebook",
  calendar: "src-calendar",
  optimizer: "src-optimizer",
  forecast: "src-forecast-page",
  "forecast-page": "src-forecast-page",
};

export const ATTRIBUTION_MAX = 64;

/** Coerce attribution to a short string. Objects become empty. Never throws. */
export function looseAttribution(value, max = ATTRIBUTION_MAX) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim().slice(0, max);
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).slice(0, max);
  }
  return "";
}

export function sourceValue(user = {}) {
  return looseAttribution(user.emailSource);
}

/** Token stored on signupSource, without the src- prefix. Empty when unknown. */
export function recognisedSourceToken(value) {
  const tag = tokenToSrcTag(value);
  if (!tag) return "";
  return tag === "src-go" ? "go" : tag.slice(4);
}

/**
 * POST /auth/signup attribution.
 * Does not write emailSource. signupSource is "go" when the body names no known source,
 * because /go is the only signup UI.
 */
export function applySignupAttribution(body = {}) {
  const ref = looseAttribution(body.ref);
  const utm_source = looseAttribution(body.utm_source ?? body.utmSource);
  const from = looseAttribution(body.from);
  const recognised = [utm_source, from, ref, looseAttribution(body.emailSource)]
    .map((value) => recognisedSourceToken(value))
    .find(Boolean);
  return {
    ref,
    utm_source,
    from,
    signupSource: recognised || "go",
  };
}

/** signupSource is set only in createUser, so a non-empty value proves that path. */
export function cameThroughCreate(user = {}) {
  return looseAttribution(user.signupSource) !== "";
}

export function homeZip(user = {}) {
  const primary = String(user.zipCode ?? "").trim();
  if (primary) return primary;
  return String(user.travelInformation?.zipCode ?? "").trim();
}

export function passesHeld(user = {}) {
  const ski = user.resortPreference?.skiPass || {};
  const held = [];
  if (ski.Ikon) held.push("Ikon");
  if (ski.Epic) held.push("Epic");
  if (ski.Indy || ski.IndyPass) held.push("Indy");
  if (ski.MountainCollective || ski.MC) held.push("MountainCollective");
  return held;
}

function resortIdOf(resort) {
  if (resort == null || resort === "") return "";
  if (typeof resort === "string") return resort;
  if (typeof resort === "object") {
    if (resort._id != null && (resort.resortName || resort.name)) {
      return String(resort._id);
    }
    if (typeof resort.toHexString === "function") return resort.toHexString();
    if (resort._id != null) return String(resort._id);
  }
  return String(resort);
}

export function homeMountain(user = {}, namesById = new Map()) {
  const resorts = user.resortPreference?.resorts;
  if (!Array.isArray(resorts)) return "";
  const names = [];
  for (const resort of resorts) {
    if (resort && typeof resort === "object" && (resort.resortName || resort.name)) {
      const label = String(resort.resortName || resort.name).trim();
      if (label) names.push(label);
      continue;
    }
    const id = resortIdOf(resort);
    const looked = id ? namesById.get(id) || namesById.get(String(id)) : "";
    if (looked) names.push(looked);
  }
  return names.join(", ");
}

/** Kit ref field. Contest refCode is not read. utm_source feeds source, not ref. */
export function refFromUser(user = {}) {
  const ref = looseAttribution(user.ref);
  if (ref) return ref;
  const from = looseAttribution(user.from);
  if (from && !tokenToSrcTag(from)) return from;
  return "";
}

export function kitSource(user = {}) {
  const signup = looseAttribution(user.signupSource);
  if (signup) return signup;
  const recognised = [user.utm_source, user.utmSource, user.from, user.ref, user.emailSource]
    .map((value) => recognisedSourceToken(value))
    .find(Boolean);
  if (recognised) return recognised;
  return sourceValue(user);
}

export function tokenToSrcTag(value) {
  let token = String(value ?? "").trim().toLowerCase();
  if (!token) return "";
  if (token.startsWith("src-")) token = token.slice(4);
  token = token.replace(/[\s_]+/g, "-");
  return SRC_BY_TOKEN[token] || "";
}

export function srcTagsFor(user = {}) {
  const tags = new Set();
  for (const value of [
    user.signupSource,
    user.utm_source,
    user.utmSource,
    user.from,
    user.ref,
    user.emailSource,
  ]) {
    const tag = tokenToSrcTag(value);
    if (tag) tags.add(tag);
  }
  // A stored signupSource proves POST /auth/signup. Historical rows have none,
  // so they stay untagged when nothing else names a src-* tag.
  if (tags.size === 0 && cameThroughCreate(user)) tags.add("src-go");
  return [...tags];
}

/** No deals preference exists on the user. The tag is never applied. */
export function wantsDeals() {
  return false;
}

export function mapUserToKit(user = {}, namesById = new Map()) {
  const passes = passesHeld(user);
  const fields = {};
  const zip = homeZip(user);
  if (zip) fields.zip = zip;
  fields.pass = passes.length
    ? passes.map((key) => PASS_LABEL[key]).join(", ")
    : "none";
  const mountain = homeMountain(user, namesById);
  if (mountain) fields.home_mountain = mountain;
  const source = kitSource(user);
  if (source) fields.source = source;
  const ref = refFromUser(user);
  if (ref) fields.ref = ref;

  const tagNames = passes.length
    ? passes.map((key) => PASS_TAG[key])
    : ["pass-none"];
  tagNames.push(...srcTagsFor(user));
  tagNames.push("want-powder-brief");
  const deals = wantsDeals();

  return {
    fields,
    firstName: String(user.name ?? "").trim(),
    tagNames,
    wantDeals: deals,
    passes,
    source,
    ref,
  };
}

export function planKitAction({ previousEmail = "", user } = {}) {
  const next = normalizeEmail(user?.email);
  const prev = normalizeEmail(previousEmail);
  if (!next && !prev) return { type: "noop" };
  if (next && !isValidEmail(next)) {
    return { type: "skip", reason: "invalid", email: next };
  }
  if (prev && !next) return { type: "unsubscribe", email: prev };
  if (prev && next && prev !== next) {
    if (!isValidEmail(prev)) return { type: "upsert", email: next };
    return { type: "change", from: prev, to: next };
  }
  return { type: "upsert", email: next };
}

export function maskEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized || !normalized.includes("@")) return "";
  const [local, domain] = normalized.split("@");
  const parts = domain.split(".");
  const host = parts.shift() || "";
  const tld = parts.join(".") || "invalid";
  return `${local.slice(0, 1)}***@${host.slice(0, 1)}***.${tld}`;
}

export function summarizeKitBackfill(users = []) {
  const summary = {
    totalWithEmail: 0,
    invalidEmails: 0,
    wouldUpsert: 0,
    wouldSkip: 0,
    wouldUnsubscribe: 0,
    wantDeals: 0,
    noRecognisedSrc: 0,
    passTags: {
      "pass-ikon": 0,
      "pass-epic": 0,
      "pass-indy": 0,
      "pass-mountain-collective": 0,
      "pass-none": 0,
    },
    srcTags: {},
    sources: {},
  };

  for (const user of users) {
    const email = normalizeEmail(user?.email);
    if (!email) {
      summary.wouldSkip += 1;
      continue;
    }
    summary.totalWithEmail += 1;
    if (!isValidEmail(email)) {
      summary.invalidEmails += 1;
      summary.wouldSkip += 1;
      continue;
    }
    summary.wouldUpsert += 1;
    const profile = mapUserToKit(user);
    for (const tag of profile.tagNames) {
      if (tag.startsWith("pass-")) {
        summary.passTags[tag] = (summary.passTags[tag] || 0) + 1;
      }
      if (tag.startsWith("src-")) {
        summary.srcTags[tag] = (summary.srcTags[tag] || 0) + 1;
      }
    }
    if (!profile.tagNames.some((tag) => tag.startsWith("src-"))) {
      summary.noRecognisedSrc += 1;
    }
    const sourceKey = profile.fields.source || "(empty)";
    summary.sources[sourceKey] = (summary.sources[sourceKey] || 0) + 1;
    if (profile.wantDeals) summary.wantDeals += 1;
  }

  return summary;
}

export function formatBackfillReport(summary, { write = false } = {}) {
  const lines = [
    write ? "Kit backfill write" : "Kit backfill dry-run",
    `total with email: ${summary.totalWithEmail}`,
    `invalid emails: ${summary.invalidEmails}`,
    `would upsert: ${summary.wouldUpsert}`,
    `would skip: ${summary.wouldSkip}`,
    `would unsubscribe: ${summary.wouldUnsubscribe}`,
    `want-deals: ${summary.wantDeals}`,
    `no recognised src: ${summary.noRecognisedSrc}`,
    "pass tags:",
  ];
  for (const [tag, count] of Object.entries(summary.passTags)) {
    lines.push(`  ${tag}: ${count}`);
  }
  lines.push("src tags:");
  const srcEntries = Object.entries(summary.srcTags);
  if (!srcEntries.length) lines.push("  (none)");
  for (const [tag, count] of srcEntries) {
    lines.push(`  ${tag}: ${count}`);
  }
  lines.push("sources:");
  const sourceEntries = Object.entries(summary.sources);
  if (!sourceEntries.length) lines.push("  (none)");
  for (const [source, count] of sourceEntries) {
    lines.push(`  ${source}: ${count}`);
  }
  lines.push(
    "would unsubscribe stays 0 here: this pass only upserts current valid emails. Clearing an email unsubscribes on the live user path."
  );
  lines.push(
    "no recognised src counts valid emails left without a src-* tag. Existing rows are not assumed to be /go unless signupSource shows they were created through POST /auth/signup."
  );
  return lines.join("\n");
}
