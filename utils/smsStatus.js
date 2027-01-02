import { inboundRequestUrl, consentPhoneQuery, isNumericSmsPhone } from "./smsInbound.js";
import { persistPhoneOptOut } from "./smsConsent.js";
import {
  TWILIO_UNSUBSCRIBED_ERROR,
  smsUnsubscribedUpdate,
  userPhoneQuery,
} from "./smsOptOut.js";

function header(req, name) {
  if (typeof req.get === "function") {
    const value = req.get(name);
    if (value) return value;
  }
  const headers = req.headers || {};
  return headers[name] || headers[name.toLowerCase()] || "";
}

export function statusCallbackErrorCode(params) {
  const raw = params?.ErrorCode ?? params?.errorCode ?? "";
  if (raw === "" || raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * POST application/x-www-form-urlencoded Twilio status callback.
 * Invalid X-Twilio-Signature is 403. Error 21610 marks the recipient opted out.
 */
export function createSmsStatusHandler({
  findUsers,
  updateUsers,
  authToken,
  validateRequest,
  blocks,
  now = () => new Date(),
}) {
  return async function smsStatus(req, res) {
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

    if (statusCallbackErrorCode(params) === TWILIO_UNSUBSCRIBED_ERROR) {
      try {
        const persistent = Boolean(blocks && isNumericSmsPhone(params.To));
        const query = persistent ? consentPhoneQuery(params.To) : userPhoneQuery(params.To);
        const at = now();
        if (persistent) {
          await persistPhoneOptOut(blocks, params.To, { at, carrier: true });
          await updateUsers(
            { ...query, "smsOptOut.status": { $ne: "out" } },
            smsUnsubscribedUpdate(at)
          );
        } else {
          const matches = await findUsers(query);
          if (matches?.length) {
            await updateUsers(query, smsUnsubscribedUpdate(at));
          }
        }
      } catch {
        console.error("SMS status callback 21610 update failed");
        return res.status(500).type("text/plain").send("Error");
      }
    }

    return res.status(200).type("text/plain").send("");
  };
}
