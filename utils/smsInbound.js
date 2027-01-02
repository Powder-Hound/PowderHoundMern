import { classifySmsKeyword, smsKeywordUpdate, userPhoneQuery } from "./smsOptOut.js";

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
  now = () => new Date(),
}) {
  return async function inboundSms(req, res) {
    const token = String(authToken?.() || "");
    const signature = String(header(req, "x-twilio-signature") || "");
    const params = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const url = inboundRequestUrl(req);
    let valid = false;
    if (token && signature && typeof validateRequest === "function") {
      try {
        valid = Boolean(validateRequest(token, signature, url, params));
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      return res.status(403).type("text/plain").send("Forbidden");
    }

    const { keyword, action } = classifySmsKeyword(params.Body);
    if (action) {
      try {
        const query = userPhoneQuery(params.From);
        const matches = await findUsers(query);
        if (matches?.length) {
          await updateUsers(query, smsKeywordUpdate(action, keyword, now()));
        }
      } catch {
        console.error("Inbound SMS keyword update failed");
        return res.status(500).type("text/plain").send("Error");
      }
    }

    return res.status(200).type("text/xml").send(EMPTY_TWIML);
  };
}
