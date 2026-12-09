# Plan

The Mac Mini collects. Render serves. The Mini is not a production host, and nothing on Render opens a connection to it.

PR-4 (member and point extraction) is not in this tree. When it is built it runs on the Mini, after this collector, and writes its outputs to object storage and, if configured, Mongo. Render reads those outputs. It still does not call the Mini.

## Architecture

```mermaid
flowchart LR
  subgraph sources [Public sources]
    portal[ECMWF open-data portal]
    awsEcmwf[ECMWF mirror on AWS]
    noaa[NOAA AWS open data]
  end
  subgraph mini [Mac Mini, collect only]
    launchd[launchd com.powalert.wx]
    worker[powalert-wx]
    cache[14-day local cache]
    launchd --> worker
    worker --> cache
  end
  obj[(Object storage)]
  render[Render API]
  site[powalert.com]

  portal --> worker
  awsEcmwf --> worker
  noaa --> worker
  worker -->|daily upload of that day's files| obj
  worker -->|wx/health.json and wx/runs| obj
  obj -->|public read of health and later extracts| render
  render --> site
```

Render never calls the Mini. That connection is not in the diagram because it must not exist.

## What a day collects

North America box, edge included: longitude -168 to -52, latitude 24 to 72. That is mainland Alaska through Newfoundland. The Aleutians are outside it.

| Model | Cycle | What is stored | Crop |
|---|---|---|---|
| ECMWF IFS ENS, priority 1 | 00z | Control (`oper/fc`, member 0) plus 50 perturbed members (`enfo/ef`). Fields `2t`, `tp`, `sf`, `ptype`. Steps 0–144h by 3h, then 150–360h by 6h. 0.25°. | `.index` byte ranges, then CDO `sellonlatbox` to the box |
| GEFS | 00z | 31 members (`gec00`, `gep01`–`gep30`). `TMP` 2 m, `APCP`, `CSNOW`. 0–240h by 3h at 0.25° (`pgrb2sp25`). 246–384h by 6h at 0.50° (`pgrb2ap5`). | same byte-range plus `sellonlatbox` |
| HRRR | 00z | CONUS surface, f00–f48. `TMP` 2 m, `APCP`, `ASNOW`, `CSNOW`. | Index subset only. The grid is Lambert and already CONUS. |
| NBM | 00z | CONUS core, days 1–3 (f001–f036 hourly, then every 3h to f072). Deterministic `TMP`, `APCP`, `ASNOW`, plus `ASNOW` probability thresholds. Percentile stacks are not stored. | Index subset only. Native CONUS. |

Since IFS cycle 50r1 (May 2026) there is no `enfo/cf` control file. The control is the high-resolution `oper/fc` run. On 28 Nov 2026 the AWS bucket did not have GEFS 0.25° past f240, so hours 246–384 come from the 0.50° `pgrb2a` files. Both limits are recorded in the sidecar rather than filled in with a different grid.

HRRR CONUS and NBM CONUS do not cover Alaska or all of British Columbia and Alberta. The ensembles do. Sidecars say `coversNorthAmericaBbox: false` for the CONUS files.

Every object has a JSON sidecar. ECMWF sidecars use:

`© ECMWF, IFS ENS 0.25° (control oper/fc + perturbed enfo/ef), accessed via AWS, CC BY 4.0, modified`

or `accessed via ECMWF open-data portal` when that source was the one that answered. NOAA sidecars name the AWS bucket and say the data is a US government work. They are not labeled CC BY.

## Data flow

1. launchd starts `bin/run-due.sh` at the Mountain Time hours in the plist. The script reads `~/.config/powalert-wx/env` and exits if that file is not mode 600 or 400.
2. `run-due` takes a local lock so a long ECMWF run and the 06:30 catch-up do not download the same cycle twice.
3. For each model it asks which 00z cycles in the last 3 days are past that model's UTC ready time and are not `status: ok` in `wx/health.json`.
4. For each file it downloads the index, requests only the selected GRIB messages with HTTP `Range`, and rejects a response that ignores the range.
5. Global lat/lon messages are cropped with CDO. The global temp file is deleted. CONUS Lambert files are stored as the index subset.
6. The cropped file is hashed (sha256). It is uploaded with `Content-MD5`. A HEAD must show the same size, and the sha256 must match, before the local receipt is marked verified.
7. The same run document is written to `wx/runs/{model}/{cycle}.json` and, if `MONGO_URI` is set, upserted into `wx_runs` on `{model, cycle}`. Mongo failing does not fail the archive.
8. `wx/health.json` is rewritten. That is the object Render reads.
9. Local files older than 14 days are deleted only when the receipt shows a verified upload. Object storage is not deleted. That is the history.

A second run of the same cycle skips objects whose remote size and checksum already match. A crash after the crop leaves a receipt so the next run uploads the local file instead of downloading it again.

## Where PR-4 will sit

Not built here.

PR-4 reads this archive's local 14-day cache (or re-reads object storage if the cache was pruned) and extracts per-resort, per-member, per-day values. It runs on the Mini as a later launchd job, after `run-due`, so it sees the files this worker just wrote. Its outputs go to object storage under a separate prefix and, if Colin wants them in Mongo, to `modelPointDaily`. Render reads those outputs the same way it reads `wx/health.json`: public object or API, never a socket to the Mini.

If the Mini is off, Render keeps serving the last extract it already has, and the health check below reports the collect as stale.

## Missed days

Two different alerts:

