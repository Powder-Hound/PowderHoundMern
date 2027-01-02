import dotenv from "dotenv";
import path from "path";
import twilio from "twilio";
import { buildTwilioMessagePayload } from "./twilioPayload.js";
import { SmsSuppression } from "../models/smsSuppression.model.js";
import { User } from "../models/users.model.js";
import { e164Phone } from "./phone.js";
import { recordCarrierOptOut, smsPhoneFilter } from "./smsConsent.js";
import { isUnsubscribedRecipientError } from "./smsOptOut.js";

export { buildTwilioMessagePayload, twilioStatusCallbackUrl } from "./twilioPayload.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });

// Ensure Twilio credentials exist before initializing the client
if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) {
  throw new Error("❌ Twilio credentials are missing in .env file.");
}

const client = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

export function createSmsSender(users, send, blocks) {
  return async (phone, message, options = {}) => {
    const filter = smsPhoneFilter(phone);
    const skipped = { skipped: true, reason: "sms_opted_out" };
    if (await blocks.exists({ _id: e164Phone(phone) }) ||
        await users.exists({ ...filter, "smsOptOut.status": "out" })) {
      console.info({ event: "sms_suppressed", reason: skipped.reason });
      return skipped;
    }
    try {
      const response = await send(phone, message, options);
      console.log("Text message sent: " + response?.sid);
      return response;
    } catch (error) {
      if (isUnsubscribedRecipientError(error)) {
        try {
          await recordCarrierOptOut(users, blocks, phone);
        } catch {
          console.error({ event: "sms_21610_suppression_failed" });
        }
      }
      console.error("Error sending SMS:", { code: error?.code });
      throw error; // Existing callers record 21610 and retry rate limits.
    }
  };
}

export const sendTextMessage = createSmsSender(
  User,
  (to, message, options = {}) => client.messages.create(
    buildTwilioMessagePayload({
      to,
      body: message,
      mediaUrl: options?.mediaUrl,
    })
  ),
  SmsSuppression
);
