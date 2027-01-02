import { digitsPhone, e164Phone, usE164Phone } from "./phone.js";
import {
  classifySmsKeyword,
  SMS_OPT_OUT_KEYWORDS,
  smsKeywordUpdate,
} from "./smsOptOut.js";

// Match formatted legacy values too. Never match by suffix across countries.
export function smsPhoneFilter(phone) {
  const digits = digitsPhone(phone);
  if (!digits || digits.length > 15) throw new Error("Invalid SMS destination");
  const us = usE164Phone(phone);
  const national = us ? us.slice(2) : digits;
  const separator = "[^0-9]*";
  const prefix = us ? "(?:1" + separator + ")?" : "";
  return {
    phoneNumber: new RegExp("^" + separator + prefix + [...national].join(separator) + separator + "$"),
  };
}

const stop = new Set([...SMS_OPT_OUT_KEYWORDS, "REVOKE", "OPTOUT"]);
const start = new Set(["START", "YES", "UNSTOP"]);

/** Main's exact keywords plus clear conversational opt-out requests. */
export function classifyConsentMessage(body, optOutType = "") {
  const text = String(body ?? "").trim().toUpperCase();
  const type = String(optOutType ?? "").trim().toUpperCase();
  const exact = classifySmsKeyword(text);
  if (exact.action === "out") return exact;

  const words = text.replace(/['’]/g, "").replace(/[^A-Z0-9]+/g, " ").trim()
    .replace(/\bOPT OUT\b/g, "OPTOUT").replace(/\bSTOP ALL\b/g, "STOPALL")
    .split(" ");
  for (const [i, word] of words.entries()) {
    if (!stop.has(word)) continue;
    const before = words.slice(Math.max(0, i - 7), i).join(" ");
    if (/\b(?:DONT|NOT|NEVER|NO NEED TO)(?: PLEASE| EVER| WANT| NEED| YOU| TO)*$/.test(before)) continue;
    const request = /\b(?:PLEASE|PLS|YES|START|UNSTOP|TO|YOU|JUST|NOW)$/.test(before);
    const stopTexts = (word === "STOP" || word === "STOPALL")
      && /^(?:TEXTING|SENDING|MESSAGING|TEXTS|ALERTS)$/.test(words[i + 1]);
    const mixedCommand = start.has(words[0]) || type === "START";
    if (!i || request || mixedCommand || stopTexts || word === "UNSUBSCRIBE" || word === "OPTOUT") {
      return { keyword: word, action: "out" };
    }
  }
  if (stop.has(type)) return { keyword: type, action: "out" };
  if (type === "HELP") return { keyword: "HELP", action: "help" };
  if (type === "START") return { keyword: "START", action: "in" };
  if (type) return { keyword: "", action: null };

  const command = text.replace(/[.!?,]+$/, "").replace(/\s+/g, " ");
  if (start.has(command)) return { keyword: command, action: "in" };
  if (["HELP", "INFO"].includes(words[0])) return { keyword: words[0], action: "help" };
  return { keyword: exact.keyword, action: null };
}

export async function persistPhoneOptOut(blocks, phone, { keyword, at = new Date(), carrier = false } = {}) {
  const id = e164Phone(phone);
  if (!id || digitsPhone(phone).length > 15) throw new Error("Invalid SMS destination");
  const audit = {
    smsOptedOutAt: at,
    smsOptOutSource: carrier ? "twilio_21610" : "twilio_webhook",
    ...(carrier ? { smsOptOutErrorCode: 21610 } : { smsOptOutKeyword: keyword }),
  };
  // A late carrier error must never replace the original opt-out audit.
  const update = carrier
    ? { $setOnInsert: audit }
    : { $set: audit, $unset: { smsOptOutErrorCode: 1 } };
  try {
    await blocks.updateOne({ _id: id }, update, { upsert: true });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    if (carrier) {
      await blocks.updateOne({ _id: id }, update, { upsert: false });
    } else {
      await blocks.updateOne({ _id: id }, update, { upsert: true });
    }
  }
}

export async function recordCarrierOptOut(users, blocks, phone, at = new Date()) {
  await persistPhoneOptOut(blocks, phone, { at, carrier: true });
  await users.updateMany(
    { ...smsPhoneFilter(phone), "smsOptOut.status": { $ne: "out" } },
    smsKeywordUpdate("out", "TWILIO_21610", at)
  );
}
