/**
 * Fail-soft PowAlert → Kit sync.
 * Runs after the HTTP response. Kit errors never reject the caller.
 * KIT_WELCOME_SEQUENCE_ENABLED defaults off: no /sequences request is made.
 */

import mongoose from "mongoose";
import { isValidEmail, normalizeEmail } from "../utils/email.js";
import {
  KIT_TAG_IDS,
  MANAGED_REMOVABLE_TAGS,
  mapUserToKit,
  maskEmail,
  planKitAction,
} from "../utils/kitProfile.js";
import { createKitClient } from "./kitClient.js";

const DEFAULT_BACKOFF_MS = [250, 1000, 2000];
const DURABLE_ATTEMPT_CAP = 5;

export function welcomeSequenceEnabled(env = process.env) {
  return String(env.KIT_WELCOME_SEQUENCE_ENABLED ?? "").trim().toLowerCase() === "true";
}

export function welcomeSequenceId(env = process.env) {
  const raw = String(env.KIT_WELCOME_SEQUENCE_ID ?? "").trim();
  return raw || "3002500";
}

export function userSnapshot(user) {
  if (!user) return null;
  const plain = typeof user.toObject === "function" ? user.toObject() : { ...user };
  if (plain._id != null) plain._id = String(plain._id);
  return plain;
}

function apiKey() {
  return String(process.env.KIT_API_KEY ?? "").trim();
}

function safeError(error) {
  const key = apiKey();
  let message = error?.timeout
    ? "Kit request timed out"
    : String(error?.message || "Kit request failed");
  if (key && message.includes(key)) message = message.split(key).join("[redacted]");
  return message.slice(0, 300);
}

async function defaultLoadResortNames(ids) {
  const usable = ids.filter((id) => /^[a-fA-F0-9]{24}$/.test(String(id)));
  if (!usable.length || mongoose.connection.readyState !== 1) return new Map();
  const { Resort } = await import("../models/resorts.model.js");
  const rows = await Resort.find({ _id: { $in: usable } })
    .select("resortName name")
    .lean();
  const map = new Map();
  for (const row of rows) {
    const label = String(row.resortName || row.name || "").trim();
    if (label) map.set(String(row._id), label);
  }
  return map;
}

async function defaultLoadUser(id) {
  if (!id || mongoose.connection.readyState !== 1) return null;
  const { User } = await import("../models/users.model.js");
  return User.findById(id).lean();
}

function tagIdFor(name, remoteNames) {
  if (Object.prototype.hasOwnProperty.call(KIT_TAG_IDS, name)) {
    return KIT_TAG_IDS[name];
  }
  const remote = remoteNames?.get(String(name).toLowerCase());
  return remote || 0;
}

async function applyTags(client, subscriberId, tagNames) {
  const remoteNames = await client.listTagsByName();
  const desired = new Set();
  for (const name of tagNames) {
    const id = tagIdFor(name, remoteNames);
    if (!id) {
      throw new Error(`Kit tag id unresolved: ${name}`);
    }
    desired.add(id);
  }
  const removable = new Set();
  for (const name of MANAGED_REMOVABLE_TAGS) {
    const id = tagIdFor(name, remoteNames);
    if (id) removable.add(id);
  }
  const current = await client.listSubscriberTagIds(subscriberId);
  for (const id of desired) {
    if (!current.has(id)) await client.tagSubscriber(id, subscriberId);
  }
  for (const id of current) {
    if (removable.has(id) && !desired.has(id)) {
      await client.removeTagFromSubscriber(id, subscriberId);
    }
  }
}

async function resolveUser(event, options) {
  if (event.deleted) return event.user || { email: "" };
  if (typeof options.loadUser === "function" && event.userId) {
    const loaded = await options.loadUser(event.userId);
    if (loaded) return loaded;
  } else if (event.userId && options.loadUser !== null && mongoose.connection.readyState === 1) {
    const loaded = await defaultLoadUser(event.userId);
    if (loaded) return loaded;
  }
  return event.user || {};
}

async function perform(event, options) {
  const user = await resolveUser(event, options);
  const plan = planKitAction({
    previousEmail: event.previousEmail,
    user: event.deleted ? { ...user, email: "" } : user,
  });
  if (plan.type === "noop" || plan.type === "skip") return { ok: true, plan };

  const client =
    options.client ||
    createKitClient({
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      minIntervalMs: options.minIntervalMs,
    });

  const loadNames = options.loadResortNames || defaultLoadResortNames;
  let names = new Map();
  try {
    const ids = [];
    for (const resort of user?.resortPreference?.resorts || []) {
      if (resort && typeof resort === "object" && (resort.resortName || resort.name)) {
        continue;
      }
      const id =
        resort && typeof resort === "object"
          ? String(resort._id || resort.toHexString?.() || "")
          : String(resort || "");
      if (id) ids.push(id);
    }
    if (ids.length) names = (await loadNames(ids)) || new Map();
  } catch (error) {
    console.error("[kit] resort lookup failed: %s", safeError(error));
  }

  const profile = mapUserToKit(user, names);

  if (plan.type === "unsubscribe") {
    if (!isValidEmail(plan.email)) return { ok: true, plan, skipped: "invalid" };
    const existing = await client.findSubscriberByEmail(plan.email);
    if (!existing?.id) return { ok: true, plan, missing: true };
    await client.removeTagFromSubscriber(KIT_TAG_IDS["want-deals"], existing.id);
    await client.unsubscribeSubscriber(existing.id);
    return { ok: true, plan, subscriberId: existing.id };
  }

  const payload = {
    email: plan.type === "change" ? plan.to : plan.email,
    firstName: profile.firstName,
    fields: profile.fields,
  };

  let subscriber = null;
  if (plan.type === "change") {
    const existing = await client.findSubscriberByEmail(plan.from);
    if (existing?.id) {
      try {
        subscriber = await client.updateSubscriber(existing.id, payload);
      } catch (error) {
        if (error?.status !== 422 && error?.status !== 404) throw error;
        if (error.status === 422) await client.unsubscribeSubscriber(existing.id);
        subscriber = null;
      }
    }
  }

  if (!subscriber?.id) {
    subscriber = await client.upsertSubscriber(payload);
  }
  if (!subscriber?.id) {
    throw new Error("Kit subscriber response missing id");
  }

  await applyTags(client, subscriber.id, profile.tagNames);

  if (welcomeSequenceEnabled()) {
    await client.enrollSequence(welcomeSequenceId(), subscriber.id);
  }

  return { ok: true, plan, subscriberId: subscriber.id };
}

