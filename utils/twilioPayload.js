/** Optional Twilio status callback. Unset envs and tests omit the field. */
export function twilioStatusCallbackUrl(env = process.env) {
  return String(env?.TWILIO_STATUS_CALLBACK_URL || "").trim();
}

export function isRateLimitError(error) {
  const status = Number(error?.status ?? error?.statusCode);
  const code = Number(error?.code);
  return status === 429 || code === 20429;
}

export function buildTwilioMessagePayload({
  to,
  body,
  mediaUrl,
  env = process.env,
} = {}) {
  const payload = {
    body,
    from: env.TWILIO_PHONE_NUMBER,
    to,
  };
  if (Array.isArray(mediaUrl) && mediaUrl.length) {
    payload.mediaUrl = mediaUrl;
  }
  const statusCallback = twilioStatusCallbackUrl(env);
  if (statusCallback) payload.statusCallback = statusCallback;
  return payload;
}
