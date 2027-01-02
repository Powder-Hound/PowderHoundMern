import { classifySmsKeyword, smsKeywordUpdate, userPhoneQuery } from "./smsOptOut.js";
import { classifyConsentMessage, persistPhoneOptOut, smsPhoneFilter } from "./smsConsent.js";
import { digitsPhone, e164Phone } from "./phone.js";

export const EMPTY_TWIML = "<Response/>";

function header(req, name) {
  if (typeof req.get === "function") {
    const value = req.get(name);
    if (value) return value;
  }
  const headers = req.headers || {};
  return headers[name] || headers[name.toLowerCase()] || "";
}

/** Public URL Twilio signed. Honors the proxy headers Render sets. */
export function inboundRequestUrl(req) {
  const forwardedProto = header(req, "x-forwarded-proto");
  const proto = String(forwardedProto || req.protocol || "https")
    .split(",")[0]
    .trim();
  const host = String(header(req, "x-forwarded-host") || header(req, "host") || "")
    .split(",")[0]
    .trim();
  const path = req.originalUrl || req.url || "";
  return `${proto}://${host}${path}`;
}

export function consentPhoneQuery(phone) {
  const base = userPhoneQuery(phone);
  if (typeof phone !== "string") return base;
  const digits = digitsPhone(phone);
  if (!digits || digits.length > 15) return base;
  return { $or: [...(base.$or || [base]), smsPhoneFilter(phone)] };
}

export function isNumericSmsPhone(phone) {
  return typeof phone === "string" && /^\+?[\d ().-]+$/.test(phone)
    && /^\d{1,15}$/.test(digitsPhone(phone));
}

/**
 * POST application/x-www-form-urlencoded Twilio inbound SMS.
 * Invalid X-Twilio-Signature is 403. A valid keyword updates every matching
 * user. The reply is empty TwiML so Twilio's own opt-out text is not duplicated.
 */
export function createInboundSmsHandler({
  findUsers,
  updateUsers,
  authToken,
  validateRequest,
  blocks,
  env = {},
  now = () => new Date(),
}) {
  return async function inboundSms(req, res) {
    const token = String(authToken?.() || "");
    const signature = String(header(req, "x-twilio-signature") || "");
    const params = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const pinned = String(env.TWILIO_WEBHOOK_URL || "").trim();
    const url = pinned || inboundRequestUrl(req);
    let valid = false;
    if (token && signature && typeof validateRequest === "function" && (!pinned || pinned.startsWith("https://"))) {
      try {
        valid = Boolean(validateRequest(token, signature, url, params));
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      console.warn({ event: "sms_webhook_signature_rejected" });
      return res.status(403).type("text/plain").send("Forbidden");
    }

    if (blocks && (
      !req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
      (params.Body !== undefined && typeof params.Body !== "string") ||
      (params.OptOutType !== undefined && typeof params.OptOutType !== "string")
    )) {
      return res.status(400).type("text/plain").send("Bad Request");
    }

    const { keyword, action } = blocks
      ? classifyConsentMessage(params.Body, params.OptOutType)
      : classifySmsKeyword(params.Body);
    if (action === "in" || action === "out") {
      if (blocks && !isNumericSmsPhone(params.From)) {
        return res.status(400).type("text/plain").send("Bad Request");
      }
      try {
        const query = blocks ? consentPhoneQuery(params.From) : userPhoneQuery(params.From);
        const at = now();
        // Block first so a failed user update cannot leave the destination eligible.
        if (blocks && action === "out") {
          await persistPhoneOptOut(blocks, params.From, { keyword, at });
        }
        if (blocks) {
          await updateUsers(query, smsKeywordUpdate(action, keyword, at));
          // Clear the phone block only after matching users have been updated.
          if (action === "in") await blocks.deleteOne({ _id: e164Phone(params.From) });
        } else {
          const matches = await findUsers(query);
          if (matches?.length) {
            await updateUsers(query, smsKeywordUpdate(action, keyword, at));
          }
        }
      } catch {
        console.error("Inbound SMS keyword update failed");
        return res.status(500).type("text/plain").send("Error");
      }
    }

    if (blocks && env.TWILIO_WEBHOOK_SEND_REPLY === "true" && !params.OptOutType) {
      let reply;
      if (action === "out") reply = "PowAlert storm texts are off. Reply START to turn them back on.";
      else if (action === "in") reply = "PowAlert storm texts are on. Reply STOP to opt out.";
      else if (action === "help") reply = "PowAlert storm alerts: hello@powalert.com. Reply STOP to opt out.";
      if (reply) {
        return res.status(200).type("text/xml").send("<Response><Message>" + reply + "</Message></Response>");
      }
    }

    return res.status(200).type("text/xml").send(EMPTY_TWIML);
  };
}