- The Mini was up and the cycle failed. `run-due` sends mail through SendGrid when `SENDGRID_API_KEY`, a from-address, and `ALERT_EMAIL_TO` are set. Otherwise it logs the failure.
- The Mini never ran (asleep, off, launchd did not fire). Nothing on the Mini can send that mail. Render reads `wx/health.json` and applies `evaluate_health`. The port is `follow-on/MERN-HEALTH-CHECK.md`. It is not in the Node app in this PR. Until that cron is on, a Mini that stays off does not email anyone. The health object is already the contract that cron needs.

`python -m powalert_wx check-health --url https://.../wx/health.json --email` is the same rule for a host that is not the Mini. Do not schedule it on the Mini. That would miss the outage it is meant to catch.

## Failure modes

| What happens | What the worker does |
|---|---|
| Mini off or asleep through the whole day | launchd does not catch up by itself. Next boot's `run-due` still has about 2–3 days of ECMWF on the portal and the full GEFS/HRRR/NBM history on AWS. `wx/health.json` stays stale and the Render check mails. |
| ECMWF portal window already rolled off (more than about 3 days) | That 00z cannot be backfilled for free. The run is `error` or `partial`, the on-Mini alert fires if the Mini is up, and the health file shows the gap. |
| AWS returns 503 | The request is retried with backoff. ECMWF then tries the other source (AWS mirror, then the portal). |
| Object storage down | The cropped file stays on disk with an unverified receipt. It is not pruned. The next run uploads it. Status is not `ok`. |
| Upload size or checksum does not match | The receipt stays unverified. The local file is kept. The cycle is not `ok`. |
| Disk fills | Unverified files are the ones that remain. Verified files older than 14 days are still eligible for prune. See the disk section in the setup notes. |
| `cdo` missing or the GRIB will not crop | That file errors. A global field is not stored under a cropped name. |
| HRRR or NBM does not cover a resort | Not an error. The sidecar says the file is native CONUS. |
| SendGrid unset | The failure is logged and the process still exits non-zero. |
| Mongo unset or down | Skipped or recorded as a warning. The object-storage run log is the record. |
| Two launchd fires overlap | The second sees the lock and exits 0. The 3-day lookback picks up anything the first run did not finish. |
| Clock wrong | The wrong 00z is selected. The Mini should use `America/Denver` and NTP. |

## Object storage

Production reads the public URL. Write keys exist only in the Mini's env file. Render does not get a storage key. That is how both rules hold: production reads object storage, and credentials are not on a shared machine.

Use the Standard class. Infrequent-access on R2 has a retrieval fee, a 30-day minimum, and no free tier.

The bucket policy for the `wx/` prefix should allow anonymous `GetObject`. The contents are open meteorological data with attribution on each object. Do not make the write key public.

### Prices read 29 Nov 2026

| | Cloudflare R2 Standard | Backblaze B2 |
|---|---|---|
| Page | https://developers.cloudflare.com/r2/pricing/ | https://www.backblaze.com/cloud-storage/pricing and https://www.backblaze.com/cloud-storage/transaction-pricing |
| Storage | $0.015 / GB-month | $6.95 / TB-month, used here as $0.00695 / GB-month |
| Free storage | 10 GB-month / month | First 10 GB |
| Egress | Free | Free up to 3× average monthly storage, then $0.01 / GB. Free through listed CDN partners. |
| Class A | Writes and lists, including `PutObject` and `ListObjects`. $4.50 / million. 1 million free. Deletes are free. | Uploads, deletes, and the S3 `PutObject` / multipart calls. Free. |
| Class B | Reads and heads, including `GetObject` and `HeadObject`. $0.36 / million. 10 million free. | Downloads, `GetObject`, `HeadObject`. Free. |
| Other | R2 rounds the billed GB-month up to the next whole GB. Free tier is Standard only. | Class C (lists, copies) is free. Class D is event notifications, not used. The transaction page still has a note that says storage is $0.005 / GB-month. The pricing page and its FAQ say $6.95 / TB / 30 days. This estimate uses $6.95 / TB. |

### Recommendation: Backblaze B2

The archive is written once and kept. Render reads `wx/health.json` (kilobytes) and, later, small PR-4 extracts. It does not re-read the raw GRIB. The Mini reads the local cache for those 14 days. A disaster rebuild is one extra read of the archive, which sits inside B2's 3× egress allowance.

At that pattern B2 is the cheaper bill, about $9 / month after a year of accumulation versus about $20 on R2, and the API calls are free. R2 is the right switch if something on Render starts pulling the raw GRIB harder than 3× the stored bytes in a month. Do not point a hot loop at the raw archive.

Volumes below use the BENCHMARK daily archive of 3.69 GB (decimal GB = 1e9 bytes). R2's figure rounds the billable GB-month up. Ops stay inside R2's free tier at about 15,400 objects/day (one GRIB and one JSON sidecar per step, plus run logs): about 460,000 Class A puts a month, under the 1 million included. Class B heads for the upload check are in the same range, under 10 million.

| | Stored | B2 | R2 Standard |
|---|---|---|---|
| Month 1, average while it grows from empty (about 57 GB-month) | 3.69 GB/day | about $0.33 | about $0.72 |
| Month 12, 365 days kept (about 1,346 GB) | same daily rate, nothing deleted | about $9.29 | about $20.06 |

Month 12 is the bill for that month, not the average of the year. The bill grows every month until someone sets a retention policy. This worker does not delete object storage.
