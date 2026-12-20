import { digitsPhone, usE164Phone } from "./phone.js";
import { shouldSendStormSms } from "./smsOptOut.js";
import { parseAdminPhoneAllowlist } from "./adminCrm.js";

export const WELCOME_FIELD = "welcome_vcard_sent_at";
export const NUDGE_FIELD = "zero_resort_nudge_sent_at";
export const CONTACT_CARD_FIELD = "contact_card_sent_at";

export function followedResortCount(user) {
  const resorts = user?.resortPreference?.resorts;
  if (!Array.isArray(resorts)) return 0;
  return resorts.filter((id) => id != null && id !== "").length;
}

export function timestampSet(value) {
  if (value == null || value === "") return false;
  const date = value instanceof Date ? value : new Date(value);
  return !Number.isNaN(date.getTime());
}

export function phoneAlertsOn(user) {
  return user?.notificationsActive?.phone === true;
}

/**
 * Strict SMS eligibility for welcome, nudge, and catch-up:
 * phone alerts on, no recorded opt-out, valid US E.164.
 */
export function isWelcomeSmsEligible(user) {
  if (!phoneAlertsOn(user)) return false;
  if (!shouldSendStormSms(user)) return false;
  return Boolean(usE164Phone(user?.phoneNumber));
}

export function isOptedOut(user) {
  return user?.smsOptOut?.status === "out";
}

export function isPreviouslyFailedUnsubscribed(user) {
  return (
    user?.smsOptOut?.status === "out" &&
    String(user?.smsOptOut?.keyword || "") === "TWILIO_21610"
  );
}

export function isInternalOrTestAccount(
  user,
  { allowlist = parseAdminPhoneAllowlist() } = {}
) {
  if (user?.permissions === "admin") return true;
  const digits = digitsPhone(user?.phoneNumber);
  if (digits && allowlist?.has(digits)) return true;
  const email = String(user?.email || "").trim().toLowerCase();
  if (email.endsWith("@example.com") || email.endsWith("@powalert.test")) {
    return true;
  }
  return false;
}

export function maskPhone(phone) {
  const e164 = usE164Phone(phone);
  if (!e164) return "";
  return `+1******${e164.slice(-4)}`;
}

export function hoursBetween(later, earlier) {
  const a = later instanceof Date ? later : new Date(later);
  const b = earlier instanceof Date ? earlier : new Date(earlier);
  return (a.getTime() - b.getTime()) / (60 * 60 * 1000);
}

export function minutesBetween(later, earlier) {
  return hoursBetween(later, earlier) * 60;
}

export function envNumber(env, name, fallback) {
  const raw = env?.[name];
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function welcomeDelayMinutes(env = process.env) {
  return envNumber(env, "WELCOME_SMS_DELAY_MINUTES", 5);
}

export function welcomeMaxAgeHours(env = process.env) {
  return envNumber(env, "WELCOME_SMS_MAX_AGE_HOURS", 24);
}

export function nudgeMinAgeHours(env = process.env) {
  return envNumber(env, "WELCOME_NUDGE_MIN_AGE_HOURS", 24);
}

/**
 * Flow 1 window: createdAt is old enough for the short delay, and still
 * inside the upper age cutoff so enabling the cron never blasts history.
 */
export function isWithinWelcomeAgeWindow(user, now, env = process.env) {
  if (!user?.createdAt) return false;
  const ageMinutes = minutesBetween(now, user.createdAt);
  if (ageMinutes < welcomeDelayMinutes(env)) return false;
  if (ageMinutes > welcomeMaxAgeHours(env) * 60) return false;
  return true;
}

export function skipReasonForWelcome(user, now, env = process.env) {
  if (isInternalOrTestAccount(user)) return "internal_or_test";
  if (isPreviouslyFailedUnsubscribed(user)) return "previously_failed";
  if (isOptedOut(user)) return "opted_out";
  if (!phoneAlertsOn(user)) return "alerts_off";
  if (!usE164Phone(user?.phoneNumber)) return "invalid_phone";
  if (!isWelcomeSmsEligible(user)) return "ineligible";
  if (timestampSet(user?.[WELCOME_FIELD]) || timestampSet(user?.[CONTACT_CARD_FIELD])) {
    return "already_sent";
  }
  if (!isWithinWelcomeAgeWindow(user, now, env)) return "outside_age_window";
  return null;
}

export function skipReasonForNudge(user, now, env = process.env) {
  if (isInternalOrTestAccount(user)) return "internal_or_test";
  if (isPreviouslyFailedUnsubscribed(user)) return "previously_failed";
  if (isOptedOut(user)) return "opted_out";
  if (!phoneAlertsOn(user)) return "alerts_off";
  if (!usE164Phone(user?.phoneNumber)) return "invalid_phone";
  if (!isWelcomeSmsEligible(user)) return "ineligible";
  if (!timestampSet(user?.[WELCOME_FIELD])) return "welcome_not_sent";
  if (timestampSet(user?.[NUDGE_FIELD])) return "already_sent";
  if (followedResortCount(user) !== 0) return "has_resorts";
  if (!user?.createdAt || hoursBetween(now, user.createdAt) < nudgeMinAgeHours(env)) {
    return "too_soon";
  }
  return null;
}
