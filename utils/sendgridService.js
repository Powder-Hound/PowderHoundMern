import dotenv from "dotenv";
import path from "path";
import sgMail from "@sendgrid/mail";
import { isValidEmail, normalizeEmail } from "./email.js";
import {
  renderStormEmailHtml,
  splitAggregatedEmailMessages,
  stormListUnsubscribeHeaders,
  STORM_EMAIL_UNSUBSCRIBE_SECRET_ENV,
} from "./emailUtils.js";
import { composeStormEmail } from "./stormRadar.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });

// Ensure SendGrid API Key is available
if (!process.env.SENDGRID_API_KEY) {
  throw new Error("❌ SENDGRID_API_KEY is missing in .env file.");
}

sgMail.setApiKey(process.env.SENDGRID_API_KEY);

const NO_TRACKING = {
  clickTracking: { enable: false, enableText: false },
  openTracking: { enable: false },
  subscriptionTracking: { enable: false },
  ganalytics: { enable: false },
};

/** Local-part masked. Blank stays blank. Domain is kept so a bad domain is visible. */
export function maskEmailAddress(value) {
  if (value == null) return "(blank)";
  const raw = String(value).trim();
  if (!raw) return "(blank)";
  const at = raw.lastIndexOf("@");
  if (at <= 0) return `${raw.slice(0, 1)}***`;
  const domain = raw.slice(at + 1);
  if (!domain) return `${raw.slice(0, 1)}***`;
  return `${raw.slice(0, 1)}***@${domain}`;
}

export const sendEmail = async (to, subject, message, options = {}) => {
  const normalized = normalizeEmail(to);
  if (!isValidEmail(normalized)) {
    console.warn(`📧 Skipping email to invalid address: ${maskEmailAddress(to)}`);
    return { skipped: true, reason: "invalid_address" };
  }

  const client = options.client || sgMail;
  const payload = {
    to: normalized,
    from: process.env.SENDGRID_SENDER_EMAIL,
    subject,
    text: message,
  };
  if (options.html) {
    payload.html = options.html;
    payload.trackingSettings = NO_TRACKING;
  }
  if (options.headers) payload.headers = options.headers;

  try {
    const response = await client.send(payload);
    console.log(`📧 Email sent to ${maskEmailAddress(normalized)}:`, response);
    return response;
  } catch (error) {
    console.error("❌ Error sending email:", error.message, error.stack);
    throw error;
  }
};

/**
 * Storm alert only. Subject, HTML, and List-Unsubscribe come from the
 * email copy builder. Pass `client` in tests so sgMail.send is never called.
 */
export async function deliverStormAlertEmail({
  to,
  userId,
  triggered = [],
  monitoring = [],
  env = process.env,
  client,
} = {}) {
  const email = composeStormEmail({ triggered, monitoring });
  if (!isValidEmail(normalizeEmail(to))) {
    return sendEmail(to, email.subject, email.text, { client });
  }
  if (!email.subject || !email.text) {
    return { skipped: true, reason: "empty" };
  }

  const secret = String(env?.[STORM_EMAIL_UNSUBSCRIBE_SECRET_ENV] || "").trim();
  if (!secret) {
    throw new Error(`${STORM_EMAIL_UNSUBSCRIBE_SECRET_ENV} is not set`);
  }
  if (userId == null || String(userId).trim() === "") {
    throw new Error("storm email requires a user id");
  }

  const headers = stormListUnsubscribeHeaders({
    userId: String(userId),
    secret,
    env,
  });
  const html = renderStormEmailHtml(email);
  const segments = splitAggregatedEmailMessages([email.text]);
  const results = [];
  for (const segment of segments) {
    results.push(
      await sendEmail(to, email.subject, segment, {
        html,
        headers,
        client,
      })
    );
  }
  if (results.length > 0 && results.every((result) => result?.skipped)) {
    return { skipped: true, reason: "invalid_address", results };
  }
  return { skipped: false, subject: email.subject, results };
}
