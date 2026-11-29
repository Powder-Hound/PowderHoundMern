# Mac Mini setup

The Mini collects. It is not a production server. Render never calls it. Do these steps on the Mini only. Do not copy the env file to Render, a laptop, or git.

Assumed machine: headless Apple Silicon Mac Mini (arm64), macOS, clock set to `America/Denver`. Homebrew lives at `/opt/homebrew`.

Clone path used below:

```text
/Users/REPLACE_USER/powalert/PowderHoundMern
```

The worker is `workers/powalert-wx` inside that clone. It can be split into its own repo later; the plist paths would change with it.

## 1. Keep the machine awake

launchd does not replay a `StartCalendarInterval` that fires while the system is asleep. Turn system sleep off. The display can sleep.

```bash
sudo pmset -a sleep 0
sudo pmset -a disksleep 0
sudo pmset -a displaysleep 15
sudo pmset -a womp 1
sudo pmset -a autorestart 1
pmset -g
```

`sleep 0` is system sleep. `autorestart 1` boots the Mini after a power cut. In System Settings → Energy, turn off "Prevent automatic sleeping when the display is off" only if it would allow sleep; the `pmset` lines above are the ones that matter. Confirm `sleep` is `0`.

The timezone has to be `America/Denver` so the plist hours are Mountain Time:

```bash
sudo systemsetup -settimezone America/Denver
```

Turn on "Set date and time automatically."

## 2. Install Python, CDO, and ecCodes

```bash
brew install python@3.12 eccodes cdo
```

CDO crops the global lat/lon fields. ECMWF asks for ecCodes 2.42 or newer. The benchmark VM read the 28 Nov 2026 open-data files with ecCodes 2.34 and CDO 2.4; if `grib_ls` fails on a new file, upgrade the Homebrew formula.

```bash
cdo -V
grib_ls -V
which cdo
```

`which cdo` should print `/opt/homebrew/bin/cdo`. The plist puts `/opt/homebrew/bin` on `PATH` because launchd's default path will not find Homebrew.

## 3. Clone and make the venv

```bash
mkdir -p "$HOME/powalert"
cd "$HOME/powalert"
git clone git@github.com:Powder-Hound/PowderHoundMern.git
cd PowderHoundMern/workers/powalert-wx
/opt/homebrew/bin/python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m pytest   # optional, needs: .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m powalert_wx --help
```

`requirements.txt` installs Herbie, `ecmwf-opendata`, boto3, and pymongo into this venv only. It is not installed by the Node app.

## 4. Create the bucket and a write-only key

Recommended store: Backblaze B2. The comparison is in PLAN.md. Prices were read 29 Nov 2026.

B2:

1. Create a private bucket, for example `powalert-wx`, in the region closest to the Mini.
2. Bucket settings: allow public `GetObject` on the `wx/` prefix only (or the whole bucket, since the bytes are open data). Do not make the application key public.
3. Create an application key that can read and write this bucket and nothing else. B2's key dialog calls that read-and-write. There is no separate "write-only" key that can also HEAD the object it just wrote, and the worker has to HEAD to verify the upload.
4. Note the key id, the application key, the S3 endpoint (`https://s3.<region>.backblazeb2.com`), and the region.
5. The public base URL looks like `https://f000.backblazeb2.com/file/powalert-wx` or the S3 public URL B2 shows for the bucket. `wx/health.json` must GET without a signature. Test with `curl -I` that URL after the first run.

R2, if you switch later:

1. Create a Standard bucket (not Infrequent Access).
2. Add a CORS-free public r2.dev subdomain or a custom domain for reads.
3. Create an R2 API token scoped to this bucket, object read and write.
4. Endpoint: `https://<accountid>.r2.cloudflarestorage.com`. Region: `auto`.

## 5. Put credentials only on the Mini

