import { ForecastIngestRun, FORECAST_INGEST_JOBS } from "../models/forecastIngestRun.model.js";
import { ObsDaily } from "../models/obsDaily.model.js";
import { Station } from "../models/station.model.js";
import { fetchAwdbPayload, buildAwdbUrl } from "../externalAPI/awdb.js";
import {
  buildIngestRunDocument,
  sanitizeForecastError,
} from "../utils/forecastIngestSummary.js";
import { loadObsStationSeed } from "../utils/obsStations.js";
import {
  OBS_ROLLING_DAYS,
  buildObsBulkOp,
  buildObsRows,
  indexAwdbPayload,
  observationWindow,
} from "../utils/obsActuals.js";

async function defaultWriteStations(stations) {
  if (!stations.length) return;
  await Station.bulkWrite(
    stations.map((station) => ({
      updateOne: {
        filter: { triplet: station.triplet },
        update: {
          $set: {
            name: station.name ?? null,
            lat: station.lat ?? null,
            lon: station.lon ?? null,
            elevFt: station.elevFt ?? null,
            network: station.network ?? null,
          },
        },
        upsert: true,
      },
    })),
    { ordered: false }
  );
}

async function defaultWriteObs(rows) {
  if (!rows.length) return;
  await ObsDaily.bulkWrite(rows.map(buildObsBulkOp), { ordered: false });
}

async function defaultRecordRun(doc) {
  await ForecastIngestRun.create(doc);
}

function runDocument({ startedAt, summary }) {
  return {
    ...buildIngestRunDocument({
      startedAt,
      finishedAt: new Date(),
      summary,
    }),
    job: FORECAST_INGEST_JOBS.obsArchive,
  };
}

/**
 * Pull a rolling window of daily SNWD/WTEQ and upsert obsDaily in place.
 * NRCS revises provisional days, so the same resort/source/date is updated,
 * not appended. Does not throw after a fetch or write failure; the run row
 * records it. Does not send the Visual Crossing failure alert.
 */
export async function runObsArchive({
  now = new Date(),
  daysBack = OBS_ROLLING_DAYS,
  seed = loadObsStationSeed(),
  fetchPayload = (url) => fetchAwdbPayload(url),
  writeStations = defaultWriteStations,
  writeObs = defaultWriteObs,
  recordRun = defaultRecordRun,
  log = console.log,
} = {}) {
  const startedAt = new Date();
  const resorts = seed?.resorts || [];
  const window = observationWindow(now, daysBack);

  const recordFailure = async (error) => {
    const summary = {
      total: resorts.length,
      ok: 0,
      failed: resorts.length,
      failures: resorts.map((resort) => ({
        resortId: resort.resortId,
        resortName: resort.name,
        error,
      })),
    };
    try {
      await recordRun(runDocument({ startedAt, summary }));
    } catch (persistErr) {
      log(
        `ALERT observation archive could not record failure: ${sanitizeForecastError(persistErr)}`
      );
    }
    return {
      ok: false,
      window,
      resorts: resorts.length,
      rows: 0,
      gaps: 0,
      error: sanitizeForecastError(error),
    };
  };

  try {
    await writeStations(seed?.stations || []);
    const triplets = [...new Set(resorts.map((resort) => resort.triplet))].sort();
    if (triplets.length === 0) {
      const summary = { total: 0, ok: 0, failed: 0, failures: [] };
      await recordRun(runDocument({ startedAt, summary }));
      return { ok: true, window, resorts: 0, rows: 0, gaps: 0, stations: 0 };
    }

    const url = buildAwdbUrl({
      triplets,
      begin: window.begin,
      end: window.end,
    });
    const payload = await fetchPayload(url);
    const values = indexAwdbPayload(payload);
    const fetchedAt = new Date();
    const rows = resorts.flatMap((resort) => buildObsRows({
      resort,
      values,
      firstObs: window.firstObs,
      lastObs: window.lastObs,
      fetchedAt,
    }));
    await writeObs(rows);
    const gaps = rows.filter((row) => row.newSnowIn == null).length;
    const summary = {
      total: resorts.length,
      ok: resorts.length,
      failed: 0,
      failures: [],
    };
    await recordRun(runDocument({ startedAt, summary }));
    log(
      `actuals: window=${window.firstObs}..${window.lastObs} resorts=${resorts.length} rows=${rows.length} gaps=${gaps}`
    );
    return {
      ok: true,
      window,
      resorts: resorts.length,
      rows: rows.length,
      gaps,
      stations: triplets.length,
    };
  } catch (err) {
    log(`Observation archive failed: ${sanitizeForecastError(err)}`);
    return recordFailure(err);
  }
}
