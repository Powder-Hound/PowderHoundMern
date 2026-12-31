# PowAlert API

Express and Mongo API for PowAlert, deployed on Render.

## Kit subscriber sync

Users with an email are synced to Kit (ConvertKit) v4 from the server after create, user update, and preference update. `/go` stays the only signup UI. This repo does not embed a Kit form.

Environment:

- `KIT_API_KEY` — sent as `X-Kit-Api-Key`. When unset, sync logs one line and makes no Kit calls.
- `KIT_WELCOME_SEQUENCE_ENABLED` — default off. Leave it unset or `false`. No sequence request is made until this is the string `true`.
- `KIT_WELCOME_SEQUENCE_ID` — `3002500`. Used only when the flag above is `true`.
- `KIT_BACKFILL_INTERVAL_MS` — optional gap between Kit calls during `--write` (default 250).

`POST /api/auth/signup` accepts these optional body keys. None are required. A missing or non-string value does not block signup:

- `ref`
- `utm_source`
- `from`

When none of those, and `emailSource`, names a known source (`go`, `linkedin`, `tiktok`, `instagram`, `x`, `facebook`, `calendar`, `optimizer`, `forecast-page`), the server stores `signupSource: "go"` because `/go` is the only signup UI. `emailSource` is not overwritten. `signupSource` is how a later backfill can tell the row came through create. Older rows without `signupSource` are not tagged `src-go`.

`scripts/kitBackfill.js` is dry-run by default. It reads users with an email and prints counts. Dry-run makes no Kit calls. `want-deals` stays 0: the user model has no deals preference, so that tag is never applied.

```
node scripts/kitBackfill.js
```

`--write` performs the upserts. --write needs Colin's yes. Do not run it against production until that yes. The write is rate-limited, idempotent, and resumes from `kitBackfillCursors`.

```
node scripts/kitBackfill.js --write
```

## Default stick and missing-stick backfill

New users default to a 6" stick (`alertThreshold.preferredResorts`). Existing rows that never stored a finite number keep the old 12" behavior: the API backfills those rows to 12 at startup, after Mongo connects and before alert crons are scheduled. A stored number, including 6 or 12, is left unchanged. The write is idempotent.

The same write can be run by hand:

```
npm run backfill:stick12
```

It reads `MONGODB_URI`, updates the raw `users` collection, and logs how many users it changed.

## User count stats

`GET /api/internal/stats/users` returns counts only (no user records). It is disabled unless `STATS_READ_TOKEN` is set and at least 32 characters. A disabled request is `404` and does not query Mongo. A configured request requires `Authorization: Bearer <STATS_READ_TOKEN>`.

`npm run stats:users` (`scripts/user-stats.js`) prints the same JSON. It reads `MONGODB_URI` and does not use `STATS_READ_TOKEN`, so it can be run once in a Render shell. It only runs `countDocuments`.

## Mid-mountain forecast points

Forty resorts store an optional `forecastPoint` (`lat`, `lon`, `elevationFt`, `label`, `source`). Daily Visual Crossing ingest uses that coordinate when lat and lon are set, and otherwise keeps querying `Latitude`/`Longitude`. Base coordinates are not moved.

Resort payloads used by the signed-in mountains page, `GET /api/resorts`, `GET /api/resorts/list`, and the public `GET /api/resorts/harvest` list include:

- `forecastElevationFt` — elevation of the point used for the forecast
- `forecastPointLabel` — `"mid-mountain"` or `"base"`

Dry-run (default) reads `data/resorts.json` and writes nothing:

```
node scripts/migrateForecastPoints.js
```

Apply is idempotent. It needs `MONGODB_URI` and both flags:

```
MONGODB_URI="$MONGODB_URI" node scripts/migrateForecastPoints.js --apply --confirm
```

Rollout: deploy this API first, then run the migration, then let the next Visual Crossing ingest (06:30 MST cron, or `POST /api/visual-crossing/update-all`) fetch the new points. Until the migration runs, ingest stays on the base coordinate and the API reports `forecastPointLabel: "base"`.

## Inbound SMS (STOP / START)

The morning storm text does not include a STOP line. Consent on `/go` already says to reply STOP. When someone texts a keyword, Twilio should POST it here so the app records the opt-out and stops the next morning's SMS.

In the Twilio console, on the PowAlert sender, set **A message comes in** to:

- Method: `POST`
- URL: `https://powderhoundmern.onrender.com/api/sms/inbound`
- Content type: `application/x-www-form-urlencoded`

Do not set that webhook from this repo. It is a Twilio console change.

The route checks `X-Twilio-Signature` with `TWILIO_AUTH_TOKEN` (the same token the send path already uses). A bad signature is `403`. STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, and QUIT set `notificationsActive.phone` to false and store `smsOptOut` (`status: "out"`, the keyword, and the time). START, and the standard Twilio opt-in keywords UNSTOP and YES, set the phone flag back to true and store `status: "in"`. The reply is empty TwiML (`<Response/>`) so Twilio's own opt-out reply is not sent twice. A recorded opt-out is skipped on the next morning send even if the phone flag is still true. Email and push are unchanged.
