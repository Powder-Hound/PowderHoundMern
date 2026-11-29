# Observation archive

Daily snow-depth and snow-water observations for resorts that have a nearby NRCS station. The data source is the public AWDB REST API (no key, no fee). Nothing here is shown on the public site.

## Flag

`ENABLE_OBS_ARCHIVE` gates the job. It is **off unless the value is exactly `true`**.

Leave it unset. Merging this change does not schedule the cron, does not call NRCS, and does not write `obsDaily` or `stations`. Do not set it in the repo, and do not change it on Render as part of merging. Turn it on only when the archive should start collecting.

The read route `GET /api/archive/obs` is admin-only either way. With the flag off the collection stays empty.

## Schedule

When the flag is on, the job runs at **07:00 MST** (`0 7 * * *`, timezone `MST`, the same fixed UTC−7 clock as the 06:30 Visual Crossing ingest and the 07:15 freshness check).

The observation calendar day is `America/Denver`, matching the accuracy collector. The local day still in progress is not stored. Each run re-fetches the last 20 complete days and updates those rows in place, because NRCS revises provisional data.

Runs are written to `forecastIngestRuns` with `job: "obsArchive"`. The forecast freshness check ignores those rows and still reads the latest Visual Crossing ingest.

## What is stored

- `obsDaily`, unique on `{resortId, source, date}`. `source` is `snotel` for SNOTEL, SCAN, and the one manual snow course. `newSnowIn` is a depth change (`snwd_delta`) or SWE change times 10 (`swe_x10`). A missing sensor stays `null`. A negative change is stored as `0` and flagged. Every `snwd_delta` estimate is flagged as a lower bound because settling and melt hide new snow.
- `stations`, one document per triplet (`name`, `lat`, `lon`, `elevFt`, `network`). The seed inputs have no station coordinates, so `lat` and `lon` are null.

Station matches live in `data/obsStationSeed.json`: 119 resorts and 96 stations. The 20 hand-checked pilots keep the triplet, method, and match from the accuracy file, including three weak matches farther than 10 miles (Aspen Snowmass 17.5, Mt. Bachelor 11.6, Killington 41). The other 99 resorts are included only when the snow-data catalog has an auto-nearest station within 10 miles. Auto match is `good` at or under 2.5 miles and `moderate` through 10. Hand-checked match is copied.

## Read API

`GET /api/archive/obs?resortId=&from=&to=`

Requires `verifyToken` and the admin allow-list (`requireAdminCrm`), the same gate as `/api/admin`. `resortId` is required. `from` and `to` are inclusive `YYYY-MM-DD`.
