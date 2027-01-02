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
