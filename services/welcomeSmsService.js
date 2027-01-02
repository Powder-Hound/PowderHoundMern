import { User } from "../models/users.model.js";
import { usE164Phone } from "../utils/phone.js";
import {
  isUnsubscribedRecipientError,
  smsUnsubscribedUpdate,
} from "../utils/smsOptOut.js";
import { isRateLimitError } from "../utils/twilioPayload.js";
import {
  CONTACT_CARD_FIELD,
  NUDGE_FIELD,
  WELCOME_FIELD,
  followedResortCount,
  isWelcomeSmsEligible,
  isWithinWelcomeAgeWindow,
  skipReasonForNudge,
  skipReasonForWelcome,
  timestampSet,
  welcomeDelayMinutes,
  welcomeMaxAgeHours,
} from "../utils/welcomeSmsEligibility.js";
import { isWithinUserSendWindow } from "../utils/smsQuietHours.js";
import {
  ZERO_RESORT_NUDGE_COPY,
  vcardMediaUrl,
  welcomeVcardCopy,
} from "../utils/welcomeSmsCopy.js";

const UNSET_TIMESTAMP = {
  $or: [{ [WELCOME_FIELD]: null }, { [WELCOME_FIELD]: { $exists: false } }],
};

function unsetField(field) {
  return { $or: [{ [field]: null }, { [field]: { $exists: false } }] };
}

async function defaultSend(to, body, options) {
  const { sendTextMessage } = await import("../utils/twilioService.js");
  return sendTextMessage(to, body, options);
}

export async function claimTimestamp(UserModel, userId, field, at) {
  return UserModel.findOneAndUpdate(
    {
      _id: userId,
      ...unsetField(field),
      "notificationsActive.phone": true,
    },
    { $set: { [field]: at } },
    { new: true }
  );
}

export async function clearTimestampClaim(UserModel, userId, field, claimedAt) {
  return UserModel.findOneAndUpdate(
    { _id: userId, [field]: claimedAt },
    { $set: { [field]: null } },
    { new: true }
  );
}

export async function recordUnsubscribed(UserModel, userId, at) {
  return UserModel.updateOne(
    { _id: userId, "smsOptOut.status": { $ne: "out" } },
    smsUnsubscribedUpdate(at)
  );
}

/**
 * Send one claimed message. On 21610, keep the claim and record opt-out.
 * On any other rejection, clear the claim so a later run can retry.
 */
export async function sendClaimedSms({
  UserModel,
  user,
  field,
  claimedAt,
  to,
  body,
  mediaUrl,
  send,
  now,
  log = console.log,
}) {
  try {
    const result = await send(to, body, mediaUrl ? { mediaUrl } : {});
    if (result?.skipped) {
      return { ok: false, unsubscribed: true, skipped: true, result };
    }
    return { ok: true, result };
  } catch (error) {
    if (isRateLimitError(error)) {
      throw error;
    }
    if (isUnsubscribedRecipientError(error)) {
      await recordUnsubscribed(UserModel, user._id, now);
      log(`SMS 21610 opt-out recorded for user ${user._id}`);
      return { ok: false, unsubscribed: true, error };
    }
    await clearTimestampClaim(UserModel, user._id, field, claimedAt);
    log(`SMS send failed for user ${user._id}: ${error?.message || error}`);
    return { ok: false, unsubscribed: false, error };
  }
}

function welcomeQuery(now, env) {
  const delayMs = welcomeDelayMinutes(env) * 60 * 1000;
  const maxAgeMs = welcomeMaxAgeHours(env) * 60 * 60 * 1000;
  return {
    createdAt: {
      $lte: new Date(now.getTime() - delayMs),
      $gte: new Date(now.getTime() - maxAgeMs),
    },
    "notificationsActive.phone": true,
    ...UNSET_TIMESTAMP,
  };
}

export async function runWelcomeVcardJob({
  now = new Date(),
  env = process.env,
  UserModel = User,
  send = defaultSend,
  log = console.log,
} = {}) {
  const users = await UserModel.find(welcomeQuery(now, env));
  const summary = { considered: users.length, sent: 0, skipped: 0, failed: 0 };

  for (const user of users) {
    const skip = skipReasonForWelcome(user, now, env);
    if (skip) {
      summary.skipped += 1;
      continue;
    }
    if (!isWelcomeSmsEligible(user) || !isWithinWelcomeAgeWindow(user, now, env)) {
      summary.skipped += 1;
      continue;
    }

    const claimedAt = now;
    const claimed = await claimTimestamp(UserModel, user._id, WELCOME_FIELD, claimedAt);
    if (!claimed) {
      summary.skipped += 1;
      continue;
    }

    const to = usE164Phone(claimed.phoneNumber || user.phoneNumber);
    const body = welcomeVcardCopy(followedResortCount(claimed));
    const mediaUrl = [vcardMediaUrl(env)];
    const outcome = await sendClaimedSms({
      UserModel,
      user: claimed,
      field: WELCOME_FIELD,
      claimedAt,
      to,
      body,
      mediaUrl,
      send,
      now,
      log,
    });
    if (outcome.ok) summary.sent += 1;
    else summary.failed += 1;
  }

  log(
    `Welcome MMS job considered=${summary.considered} sent=${summary.sent} skipped=${summary.skipped} failed=${summary.failed}`
  );
  return summary;
}

function nudgeQuery() {
  return {
    "notificationsActive.phone": true,
    [WELCOME_FIELD]: { $ne: null },
    $or: [{ [NUDGE_FIELD]: null }, { [NUDGE_FIELD]: { $exists: false } }],
  };
}

export async function runZeroResortNudgeJob({
  now = new Date(),
  env = process.env,
  UserModel = User,
  send = defaultSend,
  log = console.log,
} = {}) {
  const users = await UserModel.find(nudgeQuery());
  const summary = { considered: users.length, sent: 0, skipped: 0, failed: 0 };

  for (const user of users) {
    const skip = skipReasonForNudge(user, now, env);
    if (skip) {
      summary.skipped += 1;
      continue;
    }
    if (!isWithinUserSendWindow(user, now)) {
      summary.skipped += 1;
      continue;
    }

    const claimedAt = now;
    const claimed = await claimTimestamp(UserModel, user._id, NUDGE_FIELD, claimedAt);
    if (!claimed) {
      summary.skipped += 1;
      continue;
    }

    if (followedResortCount(claimed) !== 0 || !timestampSet(claimed[WELCOME_FIELD])) {
      await clearTimestampClaim(UserModel, claimed._id, NUDGE_FIELD, claimedAt);
      summary.skipped += 1;
      continue;
    }

    const to = usE164Phone(claimed.phoneNumber || user.phoneNumber);
    const outcome = await sendClaimedSms({
      UserModel,
      user: claimed,
      field: NUDGE_FIELD,
      claimedAt,
      to,
      body: ZERO_RESORT_NUDGE_COPY,
      send,
      now,
      log,
    });
    if (outcome.ok) summary.sent += 1;
    else summary.failed += 1;
  }

  log(
    `0-resort nudge job considered=${summary.considered} sent=${summary.sent} skipped=${summary.skipped} failed=${summary.failed}`
  );
  return summary;
}

export { CONTACT_CARD_FIELD, NUDGE_FIELD, WELCOME_FIELD };
