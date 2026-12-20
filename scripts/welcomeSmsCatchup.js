/**
 * One-time PowAlert contact-card / 0-resort catch-up.
 *
 * Dry-run is the default. Live sending requires --live.
 * --live needs Colin's yes. Do not run it against production until that yes.
 *
 *   node scripts/welcomeSmsCatchup.js --wave=1
 *   node scripts/welcomeSmsCatchup.js --wave=1 --dry-run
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
  maskPhone,
  phoneAlertsOn,
  timestampSet,
} from "../utils/welcomeSmsEligibility.js";
import {
  CATCHUP_CONTACT_CARD_COPY,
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
export const WAVE1_MIN_HOURS = 24;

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

export function parseCatchupArgs(argv = []) {
  const waveArg = argv.find((arg) => arg.startsWith("--wave="));
  const wave = waveArg ? Number(waveArg.slice("--wave=".length)) : 0;
  return {
    live: argv.includes("--live"),
    dryRun: !argv.includes("--live") || argv.includes("--dry-run"),
    wave: wave === 1 || wave === 2 ? wave : 0,
    overrideStormWindow: argv.includes("--override-storm-window"),
    overrideQuietHours: argv.includes("--override-quiet-hours"),
  };
}

export function waveCopy(wave) {
  return wave === 2 ? ZERO_RESORT_NUDGE_COPY : CATCHUP_CONTACT_CARD_COPY;
}

export function waveAttachesVcard(wave) {
  return wave === 1;
}

export function emptySkipCounts() {
  return Object.fromEntries(SKIP_REASONS.map((reason) => [reason, 0]));
}

export function skipReasonForCatchup(user, wave, now = new Date()) {
  if (isInternalOrTestAccount(user)) return "internal_or_test";
  if (isPreviouslyFailedUnsubscribed(user)) return "previously_failed";
  if (isOptedOut(user)) return "opted_out";
  if (!phoneAlertsOn(user)) return "alerts_off";
  if (!usE164Phone(user?.phoneNumber)) return "invalid_phone";
  if (!isWelcomeSmsEligible(user)) return "ineligible";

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

export function summarizeCatchup(users, wave, now = new Date()) {
  const skipped = emptySkipCounts();
  const eligible = [];
  for (const user of users) {
    const reason = skipReasonForCatchup(user, wave, now);
    if (reason) {
      skipped[reason] = (skipped[reason] || 0) + 1;
      continue;
    }
    eligible.push(user);
  }
  const body = waveCopy(wave);
  const estimate = estimateSmsSegments(body);
  const mms = waveAttachesVcard(wave);
  const perMessageCost = mms ? MMS_MESSAGE_COST_USD : estimate.segments * SMS_SEGMENT_COST_USD;
  return {
    wave,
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
    samples: eligible.slice(0, 5).map((user) => ({
      id: user._id ? String(user._id) : "",
      phone: maskPhone(user.phoneNumber),
    })),
    estimatedCostUsd: Number((eligible.length * perMessageCost).toFixed(4)),
  };
}

export function formatCatchupDryRun(summary) {
  const lines = [
    `PowAlert catch-up dry-run wave ${summary.wave}`,
    `body: ${summary.body}`,
    `vcf attached: ${summary.attachesVcard ? "yes" : "no"}`,
    `eligible: ${summary.eligibleCount}`,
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
    `estimated cost USD: ${summary.estimatedCostUsd}`,
    "sample recipients:"
  );
  if (!summary.samples.length) lines.push("  (none)");
  for (const sample of summary.samples) {
    lines.push(`  ${sample.phone}`);
  }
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
  live = false,
  now = new Date(),
  env = process.env,
  UserModel = User,
  send = defaultSend,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
} = {}) {
  const summary = summarizeCatchup(users, wave, now);
  if (!live) {
    return { summary, sent: 0, failed: 0, dryRun: true };
  }

  const intervalMs = envNumber(env, "WELCOME_SMS_CATCHUP_INTERVAL_MS", DEFAULT_CATCHUP_INTERVAL_MS);
  const field = wave === 1 ? CONTACT_CARD_FIELD : NUDGE_FIELD;
  const mediaUrl = wave === 1 ? [vcardMediaUrl(env)] : undefined;
  let sent = 0;
  let failed = 0;

  for (let i = 0; i < summary.eligible.length; i += 1) {
    const user = summary.eligible[i];
    const claimedAt = now;
    const claimed = await claimTimestamp(UserModel, user._id, field, claimedAt);
    if (!claimed) {
      failed += 1;
      continue;
    }

    const to = usE164Phone(claimed.phoneNumber || user.phoneNumber);
    const body = waveCopy(wave);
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
        `catch-up wave ${wave} sid=${outcome.result?.sid || ""} status=${outcome.result?.status || ""} error=${outcome.result?.errorCode || ""}`
      );
    } else {
      failed += 1;
      log(
        `catch-up wave ${wave} failed user=${claimed._id} code=${errorCode(outcome?.error)}`
      );
    }

    if (i < summary.eligible.length - 1 && intervalMs > 0) {
      await sleep(intervalMs);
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
  if (args.wave !== 1 && args.wave !== 2) {
    console.error("[sms] --wave=1 or --wave=2 is required");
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
      live: args.live,
      now,
      env,
    });
    if (!args.live) {
      console.log(formatCatchupDryRun(result.summary));
      return 0;
    }
    console.log(
      `[sms] wave ${args.wave} live sent=${result.sent} failed=${result.failed} eligible=${result.summary.eligibleCount}`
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
