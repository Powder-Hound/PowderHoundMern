/**
 * One-time PowAlert contact-card / 0-resort catch-up.
 *
 * Dry-run is the default. Live sending requires --live.
 * --live needs Colin's yes. Do not run it against production until that yes.
 *
 *   node scripts/welcomeSmsCatchup.js --wave=1 --dry-run --batch-size 25
 *   node scripts/welcomeSmsCatchup.js --wave=2 --dry-run --batch-size 25
 *   node scripts/welcomeSmsCatchup.js --audience=zero-resorts --dry-run --batch-size 25
 *   node scripts/welcomeSmsCatchup.js --wave=2 --live
 */

import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import { User } from "../models/users.model.js";
import { usE164Phone } from "../utils/phone.js";
import { estimateSmsSegments, isGsm7 } from "../utils/smsUtils.js";
import {
  isUnsubscribedRecipientError,
} from "../utils/smsOptOut.js";
import {
  CONTACT_CARD_FIELD,
  NUDGE_FIELD,
  WELCOME_FIELD,
  envNumber,
  followedResortCount,
  hoursBetween,
  isInternalOrTestAccount,
  isOptedOut,
  isPreviouslyFailedUnsubscribed,
  isWelcomeSmsEligible,
  phoneAlertsOn,
  timestampSet,
} from "../utils/welcomeSmsEligibility.js";
import {
  CATCHUP_CONTACT_CARD_COPY,
  EXISTING_ZERO_RESORT_COPY,
  ZERO_RESORT_NUDGE_COPY,
  vcardMediaUrl,
} from "../utils/welcomeSmsCopy.js";
import {
  DEFAULT_SMS_TIMEZONE,
  isWithinSendWindow,
  localHourMinute,
} from "../utils/smsQuietHours.js";
import {
  claimTimestamp,
  sendClaimedSms,
} from "../services/welcomeSmsService.js";
import { isRateLimitError } from "../utils/twilioPayload.js";

export const SMS_SEGMENT_COST_USD = 0.0079;
export const MMS_MESSAGE_COST_USD = 0.02;
export const DEFAULT_CATCHUP_INTERVAL_MS = 1000;
export const DEFAULT_BATCH_SIZE = 25;
export const WAVE1_MIN_HOURS = 24;
export const ZERO_RESORT_AUDIENCE = "zero-resorts";

const SKIP_REASONS = [
  "opted_out",
  "alerts_off",
  "invalid_phone",
  "previously_failed",
  "already_sent",
  "internal_or_test",
  "has_resorts",
  "wave1_missing",
  "wave1_too_recent",
  "nudge_already_sent",
];

function argValue(argv, name) {
  const prefixed = argv.find((arg) => arg.startsWith(`${name}=`));
  if (prefixed) return prefixed.slice(name.length + 1);
  const index = argv.indexOf(name);
  if (index >= 0) return argv[index + 1];
  return undefined;
}

export function parseBatchSize(raw) {
  if (raw == null || raw === "") return DEFAULT_BATCH_SIZE;
  const size = Number(raw);
  if (!Number.isInteger(size) || size < 1) return null;
  return size;
}

export function parseCatchupArgs(argv = []) {
  const waveArg = argValue(argv, "--wave");
  const wave = waveArg ? Number(waveArg) : 0;
  const audienceRaw = argValue(argv, "--audience");
  const audience = audienceRaw ? String(audienceRaw).trim() : "";
  return {
    live: argv.includes("--live"),
    dryRun: !argv.includes("--live") || argv.includes("--dry-run"),
    wave: wave === 1 || wave === 2 ? wave : 0,
    audience: audience === ZERO_RESORT_AUDIENCE ? ZERO_RESORT_AUDIENCE : audience,
    batchSize: parseBatchSize(argValue(argv, "--batch-size")),
    overrideStormWindow: argv.includes("--override-storm-window"),
    overrideQuietHours: argv.includes("--override-quiet-hours"),
  };
}

export function catchupMode({ wave = 0, audience = "" } = {}) {
  if (audience === ZERO_RESORT_AUDIENCE) return ZERO_RESORT_AUDIENCE;
  if (wave === 1 || wave === 2) return `wave-${wave}`;
  return "";
}

