import { ObsDaily } from "../models/obsDaily.model.js";
import { sanitizeForecastError } from "../utils/forecastIngestSummary.js";
import { OBS_SOURCE } from "../utils/obsActuals.js";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const OBJECT_ID = /^[a-fA-F0-9]{24}$/;

export function buildObsArchiveFilter(query = {}) {
  const resortId = String(query.resortId || "").trim();
  if (!resortId) return { error: "resortId is required" };
  if (!OBJECT_ID.test(resortId)) return { error: "resortId must be a resort id" };

  const from = query.from == null || query.from === "" ? null : String(query.from);
  const to = query.to == null || query.to === "" ? null : String(query.to);
  if (from && !ISO_DATE.test(from)) return { error: "from must be YYYY-MM-DD" };
  if (to && !ISO_DATE.test(to)) return { error: "to must be YYYY-MM-DD" };
  if (from && to && from > to) return { error: "from must be on or before to" };

  const filter = { resortId, source: OBS_SOURCE };
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = from;
    if (to) filter.date.$lte = to;
  }
  return { filter };
}

export function publicObs(row) {
  const fetched = row?.fetchedAt;
  return {
    resortId: row?.resortId == null ? null : String(row.resortId),
    source: row?.source ?? null,
    triplet: row?.triplet ?? null,
    date: row?.date ?? null,
    snwdIn: row?.snwdIn ?? null,
    wteqIn: row?.wteqIn ?? null,
    newSnowIn: row?.newSnowIn ?? null,
    method: row?.method ?? null,
    match: row?.match ?? null,
    flags: Array.isArray(row?.flags) ? row.flags : [],
    fetchedAt: fetched instanceof Date ? fetched.toISOString() : fetched ?? null,
  };
}

export async function findObsDaily(filter) {
  return ObsDaily.find(filter).sort({ date: 1 }).lean();
}

export function createObsArchiveHandler({ findObs = findObsDaily } = {}) {
  return async (req, res) => {
    try {
      const built = buildObsArchiveFilter(req.query || {});
      if (built.error) {
        return res.status(400).json({ success: false, message: built.error });
      }
      const rows = await findObs(built.filter);
      const date = built.filter.date || {};
      return res.status(200).json({
        success: true,
        resortId: built.filter.resortId,
        from: date.$gte ?? null,
        to: date.$lte ?? null,
        count: rows.length,
        data: rows.map(publicObs),
      });
    } catch (err) {
      console.error("observation archive read failed:", sanitizeForecastError(err));
      return res.status(500).json({
        success: false,
        message: "Error reading observations",
      });
    }
  };
}

export const getObsArchive = createObsArchiveHandler();