```bash
mkdir -p "$HOME/.config/powalert-wx"
chmod 700 "$HOME/.config/powalert-wx"
touch "$HOME/.config/powalert-wx/env"
chmod 600 "$HOME/.config/powalert-wx/env"
```

Copy the names from `workers/powalert-wx/.env.example` and fill the values in that env file. Do not commit it. A starting point:

```bash
WX_STORAGE_BACKEND=b2
WX_S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com
WX_S3_BUCKET=powalert-wx
WX_S3_REGION=us-west-004
WX_S3_ACCESS_KEY_ID=
WX_S3_SECRET_ACCESS_KEY=
WX_PUBLIC_BASE_URL=https://f000.backblazeb2.com/file/powalert-wx
WX_S3_PREFIX=wx
WX_REQUIRE_STORAGE=1
WX_LOOKBACK_DAYS=3
WX_RETENTION_DAYS=14
WX_CONCURRENCY=4
SENDGRID_API_KEY=
SENDGRID_FROM=
ALERT_EMAIL_TO=
```

Leave `MONGO_URI` unset unless the run log should also be upserted into `wx_runs`. The archive does not need Mongo.

`bin/run-due.sh` refuses to start if the env file is not mode 600 or 400.

Keychain is a poor fit for a headless LaunchDaemon: the login keychain is locked when nobody is logged in. Use the env file. If you still want the secret in the keychain, wrap `security find-generic-password` in a script you maintain and export the variables before `exec`. The plist in this repo does not do that.

SendGrid is optional. Without it, a failed run is written to the launchd log and the process exits non-zero. The missed-day case (Mini off) is the Render check, not this file.

## 6. Load launchd

Replace `REPLACE_USER` in `launchd/com.powalert.wx.plist` with the macOS account that owns the clone and the env file. Create the log directory:

```bash
mkdir -p "$HOME/Library/Logs/powalert-wx"
```

Install as a LaunchDaemon so it runs with nobody logged in:

```bash
sudo cp launchd/com.powalert.wx.plist /Library/LaunchDaemons/com.powalert.wx.plist
sudo chown root:wheel /Library/LaunchDaemons/com.powalert.wx.plist
sudo chmod 644 /Library/LaunchDaemons/com.powalert.wx.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.powalert.wx.plist
sudo launchctl enable system/com.powalert.wx
sudo launchctl print system/com.powalert.wx
```

A LaunchAgent (`~/Library/LaunchAgents`, `launchctl bootstrap gui/$(id -u)`) only runs inside a logged-in GUI session. On a headless Mini use the daemon. If you use an agent instead, delete the `UserName` and `GroupName` keys.

### Mountain Time hours

The plist clock is local. With the timezone set to `America/Denver`, these are the same wall times in MST and MDT. UTC shifts with daylight time. Each line is after that model's 00z files were on the public source for the 28 Nov 2026 cycle (see BENCHMARK.md).

| Local time | Job | MST (UTC−7) | MDT (UTC−6) |
|---|---|---|---|
| 21:15 | HRRR 00z is ready (f48 was on AWS at 01:46Z) | 04:15Z | 03:15Z |
| 21:45 | NBM 00z is ready (f072 was on AWS at 01:08Z) | 04:45Z | 03:45Z |
| 01:15 | GEFS 00z is ready (f384 was on AWS at 06:04Z) | 08:15Z | 07:15Z |
| 05:30 | ECMWF ENS 00z is ready (indexes Last-Modified 07:40Z) | 12:30Z | 11:30Z |
| 06:30 | Catch-up. Same `run-due`. Idempotent. | 13:30Z | 12:30Z |

`run-due` will not pull ECMWF at 21:15. That cycle is not past its 08:30Z ready time yet. The 06:30 fire retries anything in the last 3 days that is not `status: ok`, uploads leftovers, and prunes verified local files older than 14 days.

Try one cycle before trusting the timer:

