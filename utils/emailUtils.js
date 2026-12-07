import { createHmac, timingSafeEqual } from "node:crypto";
import { roundInches } from "./stormRadar.js";
import {
  POWDER_DASHBOARD_URL,
  POWDER_SETTINGS_URL,
  STILL_WATCHING_LABEL,
  STORM_EMAIL_ADDRESS_PLACEHOLDER,
  STORM_EMAIL_FORECAST_LINE,
  STORM_EMAIL_STOP_LINE,
  formatStormEmailLine,
} from "./stormRadar.js";

export const STORM_EMAIL_UNSUBSCRIBE_SECRET_ENV = "STORM_EMAIL_UNSUBSCRIBE_SECRET";
export const STORM_EMAIL_PUBLIC_BASE_ENV = "STORM_EMAIL_PUBLIC_BASE_URL";
export const STORM_EMAIL_DONE_LINE = "Done. No more storm emails. Texts stay on.";

const PAPER = "#F2EDE4";
const INK = "#161410";
const SIGNAL = "#C4452D";
const FONT = "Georgia,'Times New Roman',Times,serif";

/**
 * Splits an array of email alert messages into segments that are each below the character limit.
 * Uses the same separator as the SMS function.
 * @param {string[]} alerts - The array of alert messages.
 * @param {number} [limit=1600] - The maximum number of characters per email segment.
 * @returns {string[]} - An array of email segments.
 */
