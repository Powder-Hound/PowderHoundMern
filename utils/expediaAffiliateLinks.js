/**
 * Expedia affiliate link shaping and the Creator-link migration plan.
 * String checks only. This module never requests a URL.
 */

export const CREATOR_LINK_RE = /^https:\/\/expedia\.com\/affiliate\/[A-Za-z0-9]+$/;

export const CRYSTAL_WA_RESORT_ID = "66eb1b97cbd1c8aacee63a9d";
export const CRYSTAL_MI_RESORT_ID = "66eb1b97cbd1c8aacee63ae1";
export const CRYSTAL_WA_LINK = "https://expedia.com/affiliate/gA17kwM";
export const SHARED_CRYSTAL_SLUG =
  "https://expedia.com/affiliates/powalert/crystalmountain";

export const SNOWBIRD_RESORT_ID = "66eb1b97cbd1c8aacee63a70";
export const SNOWBIRD_BAD_DOC_ID = "67a554a529ce461a1d84b6fa";
export const LAKE_LOUISE_RESORT_ID = "66eb1b97cbd1c8aacee63af3";

export const DEGREES_49_RESORT_ID = "66eb1b97cbd1c8aacee63aa3";
export const DEGREES_49_KEEP_DOC_ID = "67a54e5b29ce461a1d84b6be";

export const ARAPAHOE_RESORT_ID = "66eb1b97cbd1c8aacee63a84";
export const ARAPAHOE_DUPLICATE_RESORT_ID = "67b0fae68ff4e2851cea446a";

export const EMPTY_SLUG_RESORT_IDS = [
  "67b0fae68ff4e2851cea44c8",
  "67b0fae68ff4e2851cea44db",
  "67b0fae68ff4e2851cea44e8",
];

const BARE_PATHS = new Set([
  "/",
  "/affiliate",
  "/affiliates",
  "/affiliates/powalert",
]);

export function mongoId(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (typeof value === "object") {
    if (typeof value.$oid === "string") return value.$oid;
    if (typeof value.toHexString === "function") return value.toHexString();
    if (value._id != null && value._id !== value) return mongoId(value._id);
  }
  return String(value);
}

export function isServableExpediaLink(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host !== "expedia.com" && host !== "www.expedia.com") return false;
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (BARE_PATHS.has(path.toLowerCase())) return false;
  const segments = path.split("/").filter(Boolean);
  if (segments[0]?.toLowerCase() === "affiliate") {
    return segments.length === 2 && /^[A-Za-z0-9]+$/.test(segments[1]);
  }
  if (
    segments[0]?.toLowerCase() === "affiliates" &&
    segments[1]?.toLowerCase() === "powalert"
  ) {
    return segments.length === 3 && /^[A-Za-z0-9-]+$/.test(segments[2]);
  }
  return false;
}

/** At most one servable link. Empty, bare, and malformed entries are dropped. */
export function servableLinks(links) {
  if (!Array.isArray(links)) return [];
  const out = [];
  const seen = new Set();
  for (const link of links) {
    if (!isServableExpediaLink(link)) continue;
    const trimmed = link.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.slice(0, 1);
}

export function linkListError(links) {
  if (!Array.isArray(links) || links.length === 0) {
    return "Links should be a non-empty array";
  }
  if (links.some((link) => !isServableExpediaLink(link))) {
    return "Expedia link is empty or malformed";
  }
  return null;
}

function plainDoc(doc) {
  if (!doc || typeof doc !== "object") return doc;
  if (typeof doc.toObject === "function") return doc.toObject();
  return { ...doc };
}

/**
 * Pick at most one servable link document for a resort.
 * The mis-pointed Snowbird document is skipped when another doc exists.
 * Returns null when nothing servable remains.
 */
export function chooseExpediaLinkDoc(docs) {
  const presented = [];
  for (const doc of docs || []) {
    const plain = plainDoc(doc);
    if (!plain || typeof plain !== "object") continue;
    const links = servableLinks(plain.links);
    if (!links.length) continue;
    presented.push({ ...plain, links });
  }
  if (!presented.length) return null;
  const withoutBad = presented.filter(
    (doc) => mongoId(doc._id) !== SNOWBIRD_BAD_DOC_ID
  );
  const pool = [...(withoutBad.length ? withoutBad : presented)];
  pool.sort((a, b) => mongoId(a._id).localeCompare(mongoId(b._id)));
  return pool[0];
}

/** One document per resortId, each with at most one servable link. */
export function presentExpediaLinkDocs(docs) {
  const groups = new Map();
  const order = [];
  for (const doc of docs || []) {
    const plain = plainDoc(doc);
    const key = mongoId(plain?.resortId);
    if (!key) continue;
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key).push(plain);
  }
  const out = [];
  for (const key of order) {
    const chosen = chooseExpediaLinkDoc(groups.get(key));
    if (chosen) out.push(chosen);
  }
  return out;
}