export function waveCopy(wave, audience = "") {
  if (audience === ZERO_RESORT_AUDIENCE) return EXISTING_ZERO_RESORT_COPY;
  return wave === 2 ? ZERO_RESORT_NUDGE_COPY : CATCHUP_CONTACT_CARD_COPY;
}

export function waveAttachesVcard(wave, audience = "") {
  return audience !== ZERO_RESORT_AUDIENCE && wave === 1;
}

export function resortlessSegment(user) {
  if (followedResortCount(user) !== 0) return "has_resorts";
  if (timestampSet(user?.[NUDGE_FIELD])) return "zero_resorts_nudge_sent";
  if (timestampSet(user?.[CONTACT_CARD_FIELD])) return "zero_resorts_contact_card_sent";
  if (timestampSet(user?.[WELCOME_FIELD])) return "zero_resorts_welcome_sent";
  return "zero_resorts_never_messaged";
}

export function chunkBatches(items, batchSize = DEFAULT_BATCH_SIZE) {
  const size = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : DEFAULT_BATCH_SIZE;
  const batches = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}

export function emptySkipCounts() {
  return Object.fromEntries(SKIP_REASONS.map((reason) => [reason, 0]));
}

export function skipReasonForCatchup(user, wave, now = new Date(), audience = "") {
  if (isInternalOrTestAccount(user)) return "internal_or_test";
  if (isPreviouslyFailedUnsubscribed(user)) return "previously_failed";
  if (isOptedOut(user)) return "opted_out";
  if (!phoneAlertsOn(user)) return "alerts_off";
  if (!usE164Phone(user?.phoneNumber)) return "invalid_phone";
  if (!isWelcomeSmsEligible(user)) return "ineligible";

  if (audience === ZERO_RESORT_AUDIENCE) {
    if (timestampSet(user?.[NUDGE_FIELD])) return "nudge_already_sent";
    if (followedResortCount(user) !== 0) return "has_resorts";
    return null;
  }

  if (wave === 1) {
    if (timestampSet(user?.[WELCOME_FIELD]) || timestampSet(user?.[CONTACT_CARD_FIELD])) {
      return "already_sent";
    }
    return null;
  }

  if (timestampSet(user?.[NUDGE_FIELD])) return "nudge_already_sent";
  if (followedResortCount(user) !== 0) return "has_resorts";
  if (!timestampSet(user?.[CONTACT_CARD_FIELD])) return "wave1_missing";
  if (hoursBetween(now, user[CONTACT_CARD_FIELD]) < WAVE1_MIN_HOURS) {
    return "wave1_too_recent";
  }
  return null;
}

export function summarizeCatchup(users, wave, now = new Date(), options = {}) {
  const audience = options.audience || "";
  const batchSize = options.batchSize || DEFAULT_BATCH_SIZE;
  const skipped = emptySkipCounts();
  const eligible = [];
  for (const user of users) {
    const reason = skipReasonForCatchup(user, wave, now, audience);
    if (reason) {
      skipped[reason] = (skipped[reason] || 0) + 1;
      continue;
    }
    eligible.push(user);
  }
  const body = waveCopy(wave, audience);
  const estimate = estimateSmsSegments(body);
  const mms = waveAttachesVcard(wave, audience);
  const perMessageCost = mms ? MMS_MESSAGE_COST_USD : estimate.segments * SMS_SEGMENT_COST_USD;
  const recipients = eligible.map((user) => ({
    id: user._id ? String(user._id) : "",
    segment: resortlessSegment(user),
    body,
  }));
  return {
    wave,
    audience,
    mode: catchupMode({ wave, audience }),
    batchSize,
    body,
    gsm7: isGsm7(body),
    attachesVcard: mms,
    eligible,
    eligibleCount: eligible.length,
    skipped,
    segmentsPerMessage: estimate.segments,
    encoding: estimate.encoding,
    characters: estimate.characters,
    totalSegments: eligible.length * estimate.segments,
    batches: chunkBatches(recipients, batchSize),
    estimatedCostUsd: Number((eligible.length * perMessageCost).toFixed(4)),
  };
}

