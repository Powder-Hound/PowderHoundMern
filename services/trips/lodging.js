/* eslint no-control-regex: "off" */
import { readFileSync } from 'node:fs';

export const lodgingSeed = JSON.parse(readFileSync(
  new URL('../../data/trips/lodging-links.v1.json', import.meta.url), 'utf8',
));

export function isCreatorUrl(value) {
  return typeof value === 'string' && /^https:\/\/(?:www\.)?expedia\.com\/affiliate\/[A-Za-z0-9_-]+$/.test(value);
}

export function publicLodgingLinks(rows = [], live = false) {
  const bySlug = new Map(rows.map((row) => [row.resortSlug, row]));
  return lodgingSeed.map(({ resortSlug, brand }) => {
    const row = bySlug.get(resortSlug);
    const status = ['approved', 'retired'].includes(row?.status) ? row.status : 'pending-remint';
    const reveal = live === true && status === 'approved' && isCreatorUrl(row.url);
    return { resortSlug, brand, status, ...(reveal ? { url: row.url } : {}) };
  });
}

// Phase 1 Creator links have their own approval scope and validation above.
export function approvedHttpsDestination(value, hosts) {
  if (typeof value !== 'string' || value.length > 2048 || !Array.isArray(hosts) ||
      !/^https:\/\/[a-z0-9.-]+\//.test(value) || /[^\x21-\x7e]|\\|#/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!hosts.includes(url.hostname) || url.username || url.password || url.port ||
        !value.startsWith(`https://${url.hostname}/`)) return null;
    const path = decodeURIComponent(value.split('?')[0].slice(url.origin.length));
    if (/\/\/|[\\%\s\x00-\x1f]|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return null;
    for (const [key, parameter] of url.searchParams) {
      if (!/^[A-Za-z0-9_.-]+$/.test(key) ||
          /^(?:url|uri|redirect.*|return.*|next|dest(?:ination)?|target|continue|rurl|goto|forward.*|callback.*)$/i.test(key) ||
          /[:\\%\x00-\x1f]|^\s*\/\//.test(parameter)) return null;
    }
    return url;
  } catch {
    return null;
  }
}
