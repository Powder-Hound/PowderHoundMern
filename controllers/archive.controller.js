import mongoose from "mongoose";
import { listForecastSnapshots } from "../services/forecastSnapshotArchive.js";
import { isIsoDate } from "../utils/forecastSnapshotDocs.js";

export function parseArchiveForecastQuery(query) {
  const resortId = query?.resortId;
  const from = query?.from;
  const to = query?.to;

  if (!resortId || !mongoose.Types.ObjectId.isValid(String(resortId))) {
    return {
      ok: false,
      status: 400,
      message: "resortId must be a valid id.",
    };
  }
  if (!isIsoDate(from) || !isIsoDate(to)) {
    return {
      ok: false,
      status: 400,
      message: "from and to must be YYYY-MM-DD.",
    };
  }
  if (from > to) {
    return {
      ok: false,
      status: 400,
      message: "from must be on or before to.",
    };
  }

  return {
    ok: true,
    resortId: new mongoose.Types.ObjectId(String(resortId)),
    from,
    to,
  };
}

export const getForecastArchive = async (req, res) => {
  try {
    const parsed = parseArchiveForecastQuery(req.query);
    if (!parsed.ok) {
      return res
        .status(parsed.status)
        .send({ success: false, message: parsed.message });
    }

    const data = await listForecastSnapshots({
      resortId: parsed.resortId,
      from: parsed.from,
      to: parsed.to,
    });
    return res.status(200).send({ success: true, data });
  } catch (err) {
    console.error("Error reading forecast archive:", err?.message || err);
    return res
      .status(500)
      .send({ success: false, message: "Internal server error" });
  }
};
