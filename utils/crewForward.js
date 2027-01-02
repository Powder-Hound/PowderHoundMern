export function buildCrewForwardUrl({ slug, channel, ref }) {
  const query = new URLSearchParams({
    hill: slug,
    utm_source: "crew_forward",
    utm_medium: channel,
    utm_campaign: "crew-forward",
    ref: ref || `crew_${slug}`,
  });
  return `https://powalert.com/go?${query}`;
}

export function smsAscii(value) {
  return String(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2013\u2014]/g, "-").replace(/[\u2018\u2019]/g, "'")
    .replace(/[^ -~]|[|^{}[\]~\\\x60]/g, "").trim();
}

function outlook({ resortName, peakIn, windowText }) {
  const peak = Number.isFinite(peakIn) ? ` ${peakIn}" peak` : "";
  return `${resortName}${peak}${windowText ? " " + windowText : ""}. 15-day outlook`;
}

export function buildSmsCrewLine(options) {
  const url = buildCrewForwardUrl({ ...options, channel: "sms" });
  const label = options.resortName ? smsAscii(outlook(options)) : "15-day outlook";
  return `Forward to your crew: ${label} ${url}`;
}

export function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function buildEmailCrewBlock(options) {
  const url = buildCrewForwardUrl({ ...options, channel: "email" });
  const line = outlook(options);
  const body = encodeURIComponent(`${line} ${url}`);
  const subject = encodeURIComponent(`${options.resortName} 15-day snow outlook`);
  const button = "display:inline-block;padding:12px;background:#F4BC58;color:#102944;border-radius:0;font-weight:bold";
  const link = escapeHtml(url);
  return {
    text: `Forward to your crew\n${line}\n${url}`,
    html: `<div style="background:#F4EFE4;color:#102944;padding:20px;font-family:Arial,sans-serif">
      <strong>Forward to your crew</strong>
      <p>${escapeHtml(line)}</p>
      <a style="${button}" href="mailto:?subject=${subject}&amp;body=${body}">Email your crew</a>
      <a style="${button}" href="sms:?&amp;body=${body}">Text your crew</a>
      <p style="word-break:break-all"><a style="color:#102944" href="${link}">${link}</a></p>
    </div>`,
  };
}

// Compact SMS link preserves the current storm text segment limits and STOP line.
export function buildCompactSmsCrewUrl(slug) {
  return "https://powalert.com/go?crew=" + encodeURIComponent(slug);
}
