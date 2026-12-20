/**
 * Welcome-nudge quiet hours: 9 AM inclusive to 7 PM exclusive in the user's
 * local time when a timezone or US zip is known, otherwise America/Denver.
 */

export const DEFAULT_SMS_TIMEZONE = "America/Denver";
export const QUIET_HOURS_START = 9;
export const QUIET_HOURS_END = 19;

/** Coarse US zip3 ranges. Unknown zips fall back to America/Denver. */
const ZIP3_TIMEZONES = [
  [10, 27, "America/New_York"],
  [28, 29, "America/New_York"],
  [30, 89, "America/New_York"],
  [90, 99, "America/Puerto_Rico"],
  [100, 149, "America/New_York"],
  [150, 196, "America/New_York"],
  [197, 199, "America/New_York"],
  [200, 268, "America/New_York"],
  [270, 289, "America/New_York"],
  [290, 299, "America/New_York"],
  [300, 319, "America/New_York"],
  [320, 349, "America/New_York"],
  [350, 369, "America/Chicago"],
  [370, 385, "America/Chicago"],
  [386, 397, "America/Chicago"],
  [398, 399, "America/New_York"],
  [400, 427, "America/New_York"],
  [430, 459, "America/New_York"],
  [460, 479, "America/Indiana/Indianapolis"],
  [480, 499, "America/Detroit"],
  [500, 528, "America/Chicago"],
  [530, 549, "America/Chicago"],
  [550, 567, "America/Chicago"],
  [570, 577, "America/Chicago"],
  [580, 588, "America/Chicago"],
  [590, 599, "America/Denver"],
  [600, 629, "America/Chicago"],
  [630, 658, "America/Chicago"],
  [660, 679, "America/Chicago"],
  [680, 693, "America/Chicago"],
  [700, 714, "America/Chicago"],
  [716, 729, "America/Chicago"],
  [730, 749, "America/Chicago"],
  [750, 799, "America/Chicago"],
  [800, 816, "America/Denver"],
  [820, 831, "America/Denver"],
  [832, 838, "America/Denver"],
  [840, 847, "America/Denver"],
  [850, 865, "America/Phoenix"],
  [870, 884, "America/Denver"],
  [889, 898, "America/Los_Angeles"],
  [900, 961, "America/Los_Angeles"],
  [967, 968, "Pacific/Honolulu"],
  [970, 979, "America/Los_Angeles"],
  [980, 994, "America/Los_Angeles"],
  [995, 999, "America/Anchorage"],
];

export function isValidTimeZone(timeZone) {
  const zone = String(timeZone || "").trim();
  if (!zone) return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: zone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function timezoneFromZip(zipCode) {
  const digits = String(zipCode ?? "").replace(/\D/g, "");
  if (digits.length < 3) return "";
  const zip3 = Number(digits.slice(0, 3));
  if (!Number.isFinite(zip3)) return "";
  for (const [start, end, zone] of ZIP3_TIMEZONES) {
    if (zip3 >= start && zip3 <= end) return zone;
  }
  return "";
}

export function timezoneForUser(user) {
  const explicit = String(user?.timezone || "").trim();
  if (isValidTimeZone(explicit)) return explicit;
  return timezoneFromZip(user?.zipCode) || DEFAULT_SMS_TIMEZONE;
}

export function localHourMinute(now, timeZone = DEFAULT_SMS_TIMEZONE) {
  const zone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_SMS_TIMEZONE;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(now instanceof Date ? now : new Date(now));
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  return { hour, minute };
}

/** 9:00 AM through 6:59 PM local. 7:00 PM is outside the window. */
export function isWithinSendWindow(now, timeZone = DEFAULT_SMS_TIMEZONE) {
  const { hour } = localHourMinute(now, timeZone);
  return hour >= QUIET_HOURS_START && hour < QUIET_HOURS_END;
}

export function isWithinUserSendWindow(user, now = new Date()) {
  return isWithinSendWindow(now, timezoneForUser(user));
}