function plainResort(resort) {
  if (resort && typeof resort.toJSON === "function") return resort.toJSON();
  return { ...resort };
}

/**
 * Resort JSON keeps a single expediaLink object or null.
 * Duplicate link docs cannot come back as an array, and a bare or malformed
 * link is omitted so the resort simply has no Expedia link.
 */
export function sanitizeResortPayload(resort) {
  if (!resort || typeof resort !== "object") return resort;
  const plain = plainResort(resort);
  const raw = plain.expediaLink;
  const docs = Array.isArray(raw) ? raw : raw ? [raw] : [];
  plain.expediaLink = chooseExpediaLinkDoc(docs);
  return plain;
}

export function parseCreatorLinksCsv(text) {
  const lines = String(text)
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (!lines.length) throw new Error("Creator link CSV is empty");
  const header = splitCsvLine(lines[0]).map((cell) => cell.trim());
  for (const column of ["rank", "resortId", "resortName", "affiliate_link"]) {
    if (!header.includes(column)) {
      throw new Error(`Creator link CSV is missing column ${column}`);
    }
  }
  return lines.slice(1).map((line, index) => {
    const cells = splitCsvLine(line);
    const record = {};
    header.forEach((name, cellIndex) => {
      record[name] = (cells[cellIndex] ?? "").trim();
    });
    if (!record.resortId) {
      throw new Error(`Creator link CSV row ${index + 2} has no resortId`);
    }
    return {
      rank: Number(record.rank),
      resortId: record.resortId,
      resortName: record.resortName,
      affiliateLink: record.affiliate_link,
    };
  });
}

function splitCsvLine(line) {
  const cells = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quoted) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      cells.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells;
}

function linkList(doc) {
  return Array.isArray(doc?.links) ? doc.links.map((link) => String(link)) : [];
}

function isSharedCrystalSlug(link) {
  if (typeof link !== "string") return false;
  const trimmed = link.trim().replace(/\/+$/, "");
  if (trimmed === SHARED_CRYSTAL_SLUG) return true;
  try {
    const url = new URL(link.trim());
    const path = url.pathname.replace(/\/+$/, "").toLowerCase();
    return path === "/affiliates/powalert/crystalmountain";
  } catch {
    return false;
  }
}