export function splitAggregatedEmailMessages(alerts, limit = 1600) {
  const separator = "\n\n----------------------\n\n";
  const segments = [];
  let currentSegment = "";

  for (const alert of alerts) {
    if (!currentSegment) {
      // If the alert itself exceeds the limit, push it as its own segment.
      if (alert.length > limit) {
        segments.push(alert);
      } else {
        currentSegment = alert;
      }
    } else {
      const candidate = currentSegment + separator + alert;
      if (candidate.length <= limit) {
        currentSegment = candidate;
      } else {
        segments.push(currentSegment);
        currentSegment = alert;
      }
    }
  }

  if (currentSegment) {
    segments.push(currentSegment);
  }

  return segments;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const LINK_STYLE = `color:${INK};text-decoration:underline;display:inline-block;min-height:44px;line-height:44px;`;

function emailLineHtml(storm, signal) {
  const plain = formatStormEmailLine(storm);
  if (!signal) return escapeHtml(plain);
  const peak = `${roundInches(storm.peakInches)}"`;
  const marker = `: ${peak}`;
  const at = plain.indexOf(marker);
  if (at < 0) return escapeHtml(plain);
  const figureAt = at + 2;
  return (
    escapeHtml(plain.slice(0, figureAt)) +
    `<span class="pow-peak" style="color:${SIGNAL}">${escapeHtml(plain.slice(figureAt, figureAt + peak.length))}</span>` +
    escapeHtml(plain.slice(figureAt + peak.length))
  );
}

function linkedLine(line, url) {
  const at = String(line).indexOf(url);
  if (at < 0) return escapeHtml(line);
  return (
    escapeHtml(line.slice(0, at)) +
    `<a class="pow-link" href="${url}" style="${LINK_STYLE}">${escapeHtml(url)}</a>` +
    escapeHtml(line.slice(at + url.length))
  );
}

function paragraph(inner, { footer = false } = {}) {
  const padding = footer ? "16px 0 0 0" : "0 0 14px 0";
  const size = footer ? "16px" : "18px";
  return `<p style="margin:0;padding:${padding};font-family:${FONT};font-size:${size};line-height:1.5;color:${INK};">${inner}</p>`;
}

/**
 * Table layout for the storm email. Signal red is applied once, on the
 * lead hill's peak inch figure. No images, web fonts, or tracking pixels.
 * @param {{ subject?: string, triggered?: object[], monitoring?: object[] }} email
 * @returns {string}
 */
export function renderStormEmailHtml(email) {
  const triggered = email?.triggered || [];
  const monitoring = email?.monitoring || [];
  const subject = email?.subject || "Storm email";
  const chunks = [];

  triggered.forEach((storm, index) => {
    chunks.push(paragraph(emailLineHtml(storm, index === 0)));
  });

  if (monitoring.length) {
    chunks.push(paragraph(escapeHtml(STILL_WATCHING_LABEL)));
    for (const storm of monitoring) {
      chunks.push(paragraph(emailLineHtml(storm, false)));
    }
  }

  chunks.push(paragraph(linkedLine(STORM_EMAIL_FORECAST_LINE, POWDER_DASHBOARD_URL)));
  chunks.push(
    paragraph(linkedLine(STORM_EMAIL_STOP_LINE, POWDER_SETTINGS_URL), { footer: true })
  );
  chunks.push(paragraph(escapeHtml(STORM_EMAIL_ADDRESS_PLACEHOLDER), { footer: true }));

  const preview = triggered.length
    ? formatStormEmailLine(triggered[0], { includeReason: false })
    : "";
  const preheader = preview
    ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${escapeHtml(preview)}</div>
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${"&zwnj;&nbsp;".repeat(120)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(subject)}</title>
<style>
:root { color-scheme: light; }
@media (prefers-color-scheme: dark) {
  body, table, td, p { background-color: ${PAPER} !important; color: ${INK} !important; }
  a, .pow-link { color: ${INK} !important; }
  .pow-peak { color: ${SIGNAL} !important; }
}
[data-ogsc], [data-ogsc] body, [data-ogsc] table, [data-ogsc] td, [data-ogsc] p,
[data-ogsb], [data-ogsb] body, [data-ogsb] table, [data-ogsb] td, [data-ogsb] p {
  background-color: ${PAPER} !important;
  color: ${INK} !important;
}
[data-ogsc] a, [data-ogsc] .pow-link, [data-ogsb] a, [data-ogsb] .pow-link { color: ${INK} !important; }
[data-ogsc] .pow-peak, [data-ogsb] .pow-peak { color: ${SIGNAL} !important; }
</style>
</head>
<body bgcolor="${PAPER}" style="margin:0;padding:0;background-color:${PAPER};">
${preheader}
<!--[if mso]>
<table role="presentation" align="center" width="560" cellpadding="0" cellspacing="0" border="0" bgcolor="${PAPER}"><tr><td width="560" bgcolor="${PAPER}">
<![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${PAPER}" style="background-color:${PAPER};margin:0;padding:0;">
<tr>
<td align="center" bgcolor="${PAPER}" style="padding:24px 20px;background-color:${PAPER};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${PAPER}" style="width:100%;max-width:560px;background-color:${PAPER};">
<tr>
<td align="left" bgcolor="${PAPER}" style="padding:8px 4px 12px 4px;font-family:${FONT};font-size:18px;line-height:1.5;color:${INK};background-color:${PAPER};">
${chunks.join("\n")}
</td>
</tr>
</table>
</td>
</tr>
</table>
<!--[if mso]>
</td></tr></table>
<![endif]-->
</body>
</html>`;
}

export function stormEmailPublicBase(env = process.env) {
  const configured = String(env?.[STORM_EMAIL_PUBLIC_BASE_ENV] || "").trim();
  return (configured || "https://powalert.com").replace(/\/$/, "");
}

export function signStormUnsubscribeToken(userId, secret) {
  const key = String(secret || "").trim();
  if (!key) {
    throw new Error(`${STORM_EMAIL_UNSUBSCRIBE_SECRET_ENV} is not set`);
  }
  const payload = Buffer.from(
    JSON.stringify({ v: 1, uid: String(userId) }),
    "utf8"
  ).toString("base64url");
  const sig = createHmac("sha256", key).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyStormUnsubscribeToken(token, secret) {
  const key = String(secret || "").trim();
  if (!key || typeof token !== "string") return null;
  if (token.length < 10 || token.length > 512) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac("sha256", key).update(payload).digest("base64url");
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!data || data.v !== 1 || typeof data.uid !== "string" || !data.uid) return null;
  if (data.uid.length > 64) return null;
  return { userId: data.uid };
}

export function stormUnsubscribeUrl(token, env = process.env) {
  return `${stormEmailPublicBase(env)}/api/email/unsubscribe/${token}`;
}

export function stormListUnsubscribeHeaders({ userId, secret, env = process.env } = {}) {
  const token = signStormUnsubscribeToken(userId, secret);
  const url = stormUnsubscribeUrl(token, env);
  return {
    "List-Unsubscribe": `<${url}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

export function renderUnsubscribeConfirmPage(actionPath) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Storm emails</title>
</head>
<body>
<p>Stop storm emails? Texts stay on.</p>
<form method="post" action="${escapeHtml(actionPath)}">
<button type="submit">Stop storm emails</button>
</form>
</body>
</html>`;
}

export function renderUnsubscribeDonePage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Storm emails</title>
</head>
<body>
<p>${STORM_EMAIL_DONE_LINE}</p>
</body>
</html>`;
}
