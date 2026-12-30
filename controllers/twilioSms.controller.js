import twilio from "twilio";
import { User } from "../models/users.model.js";
import { digitsPhone } from "../utils/phone.js";
import { recordOptOut, smsPhoneFilter } from "../utils/smsConsent.js";

const stop = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]);
const start = new Set(["START", "YES", "UNSTOP"]);

function validSignature(req, env) {
  if (["development", "test"].includes(env.NODE_ENV) && env.TWILIO_VALIDATE_SIGNATURE === "false") {
    return true;
  }
  const signature = req.get("X-Twilio-Signature");
  if (!signature || !env.TWILIO_AUTH_TOKEN) return false;
  // Express uses X-Forwarded-Proto with the app's trusted proxy setting.
  const url = env.TWILIO_WEBHOOK_URL || `${req.protocol}://${req.get("host")}${req.originalUrl}`;
  try {
    return twilio.validateRequest(env.TWILIO_AUTH_TOKEN, signature, url, req.body);
  } catch {
    return false;
  }
}

export function createInboundSms(users, env) {
  return async (req, res) => {
    if (!validSignature(req, env)) return res.sendStatus(403);
    const { From, Body, OptOutType } = req.body;
    const first = typeof Body === "string" ? Body.trim().split(/\s+/, 1)[0].toUpperCase() : "";
    const keyword = OptOutType || first;
    const response = new twilio.twiml.MessagingResponse();
    let reply;
    try {
      if (keyword === "HELP" || keyword === "INFO") {
        reply = "PowAlert storm alerts: hello@powalert.com. Reply STOP to opt out.";
      } else if (typeof From === "string" && digitsPhone(From) && (stop.has(keyword) || start.has(keyword))) {
        const filter = smsPhoneFilter(From);
        if (stop.has(keyword)) {
          await recordOptOut(users, filter, stop.has(first) ? first : keyword);
          reply = "PowAlert storm texts are off. Reply START to turn them back on.";
        } else {
          await users.updateMany(filter, { $set: { smsOptedOut: false, smsOptedInAt: new Date() } });
          reply = "PowAlert storm texts are on. Reply STOP to opt out.";
        }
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

export const inboundSms = createInboundSms(User, process.env);