function groupByResort(docs) {
  const groups = new Map();
  for (const doc of docs) {
    const key = mongoId(doc.resortId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(doc);
  }
  return groups;
}

/**
 * Plan the Creator-link load and the named data repairs.
 * Matching is by resortId. Resorts that are not assigned and not part of a
 * named repair keep their current links. The caller's documents are not mutated.
 */
export function planExpediaLinkMigration(docs, assignments) {
  const input = (docs || []).map((doc) => JSON.parse(JSON.stringify(doc)));
  const rows = assignments || [];
  const byResort = groupByResort(input);
  const removalIds = new Map();
  const updates = new Map();
  const inserts = [];
  const flags = [];

  const markRemove = (doc, reason) => {
    const docId = mongoId(doc._id);
    if (!docId || removalIds.has(docId)) return;
    removalIds.set(docId, {
      docId,
      resortId: mongoId(doc.resortId),
      links: linkList(doc),
      reason,
    });
  };

  const assignmentByResort = new Map();
  for (const row of rows) {
    const resortId = String(row.resortId || "").trim();
    const affiliateLink = String(row.affiliateLink || "").trim();
    if (!resortId) throw new Error("Assignment is missing resortId");
    if (assignmentByResort.has(resortId)) {
      throw new Error(`Duplicate assignment for resort ${resortId}`);
    }
    if (resortId === CRYSTAL_MI_RESORT_ID) {
      throw new Error(
        "Refusing to assign a Creator link to Michigan Crystal Mountain"
      );
    }
    if (!CREATOR_LINK_RE.test(affiliateLink)) {
      throw new Error(
        `Affiliate link for ${resortId} does not match the Creator link pattern`
      );
    }
    if (affiliateLink === CRYSTAL_WA_LINK && resortId !== CRYSTAL_WA_RESORT_ID) {
      throw new Error(
        `Refusing to assign the Enumclaw Crystal Mountain link to ${resortId}`
      );
    }
    if (resortId === ARAPAHOE_DUPLICATE_RESORT_ID) {
      throw new Error(
        "Refusing to assign a link to the duplicate Arapahoe Basin seed resort"
      );
    }
    assignmentByResort.set(resortId, {
      rank: Number(row.rank) || 0,
      resortId,
      resortName: row.resortName || "",
      affiliateLink,
    });
  }

  for (const doc of input) {
    if (mongoId(doc._id) === SNOWBIRD_BAD_DOC_ID) {
      markRemove(doc, "snowbird-wrong-lake-louise");
    }
  }

  for (const resortId of EMPTY_SLUG_RESORT_IDS) {
    for (const doc of byResort.get(resortId) || []) {
      const links = linkList(doc);
      const unservable =
        links.length === 0 || links.every((link) => !isServableExpediaLink(link));
      if (unservable) markRemove(doc, "empty-powalert-slug");
    }
  }

  for (const doc of byResort.get(ARAPAHOE_DUPLICATE_RESORT_ID) || []) {
    markRemove(doc, "arapahoe-duplicate-seed");
  }

  const degreesDocs = (byResort.get(DEGREES_49_RESORT_ID) || []).filter(
    (doc) => !removalIds.has(mongoId(doc._id))
  );
  if (degreesDocs.length > 1) {
    const preferred =
      degreesDocs.find((doc) => mongoId(doc._id) === DEGREES_49_KEEP_DOC_ID) ||
      [...degreesDocs].sort((a, b) =>
        mongoId(a._id).localeCompare(mongoId(b._id))
      )[0];
    for (const doc of degreesDocs) {
      if (doc !== preferred) markRemove(doc, "duplicate-doc");
    }
  }

  for (const row of assignmentByResort.values()) {
    const existing = (byResort.get(row.resortId) || []).filter(
      (doc) => !removalIds.has(mongoId(doc._id))
    );
    if (!existing.length) {
      inserts.push({
        resortId: row.resortId,
        resortName: row.resortName,
        rank: row.rank,
        to: row.affiliateLink,
      });
      continue;
    }
    const keep = [...existing].sort((a, b) =>
      mongoId(a._id).localeCompare(mongoId(b._id))
    )[0];
    for (const extra of existing) {
      if (extra !== keep) markRemove(extra, "duplicate-doc");
    }
    const current = linkList(keep);
    const already = current.length === 1 && current[0] === row.affiliateLink;
    if (!already) {
      updates.set(mongoId(keep._id), {
        docId: mongoId(keep._id),
        resortId: row.resortId,
        resortName: row.resortName,
        rank: row.rank,
        from: current,
        to: row.affiliateLink,
      });
    }
  }

  for (const doc of input) {
    const docId = mongoId(doc._id);
    if (removalIds.has(docId)) continue;
    const resortId = mongoId(doc.resortId);
    if (resortId === CRYSTAL_WA_RESORT_ID) continue;
    const current = linkList(doc);
    if (!current.includes(CRYSTAL_WA_LINK)) continue;
    const rest = current.filter((link) => link !== CRYSTAL_WA_LINK);
    flags.push({
      resortId,
      docId,
      link: CRYSTAL_WA_LINK,
      reason: "stripped-washington-crystal-link",
    });
    if (!rest.length) {
      updates.delete(docId);
      markRemove(doc, "stripped-washington-crystal-link");
    } else {
      updates.set(docId, {
        docId,
        resortId,
        resortName: "",
        rank: 0,
        from: current,
        to: rest[0],
      });
    }
  }

  for (const doc of byResort.get(CRYSTAL_MI_RESORT_ID) || []) {
    const docId = mongoId(doc._id);
    if (removalIds.has(docId)) continue;
    const update = updates.get(docId);
    const surviving = update ? [update.to] : linkList(doc);
    if (surviving.some((link) => isSharedCrystalSlug(link))) {
      flags.push({
        resortId: CRYSTAL_MI_RESORT_ID,
        docId,
        link: surviving[0],
        reason: "michigan-still-on-shared-crystalmountain-slug",
      });
    }
  }

  for (const docId of updates.keys()) {
    if (removalIds.has(docId)) {
      throw new Error(`Document ${docId} is both changed and removed`);
    }
  }

  const nextDocs = [];
  for (const doc of input) {
    const docId = mongoId(doc._id);
    if (removalIds.has(docId)) continue;
    const update = updates.get(docId);
    if (update) {
      nextDocs.push({ ...doc, links: [update.to] });
    } else {
      nextDocs.push(doc);
    }
  }
  for (const insert of inserts) {
    nextDocs.push({
      resortId: { $oid: insert.resortId },
      links: [insert.to],
      _inserted: true,
    });
  }

  const changes = [...updates.values()].sort((a, b) => a.rank - b.rank || a.docId.localeCompare(b.docId));
  const removals = [...removalIds.values()].sort((a, b) =>
    a.docId.localeCompare(b.docId)
  );

  return {
    nextDocs,
    changes,
    removals,
    inserts,
    flags,
    summary: {
      docsIn: input.length,
      rowsChanged: changes.length,
      rowsRemoved: removals.length,
      rowsUnchanged: input.length - changes.length - removals.length,
      rowsInserted: inserts.length,
    },
  };
}