export function formatCatchupDryRun(summary) {
  const title = summary.audience
    ? `PowAlert catch-up dry-run audience ${summary.audience}`
    : `PowAlert catch-up dry-run wave ${summary.wave}`;
  const lines = [
    title,
    `body: ${summary.body}`,
    `vcf attached: ${summary.attachesVcard ? "yes" : "no"}`,
    `batch-size: ${summary.batchSize}`,
    `eligible: ${summary.eligibleCount}`,
    `batches: ${summary.batches.length}`,
    "skipped:",
  ];
  for (const reason of SKIP_REASONS) {
    lines.push(`  ${reason}: ${summary.skipped[reason] || 0}`);
  }
  lines.push(
    `encoding: ${summary.encoding}`,
    `characters: ${summary.characters}`,
    `segments per message: ${summary.segmentsPerMessage}`,
    `total segments: ${summary.totalSegments}`,
    `estimated cost USD: ${summary.estimatedCostUsd}`
  );
  if (!summary.batches.length) {
    lines.push("batch 0/0 (0)");
    lines.push("  (none)");
  }
  summary.batches.forEach((batch, index) => {
    lines.push(`batch ${index + 1}/${summary.batches.length} (${batch.length})`);
    for (const recipient of batch) {
      lines.push(`  user=${recipient.id} segment=${recipient.segment}`);
      lines.push(`  message: ${recipient.body}`);
    }
  });
  lines.push("dry-run: no SMS or MMS sent");
  return lines.join("\n");
}

/** 7:00-8:30 AM America/Denver covers the 7:30 AM MT storm-alert cron. */
export function isStormAlertWindow(now = new Date(), timeZone = DEFAULT_SMS_TIMEZONE) {
  const { hour, minute } = localHourMinute(now, timeZone);
  const minutes = hour * 60 + minute;
  return minutes >= 7 * 60 && minutes < 8 * 60 + 30;
}

export function liveSendBlockReason(now, args) {
  if (!args.overrideStormWindow && isStormAlertWindow(now)) {
    return "storm_window";
  }
  if (!args.overrideQuietHours && !isWithinSendWindow(now, DEFAULT_SMS_TIMEZONE)) {
    return "quiet_hours";
  }
  return null;
}

export { isRateLimitError };

export async function sendWithBackoff(sendFn, {
  retries = 5,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
} = {}) {
  let delay = 1000;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await sendFn();
    } catch (error) {
      if (!isRateLimitError(error) || attempt === retries) throw error;
      log(`Twilio 429, backing off ${delay}ms`);
      await sleep(delay);
      delay *= 2;
    }
  }
  return null;
}

async function defaultSend(to, body, options) {
  const { sendTextMessage } = await import("../utils/twilioService.js");
  return sendTextMessage(to, body, options);
}

