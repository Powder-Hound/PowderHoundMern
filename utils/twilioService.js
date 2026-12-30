import twilio from "twilio";
import { SmsSuppression } from "../models/smsSuppression.model.js";
import { User } from "../models/users.model.js";
import { e164Phone } from "./phone.js";
import { recordOptOut, smsPhoneFilter } from "./smsConsent.js";

export function createSmsSender(users, send, blocks) {
  return async (phone, body, user) => {
    const filter = smsPhoneFilter(phone);
    const to = e164Phone(phone);
    const skipped = { skipped: true, reason: "sms_opted_out" };
    if (user?.smsOptedOut === true || await blocks.exists({ _id: to }) ||
        await users.exists({ smsOptedOut: true, ...filter })) {
      console.info({ event: "sms_suppressed", userId: user?._id, reason: skipped.reason });
      return skipped;
    }

    try {
      return await send({ to, body });
    } catch (error) {
      if (Number(error.code) !== 21610) throw error;
      await recordOptOut(users, blocks, phone);
      console.info({ event: "sms_suppressed", userId: user?._id, code: 21610 });
      return skipped;
    }
  };
}

let client;
export const sendTextMessage = createSmsSender(User, (message) => {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER } = process.env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_PHONE_NUMBER) {
    throw new Error("Missing Twilio SMS credentials or sender");
  }
  client ??= twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
  return client.messages.create({ ...message, from: TWILIO_PHONE_NUMBER });
}, SmsSuppression);
