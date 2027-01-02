import { digitsPhone } from "./phone.js";

/** Twilio advanced opt-out keywords. The whole message must be the keyword. */
export const SMS_OPT_OUT_KEYWORDS = Object.freeze([
  "STOP",
  "STOPALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
]);

/**
 * Twilio's standard opt-in keywords are START, UNSTOP, and YES.
 * UNSTOP and YES are included because they are standard. Flagged for review:
 * YES also matches a person replying yes to something else.
 */
export const SMS_OPT_IN_KEYWORDS = Object.freeze(["START", "UNSTOP", "YES"]);

export function normalizeSmsKeyword(body) {
  return String(body ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
}

/**
 * @param {string} body
 * @returns {{ keyword: string, action: "in" | "out" | null }}
 */
export function classifySmsKeyword(body) {
  const keyword = normalizeSmsKeyword(body);
  if (SMS_OPT_OUT_KEYWORDS.includes(keyword)) return { keyword, action: "out" };
  if (SMS_OPT_IN_KEYWORDS.includes(keyword)) return { keyword, action: "in" };
  return { keyword, action: null };
}

/**
 * Users store the E.164 digit string with no leading plus
 * (country code + national number). See createUser, which persists digitsPhone.
 * Also match a stored plus-form so a row written the other way still opts out.
 */
export function userPhoneQuery(from) {
  const digits = digitsPhone(from);
  const or = [];
  if (digits) {
    or.push({ phoneNumber: digits });
    const plus = `+${digits}`;
    if (plus !== digits) or.push({ phoneNumber: plus });
  }
  const raw = String(from ?? "").trim();
  if (raw && !or.some((item) => item.phoneNumber === raw)) {
    or.push({ phoneNumber: raw });
  }
  if (!or.length) return { _id: null };
  return or.length === 1 ? or[0] : { $or: or };
}

/** Morning SMS skips a recorded opt-out even if the phone flag is still on. */
export function shouldSendStormSms(user) {
  if (!user?.notificationsActive?.phone) return false;
  if (user?.smsOptOut?.status === "out") return false;
  return true;
}

/** Twilio: Attempt to send to unsubscribed recipient. */
export const TWILIO_UNSUBSCRIBED_ERROR = 21610;
export const TWILIO_UNSUBSCRIBED_KEYWORD = "TWILIO_21610";

export function twilioErrorCode(error) {
  const raw = error?.code ?? error?.errorCode ?? error?.ErrorCode;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function isUnsubscribedRecipientError(error) {
  return twilioErrorCode(error) === TWILIO_UNSUBSCRIBED_ERROR;
}

export function smsKeywordUpdate(action, keyword, at) {
  return {
    $set: {
      "notificationsActive.phone": action === "in",
      smsOptOut: {
        status: action,
        keyword,
        at,
      },
    },
  };
}

/** Record a Twilio 21610 so the number is never retried. */
export function smsUnsubscribedUpdate(at) {
  return smsKeywordUpdate("out", TWILIO_UNSUBSCRIBED_KEYWORD, at);
}