```bash
cd "$HOME/powalert/PowderHoundMern/workers/powalert-wx"
set -a && source "$HOME/.config/powalert-wx/env" && set +a
.venv/bin/python -m powalert_wx run --model hrrr --cycle "$(date -u +%F)"
```

Use yesterday's date if today's 00z is not ready yet.

## 7. Logs and health

```bash
tail -f "$HOME/Library/Logs/powalert-wx/wx.log"
tail -f "$HOME/Library/Logs/powalert-wx/wx.err.log"
```

A finished model prints a `SUMMARY` line. Health, after a successful upload:

```bash
curl -fsS "$WX_PUBLIC_BASE_URL/wx/health.json" | head
```

Local copy, including runs that have not uploaded:

```bash
cat "$HOME/.cache/powalert-wx/health.json"
```

`python -m powalert_wx check-health` reads the public URL when `WX_PUBLIC_BASE_URL` is set. Do not use that command as the missed-day alarm on the Mini. The Render follow-on is the alarm that still runs when the Mini is off.

## 8. Disk sizing

Numbers are for one 00z day of all four models, from BENCHMARK.md. "Estimated" means a measured crop ratio applied to index-measured byte counts. The global download is not kept: each GRIB message is cropped and the temp file is deleted.

| | Size | How it was counted |
|---|---|---|
| One day, cropped archive on disk | 3.69 GB | Estimated from measured crops. ECMWF 2.32 GB, GEFS 0.25° 0.69 GB, GEFS 0.50° 0.05 GB, HRRR 0.14 GB, NBM 0.48 GB. HRRR and NBM are the full cycle, measured. |
| 14-day local cache | 52 GB | 14 × 3.69 GB. Object storage is not part of this. |
| Temp / working peak | under 1 GB of disk | A few in-flight messages (about 2 MB each) plus the cropped output. Concurrency default is 4. |
| RAM peak | about 0.5 GB at concurrency 4 | One CDO crop measured 116 MB high-water. The benchmark ran at concurrency 2 and the busiest single process was 127 MB. Four overlapping crops are the budget. |
| Unverified backlog | about 3.7 GB per stuck day | A failed upload is not pruned. A week of storage outage is about 26 GB on top of the cache. |
| Headroom | 20 GB | Logs, indexes, a pip upgrade, and a day that runs long. |

Recommended minimum free space on the volume that holds `~/.cache/powalert-wx`: **100 GB**. That is the 52 GB cache, a week of unverified files, and headroom. Less than about 80 GB free is tight: the cache alone is 52 GB, and the worker will not delete unverified files to make room.

The download from the sources is larger than the archive (12.2 GB/day, mostly ECMWF global messages before the crop). That is network, not disk. It does not accumulate.

Object storage grows by 3.69 GB/day and is not pruned. After a year that is about 1.35 TB. See PLAN.md for the B2 bill.

## 9. GEFS backfill

Free history is on AWS. ECMWF's free portal is not; do not expect a November backfill of ENS.

```bash
.venv/bin/python -m powalert_wx backfill-gefs --start 2026-11-01 --end 2026-11-28 --probe
.venv/bin/python -m powalert_wx backfill-gefs --start 2026-11-01 --end 2026-11-28
```

`--probe` only HEADs an early and a late index. The full backfill is on the order of 28 × 3 GB of GEFS download. It is resumable. Run it once, not from launchd.

## 10. Uninstall

```bash
sudo launchctl bootout system /Library/LaunchDaemons/com.powalert.wx.plist
sudo rm /Library/LaunchDaemons/com.powalert.wx.plist
rm -rf "$HOME/.cache/powalert-wx" "$HOME/Library/Logs/powalert-wx"
rm -f "$HOME/.config/powalert-wx/env"
```

Deleting the env file does not delete the bucket. The bucket is the archive. Do not delete it unless you mean to throw away the ensemble history. Removing the clone does not stop a daemon whose plist still points at it; bootout first.
