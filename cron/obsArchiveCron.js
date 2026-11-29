import cron from "node-cron";
import { runObsArchive } from "../services/obsArchive.js";
import { sanitizeForecastError } from "../utils/forecastIngestSummary.js";

/**
 * Daily NRCS observation archive.
 *
 * ENABLE_OBS_ARCHIVE must be exactly "true" or this cron is not scheduled.
 * The default is off. Merging the job does not call NRCS and does not write
 * obsDaily or stations. Do not set the variable in this repo. See
 * docs/obs-archive.md.
 */
export const OBS_ARCHIVE_ENV = "ENABLE_OBS_ARCHIVE";

/** 07:00 on the same fixed MST clock as the 06:30 ingest and 07:15 freshness check. */
export const OBS_ARCHIVE_CRON = "0 7 * * *";
export const OBS_ARCHIVE_TIMEZONE = "MST";

export function isObsArchiveEnabled(env = process.env) {
  return env?.ENABLE_OBS_ARCHIVE === "true";
}

export function startObsArchiveCron({
  schedule = cron.schedule,
  env = process.env,
  run = () => runObsArchive(),
  log = console.log,
} = {}) {
  if (!isObsArchiveEnabled(env)) {
    log(
      `⛔ Observation archive cron (07:00 MST) not scheduled. ${OBS_ARCHIVE_ENV} is not true.`
    );
    return { scheduled: false };
  }

  schedule(OBS_ARCHIVE_CRON, async () => {
    log("⏳ Running observation archive (NRCS AWDB)...");
    try {
      const result = await run();
      log(
        `Observation archive ok=${result?.ok} resorts=${result?.resorts} rows=${result?.rows} gaps=${result?.gaps ?? 0}`
      );
    } catch (err) {
      log(`ALERT observation archive crashed: ${sanitizeForecastError(err)}`);
    }
  }, {
    timezone: OBS_ARCHIVE_TIMEZONE,
  });

  log("Observation archive cron scheduled for 07:00 MST.");
  return { scheduled: true };
}

export default startObsArchiveCron;
