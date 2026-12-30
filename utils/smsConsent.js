import { digitsPhone, usE164Phone } from "./phone.js";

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

export function recordOptOut(users, filter, keyword) {
  const source = keyword ? "twilio_webhook" : "twilio_21610";
  return users.updateMany(filter, {
    $set: {
      smsOptedOut: true,
      smsOptedOutAt: new Date(),
      smsOptOutSource: source,
      ...(keyword ? { smsOptOutKeyword: keyword } : { smsOptOutErrorCode: 21610 }),
    },
    $unset: keyword ? { smsOptOutErrorCode: 1 } : { smsOptOutKeyword: 1 },
  });
}
