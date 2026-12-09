# Benchmark

Cycle: **2026-11-28 00z**. Run on **29 Nov 2026** on this VM (Linux x86_64, Python 3.12, CDO 2.4.0, ecCodes 2.34.1). The Mini is arm64, so wall times below are this machine's, not a promise for the Mini. Concurrency was 2. Decimal GB means 1e9 bytes.

The big runs used `WX_STORAGE_BACKEND=none`, so their status is `local-only`: the files were downloaded, cropped, and hashed, and nothing was uploaded. A separate one-hour HRRR run against the filesystem store is the upload check. No B2 or R2 credentials were used.

Libraries present: `ecmwf-opendata` 0.3.35 and `herbie-data` 2026.10.0. Herbie's GEFS control f003 URL matched ours exactly:

`https://noaa-gefs-pds.s3.amazonaws.com/gefs.20261128/00/atmos/pgrb2sp25/gec00.t00z.pgrb2s.0p25.f003`

## What was actually transferred

| Run | Files | Download bytes | Archive bytes | Wall time | Peak | Errors |
|---|---:|---:|---:|---:|---:|---:|
| ECMWF control, member 0, all 85 steps | 85 | 172,353,820 | 45,577,042 | 989.3 s | CDO 116,088 KB | 0 |
| ECMWF perturbed, member 1, all 85 steps | 85 | 169,826,522 | 45,578,062 | 298.6 s | CDO 116,236 KB | 0 |
| GEFS control, member 0, all 105 steps (0.25° and 0.50°) | 105 | 98,486,897 | 24,737,922 | 75.8 s | CDO 96,024 KB; process 127,228 KB | 0 |
| HRRR 00z f00–f48, whole cycle | 49 | 143,602,337 | 143,602,337 | 38.4 s | process 42,080 KB | 0 |
| NBM 00z days 1–3, whole cycle | 48 | 475,088,330 | 475,088,330 | 61.2 s | process 101,856 KB | 0 |

All five are measured. Download bytes for ECMWF member 0 and GEFS member 0 equal the sums of the index lengths for those members, so the index parser and the transfer agree.

Member 0 took 989 s because the AWS mirror returned HTTP 503 and the client backed off, then used the portal. Member 1, immediately after, took 299 s. A single 32 MiB range from the same AWS object, measured outside the parallel run, moved at **12.43 MB/s**. A 16 MiB GEFS range moved at **19.02 MB/s**. Twenty keep-alive ECMWF ranges on one connection managed **4.36 requests/s** and **2.29 MB/s**. The slow ensemble wall time is range latency and 503 backoff, not the large-read rate.

CDO high-water marks are one crop process. The sampler records the largest single process, not the sum of overlapping crops. At concurrency 2 that is the number in the table. At the default concurrency of 4, budget about 4 × 116 MB of CDO plus the Python process (the NBM run held about 100 MB in Python).

## ECMWF payload for the whole ensemble

Measured from `_length` in all 85 step indexes (the indexes were downloaded; not every GRIB message was):

| | Messages | Bytes |
|---|---:|---:|
| Control, `oper/fc` | 340 | 172,353,820 |
| 50 perturbed members, `enfo/ef` | 17,000 | 8,480,122,222 |
| Total selected fields (`2t`, `tp`, `sf`, `ptype`) | 17,340 | 8,652,476,042 (8.652 GB) |

Cropped archive, estimated: the two fully cropped members are 45,577,042 and 45,578,062 bytes. Mean × 51 = **2,324,455,152 bytes (2.324 GB)**. Label: estimated. The two measured members landed within 1 KB of each other, which is why the other 49 are taken as the same size.

Full-ensemble wall time, estimated from member 1's pace at concurrency 2: 51 × 298.6 s = **4.2 hours** on this VM. Member 0's 989 s is the pessimistic sample from a 503 storm. A clean large-read of 8.652 GB at 12.43 MB/s would be about 12 minutes of transfer, before range-request latency. Treat 4.2 hours as the planning number until the Mini has run a full 51-member cycle.

