/**
 * Dashboard lodging URL for a triggered hill. String checks only.
 * Never fetch or open the affiliate link.
 */
export function cleanBedUrl(value) {
  if (typeof value !== "string") return "";
  const url = value.trim();
  if (!url.startsWith("https://expedia.com/affiliates/powalert/")) return "";
  if (/[?#\s]/.test(url)) return "";
  return url;
}

export async function travelLinksForTriggered(triggered = []) {
  const ids = triggered.map((storm) => storm?.resortId).filter((id) => id != null);
  if (!ids.length) return triggered.map(() => "");
  const { ExpediaLink } = await import("../models/expediaLink.model.js");
  const rows = await ExpediaLink.find({ resortId: { $in: ids } })
    .select("resortId links")
    .lean();
  const byId = new Map();
  for (const row of rows) {
    byId.set(String(row.resortId), cleanBedUrl(row.links?.[0]));
  }
  return triggered.map((storm) => byId.get(String(storm?.resortId)) || "");
}
