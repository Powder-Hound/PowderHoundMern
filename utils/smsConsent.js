import { digitsPhone, e164Phone, usE164Phone } from "./phone.js";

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

export async function recordOptOut(users, blocks, phone, keyword) {
  const filter = smsPhoneFilter(phone);
  const audit = {
    smsOptedOutAt: new Date(),
    smsOptOutSource: keyword ? "twilio_webhook" : "twilio_21610",
    ...(keyword ? { smsOptOutKeyword: keyword } : { smsOptOutErrorCode: 21610 }),
  };
  // Block first so a failed user update cannot leave the destination eligible.
  // A late carrier error must never replace a webhook that won the race.
  const update = keyword
    ? { $set: audit, $unset: { smsOptOutErrorCode: 1 } }
    : { $setOnInsert: audit };
  await blocks.updateOne({ _id: e164Phone(phone) }, update, { upsert: true });
  if (!keyword) filter.smsOptedOut = { $ne: true };
  await users.updateMany(filter, {
    $set: { smsOptedOut: true, ...audit },
    $unset: keyword ? { smsOptOutErrorCode: 1 } : { smsOptOutKeyword: 1 },
  });
}

export async function recordOptIn(users, blocks, phone) {
  await users.updateMany(smsPhoneFilter(phone), {
    $set: { smsOptedOut: false, smsOptedInAt: new Date() },
  });
  await blocks.deleteOne({ _id: e164Phone(phone) });
}
