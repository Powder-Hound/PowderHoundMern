import twilio from "twilio";
import { SmsSuppression } from "../models/smsSuppression.model.js";
import { User } from "../models/users.model.js";
import { digitsPhone } from "../utils/phone.js";
import { recordOptOut, recordOptIn } from "../utils/smsConsent.js";

const stop = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]);
const start = new Set(["START", "YES", "UNSTOP"]);

function consentKeyword(body, type) {
  const text = body.trim().toUpperCase();
  const words = text.replace(/['’]/g, "").replace(/[^A-Z0-9]+/g, " ").trim()
    .replace(/\bOPT OUT\b/g, "OPTOUT").replace(/\bSTOP ALL\b/g, "STOPALL")
    .split(" ");

  // Recognize commands and conversational requests without treating every
  // mention of a keyword (such as "when does the storm end?") as a request.
  for (const [i, word] of words.entries()) {
    if (!stop.has(word)) continue;
    const before = words.slice(Math.max(0, i - 7), i).join(" ");
    if (/\b(?:DONT|NOT|NEVER|NO NEED TO)(?: PLEASE| EVER| WANT| NEED| YOU| TO)*$/.test(before)) continue;
    const request = /\b(?:PLEASE|PLS|YES|START|UNSTOP|TO|YOU|JUST|NOW)$/.test(before);
    const stopTexts = (word === "STOP" || word === "STOPALL")
      && /^(?:TEXTING|SENDING|MESSAGING|TEXTS|ALERTS)$/.test(words[i + 1]);
    const mixedCommand = start.has(words[0]) || type === "START";
    if (!i || request || mixedCommand || stopTexts || word === "UNSUBSCRIBE" || word === "OPTOUT") return word;
  }
  if (stop.has(type)) return type;
  if (type) return type === "START" || type === "HELP" ? type : "";
  const exact = text.replace(/[.!?,]+$/, "");
  if (start.has(exact)) return exact;
  return ["HELP", "INFO"].includes(words[0]) ? words[0] : "";
}

function validSignature(req, env) {
  const signature = req.get?.("X-Twilio-Signature");
  if (!signature || !env.TWILIO_AUTH_TOKEN) return false;
  const pinned = env.TWILIO_WEBHOOK_URL?.trim();
  if (env.NODE_ENV === "production" && !pinned?.startsWith("https://")) return false;
  const url = pinned || `${req.protocol}://${req.get("host")}${req.originalUrl}`;
  try {
    return twilio.validateRequest(env.TWILIO_AUTH_TOKEN, signature, url, req.body);
  } catch {
    return false;
  }
}

export function createInboundSms(users, env, blocks) {
  return async (req, res) => {
    const local = ["development", "test"].includes(env.NODE_ENV)
      && env.TWILIO_VALIDATE_SIGNATURE === "false";
    const signed = validSignature(req, env);
    if (!signed && !local) {
      console.warn({ event: "sms_webhook_signature_rejected" });
      return res.sendStatus(403);
    }
    const form = req.body;
    if (!form || typeof form !== "object" || Array.isArray(form)) return res.sendStatus(400);
    const { From, Body = "", OptOutType = "" } = form;
    if (typeof From !== "string" || !/^\+?[\d ().-]+$/.test(From)
        || !/^\d{1,15}$/.test(digitsPhone(From))
        || typeof Body !== "string" || typeof OptOutType !== "string") {
      return res.sendStatus(400);
    }
    const type = OptOutType.trim().toUpperCase();
    const keyword = consentKeyword(Body, !signed && type === "START" ? "" : type);
    const response = new twilio.twiml.MessagingResponse();
    let reply;
    try {
      if (keyword === "HELP" || keyword === "INFO") {
        reply = "PowAlert storm alerts: hello@powalert.com. Reply STOP to opt out.";
      } else if (stop.has(keyword)) {
        await recordOptOut(users, blocks, From, keyword);
        reply = "PowAlert storm texts are off. Reply START to turn them back on.";
      } else if (start.has(keyword)) {
        await recordOptIn(users, blocks, From);
        reply = "PowAlert storm texts are on. Reply STOP to opt out.";
      }
    } catch {
      console.error({ event: "sms_consent_update_failed" });
      return res.sendStatus(500);
    }
    // Advanced Opt-Out already sent its confirmation.
    if (reply && !OptOutType && env.TWILIO_WEBHOOK_SEND_REPLY === "true") response.message(reply);
    return res.status(200).type("text/xml").send(response.toString());
  };
}

export const inboundSms = createInboundSms(User, process.env, SmsSuppression);