Crop ratio on the full control member, measured: 45,577,042 / 172,353,820 = **0.264**. One earlier step (control f24, four fields) cropped 1,806,197 → 539,236 bytes (ratio 0.299) and the grid was Ni 465, Nj 193, latitude 72 to 24, longitude 192 to 308 (that is −168 to −52). The full-member ratio is the one used above.

## GEFS

Member 0, measured, split by the files on disk:

| Resolution | Steps | Download (index = transfer) | Cropped |
|---|---:|---:|---:|
| 0.25°, f000–f240 by 3h | 81 | 89,905,047 | 22,977,696 (ratio 0.256) |
| 0.50°, f246–f384 by 6h | 24 | 8,581,850 | 1,760,226 (ratio 0.205) |

`gep01` was not downloaded. Its index sums, measured, are 84,736,483 (0.25°) and 8,252,255 (0.50°). The 31-member download is estimated as the mean of `gec00` and `gep01`, times 31:

- 0.25°: **2.707 GB** estimated
- 0.50°: **0.261 GB** estimated

Archive, estimated by applying the measured control crop ratio to that mean:

- 0.25°: **0.692 GB**
- 0.50°: **0.054 GB**

Wall time for 31 members, estimated: 31 × 75.8 s = **39 minutes** at concurrency 2 on this VM.

AWS does not publish 0.25° GEFS past f240 for this cycle (f243 and f384 on `pgrb2sp25` were HTTP 404). f384 exists on `pgrb2ap5` at 0.50°.

## HRRR and NBM

Both full cycles above are measured, native CONUS, no `sellonlatbox` (CDO 2.4 rejects the Lambert grid). The byte counts equal the index sums for the selected messages. NBM keeps deterministic TMP, APCP, and ASNOW plus ASNOW probability thresholds, and skips `% level` percentile stacks.

## One day, all four models

| | Download | Archive |
|---|---:|---:|
| ECMWF ENS, 51 members | 8.652 GB, measured from indexes | 2.324 GB, estimated |
| GEFS, 31 members | 2.968 GB, estimated from 2 members' indexes | 0.745 GB, estimated |
| HRRR | 0.144 GB, measured | 0.144 GB, measured |
| NBM | 0.475 GB, measured | 0.475 GB, measured |
| **Total** | **12.24 GB** | **3.69 GB** |

14 local days of the archive: **52 GB**, estimated. 365 days in object storage, nothing deleted: **1,346 GB**, estimated. The 12.24 GB download is not kept on disk.

## Upload check

One HRRR hour (f01) through `WX_STORAGE_BACKEND=fs`: status `ok`, 1,558,777 bytes, local sha256 equal to the stored sha256, receipt `verified: true`, in 1.4 s. That is the size-and-checksum gate the pruner requires. It is not a B2 or R2 round trip.

## When the 00z files were up (28 Nov 2026)

Measured from `Last-Modified`:

| Model | Marker | Time |
|---|---|---|
| ECMWF `oper` indexes | Last-Modified | 07:34Z |
| ECMWF `enfo` indexes | Last-Modified | 07:40Z |
| GEFS f384 `pgrb2a` | S3 LastModified | 06:04:12Z |
| HRRR f48 | Last-Modified | 01:46:04Z |
| NBM f072 | Last-Modified | 01:08:40Z |

The plist hours in SETUP-MAC-MINI.md sit after these, in both MST and MDT.

## GEFS backfill probe, 1–28 Nov 2026

Measured: 28 of 28 days returned a Content-Length for `gec00` f024 at 0.25° and `gec00` f384 at 0.50°. The full 28-day download was not run. At the one-day GEFS estimate that would be about 28 × 3.0 GB of download and about 28 × 0.75 GB of archive.
