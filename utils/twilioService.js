import twilio from "twilio";
import { User } from "../models/users.model.js";
import { e164Phone } from "./phone.js";
import { recordOptOut, smsPhoneFilter } from "./smsConsent.js";

export function createSmsSender(users, send) {
  return async (phone, body, user) => {
    const filter = smsPhoneFilter(phone);
    const skipped = { skipped: true, reason: "sms_opted_out" };
    if (user?.smsOptedOut === true || await users.exists({ smsOptedOut: true, ...filter })) {
      console.info({ event: "sms_suppressed", userId: user?._id, reason: skipped.reason });
      return skipped;
    }

    try {
      return await send({ to: e164Phone(phone), body });
    } catch (error) {
      if (Number(error.code) !== 21610) throw error;
      await recordOptOut(users, filter);
      console.info({ event: "sms_suppressed", userId: user?._id, code: 21610 });
      return skipped;
    }
  };
}

let client;
export const sendTextMessage = createSmsSender(User, (message) => {
  client ??= twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  return client.messages.create({ ...message, from: process.env.TWILIO_PHONE_NUMBER });
});