export async function runCatchupWave({
  users,
  wave,
  audience = "",
  batchSize = DEFAULT_BATCH_SIZE,
  live = false,
  now = new Date(),
  env = process.env,
  UserModel = User,
  send = defaultSend,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
} = {}) {
  const summary = summarizeCatchup(users, wave, now, { audience, batchSize });
  if (!live) {
    return { summary, sent: 0, failed: 0, dryRun: true };
  }

  const intervalMs = envNumber(env, "WELCOME_SMS_CATCHUP_INTERVAL_MS", DEFAULT_CATCHUP_INTERVAL_MS);
  const field = audience === ZERO_RESORT_AUDIENCE || wave === 2 ? NUDGE_FIELD : CONTACT_CARD_FIELD;
  const mediaUrl = waveAttachesVcard(wave, audience) ? [vcardMediaUrl(env)] : undefined;
  const label = audience === ZERO_RESORT_AUDIENCE ? `audience ${audience}` : `wave ${wave}`;
  let sent = 0;
  let failed = 0;
  let processed = 0;

  for (let batchIndex = 0; batchIndex < summary.batches.length; batchIndex += 1) {
    const batchUsers = summary.eligible.slice(
      batchIndex * summary.batchSize,
      batchIndex * summary.batchSize + summary.batches[batchIndex].length
    );
    log(`catch-up ${label} batch ${batchIndex + 1}/${summary.batches.length} size=${batchUsers.length}`);

    for (let i = 0; i < batchUsers.length; i += 1) {
      const user = batchUsers[i];
      const claimedAt = now;
      const claimed = await claimTimestamp(UserModel, user._id, field, claimedAt);
      if (!claimed) {
        failed += 1;
        processed += 1;
        continue;
      }

      const to = usE164Phone(claimed.phoneNumber || user.phoneNumber);
      const body = waveCopy(wave, audience);
      let outcome;
      try {
        outcome = await sendWithBackoff(
          () =>
            sendClaimedSms({
              UserModel,
              user: claimed,
              field,
              claimedAt,
              to,
              body,
              mediaUrl,
              send,
              now,
              log,
            }),
          { sleep, log }
        );
      } catch (error) {
        if (isUnsubscribedRecipientError(error)) {
          outcome = { ok: false, unsubscribed: true, error };
        } else {
          await UserModel.findOneAndUpdate(
            { _id: claimed._id, [field]: claimedAt },
            { $set: { [field]: null } }
          );
          outcome = { ok: false, error };
        }
      }

      if (outcome?.ok) {
        sent += 1;
        log(
          `catch-up ${label} sid=${outcome.result?.sid || ""} status=${outcome.result?.status || ""} error=${outcome.result?.errorCode || ""}`
        );
      } else {
        failed += 1;
        log(
          `catch-up ${label} failed user=${claimed._id} code=${errorCode(outcome?.error)}`
        );
      }

      processed += 1;
      if (processed < summary.eligible.length && intervalMs > 0) {
        await sleep(intervalMs);
      }
    }
  }

  return { summary, sent, failed, dryRun: false };
}

function errorCode(error) {
  return error?.code ?? error?.status ?? "";
}

export async function main(argv = process.argv.slice(2), {
  now = new Date(),
  env = process.env,
} = {}) {
  const args = parseCatchupArgs(argv);
  const mode = catchupMode(args);
  if (!mode) {
    console.error("[sms] --wave=1, --wave=2, or --audience=zero-resorts is required");
    return 1;
  }
  if (args.audience && args.audience !== ZERO_RESORT_AUDIENCE) {
    console.error("[sms] --audience must be zero-resorts");
    return 1;
  }
  if (args.wave && args.audience) {
    console.error("[sms] pass either --wave or --audience, not both");
    return 1;
  }
  if (args.batchSize == null) {
    console.error("[sms] --batch-size must be a positive integer");
    return 1;
  }
  if (args.live && argv.includes("--dry-run")) {
    console.error("[sms] pass either --live or --dry-run, not both");
    return 1;
  }

  const uri = env.MONGODB_URI;
  if (!uri) {
    console.error(
      "[sms] MONGODB_URI is not set. No database to read. This process does not have prod DB access."
    );
    return 1;
  }

  if (args.live) {
    const blocked = liveSendBlockReason(now, args);
    if (blocked === "storm_window") {
      console.error(
        "[sms] refusing --live during the 7:30 AM MT storm-alert window. Pass --override-storm-window to override."
      );
      return 1;
    }
    if (blocked === "quiet_hours") {
      console.error(
        "[sms] refusing --live outside 9 AM-7 PM America/Denver. Pass --override-quiet-hours to override."
      );
      return 1;
    }
    console.log("[sms] --live needs Colin's yes. Sending sequentially.");
  }

  await mongoose.connect(uri);
  try {
    const users = await User.find({}).lean();
    const result = await runCatchupWave({
      users,
      wave: args.wave,
      audience: args.audience === ZERO_RESORT_AUDIENCE ? args.audience : "",
      batchSize: args.batchSize,
      live: args.live,
      now,
      env,
    });
    if (!args.live) {
      console.log(formatCatchupDryRun(result.summary));
      return 0;
    }
    console.log(
      `[sms] ${mode} live sent=${result.sent} failed=${result.failed} eligible=${result.summary.eligibleCount}`
    );
    return 0;
  } finally {
    await mongoose.disconnect();
  }
}

const invoked = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (invoked) {
  main()
    .then((code) => {
      process.exitCode = code || 0;
    })
    .catch((error) => {
      console.error("[sms] catch-up failed: %s", error?.message || error);
      process.exitCode = 1;
    });
}