async function persistJob(job, options) {
  console.error(
    "[kit] retryable %s",
    JSON.stringify({
      userId: job.userId,
      action: job.action,
      email: maskEmail(job.email),
      previousEmail: maskEmail(job.previousEmail),
      error: job.lastError,
      attempts: job.attempts,
    })
  );
  if (typeof options.saveJob === "function") {
    await options.saveJob(job);
    return;
  }
  if (mongoose.connection.readyState !== 1) return;
  try {
    const { KitSyncJob } = await import("../models/kitSyncJob.model.js");
    await KitSyncJob.create(job);
    armJobDrain(options);
  } catch (error) {
    console.error("[kit] could not persist retry: %s", safeError(error));
  }
}

let drainTimer = null;

function armJobDrain(options) {
  if (drainTimer) return;
  drainTimer = setTimeout(() => {
    drainTimer = null;
    replayPendingKitJobs({ limit: 5, ...options }).catch((error) => {
      console.error("[kit] replay failed: %s", safeError(error));
    });
  }, 60_000);
  drainTimer.unref?.();
}

export async function syncUserToKit(event = {}, options = {}) {
  const snapshot = event.deleted
    ? { ...(event.user || {}), email: "" }
    : event.user || {};
  const initialPlan = planKitAction({
    previousEmail: event.previousEmail,
    user: snapshot,
  });
  if (initialPlan.type === "noop" || initialPlan.type === "skip") {
    return { ok: true, plan: initialPlan };
  }
  if (!apiKey()) {
    console.info("[kit] KIT_API_KEY unset; subscriber sync skipped");
    return { ok: true, skipped: "no-key", plan: initialPlan };
  }

  const maxAttempts = options.maxAttempts ?? 3;
  const backoff = options.backoffMs || DEFAULT_BACKOFF_MS;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await perform(event, options);
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        const delay = backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0;
        if (delay) await sleep(delay);
      }
    }
  }

  const user = event.user || {};
  const plan = planKitAction({
    previousEmail: event.previousEmail,
    user: event.deleted ? { ...user, email: "" } : user,
  });
  const result = { ok: false, error: safeError(lastError), plan };
  if (options.recordFailure === false) return result;

  await persistJob(
    {
      userId: String(event.userId || user._id || ""),
      action: plan.type,
      email: plan.to || plan.email || normalizeEmail(user.email),
      previousEmail: plan.from || (plan.type === "unsubscribe" ? plan.email : normalizeEmail(event.previousEmail)),
      deleted: Boolean(event.deleted),
      attempts: 0,
      status: "pending",
      lastError: result.error,
      nextAttemptAt: new Date(Date.now() + 60_000),
    },
    options
  );
  return result;
}

export function scheduleKitSync(event, options) {
  setImmediate(() => {
    syncUserToKit(event, options).catch((error) => {
      console.error("[kit] sync crashed: %s", safeError(error));
    });
  });
  return Promise.resolve({ scheduled: true });
}

export const kitHooks = {
  schedule: scheduleKitSync,
};

export function queueKitSync(user, previousEmail, { deleted = false } = {}) {
  try {
    const snapshot = userSnapshot(user);
    kitHooks.schedule({
      user: deleted ? { ...snapshot, email: "" } : snapshot,
      previousEmail: normalizeEmail(previousEmail),
      userId: snapshot?._id ? String(snapshot._id) : "",
      deleted,
    });
  } catch (error) {
    console.error("[kit] schedule failed: %s", safeError(error));
  }
}

export async function replayPendingKitJobs({ limit = 5, ...options } = {}) {
  if (mongoose.connection.readyState !== 1) return { replayed: 0 };
  const { KitSyncJob } = await import("../models/kitSyncJob.model.js");
  const due = await KitSyncJob.find({
    status: "pending",
    nextAttemptAt: { $lte: new Date() },
  })
    .sort({ nextAttemptAt: 1 })
    .limit(limit);

  let replayed = 0;
  for (const job of due) {
    const event = {
      userId: job.userId,
      previousEmail: job.previousEmail || "",
      deleted: Boolean(job.deleted) || job.action === "unsubscribe",
      user: { email: job.deleted || job.action === "unsubscribe" ? "" : job.email },
    };
    const result = await syncUserToKit(event, {
      ...options,
      recordFailure: false,
      loadUser: options.loadUser || defaultLoadUser,
    });
    if (result.ok && !result.skipped) {
      job.status = "done";
      job.lastError = "";
    } else if (result.skipped === "no-key") {
      return { replayed };
    } else {
      job.attempts += 1;
      job.lastError = result.error || "";
      job.nextAttemptAt = new Date(Date.now() + 5 * 60_000);
      if (job.attempts >= DURABLE_ATTEMPT_CAP) job.status = "dead";
    }
    await job.save();
    replayed += 1;
  }
  return { replayed };
}
