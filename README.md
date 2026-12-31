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

## Twilio status callback

On the same PowAlert sender, set the status callback to:

- Method: `POST`
- URL: `https://powderhoundmern.onrender.com/api/sms/status`
- Content type: `application/x-www-form-urlencoded`

Do not set that callback from this repo. The route uses the same `X-Twilio-Signature` check as `/api/sms/inbound`. When Twilio reports error `21610` (unsubscribed recipient), the matching user is marked opted out: `smsOptOut` is `{ status: "out", keyword: "TWILIO_21610", at }` and `notificationsActive.phone` is false. Send-time `21610` rejections on storm alerts, welcome MMS, the 0-resort nudge, and the catch-up script record the same opt-out so the number is never retried.

Set `TWILIO_STATUS_CALLBACK_URL` to that public URL if outbound messages should include `statusCallback`. Leave it unset to omit the field. Tests and local envs work with it unset.

## Welcome MMS, 0-resort nudge, and catch-up

These jobs stay off until their flags are exactly `true`. Do not set the flags in this repo.

- `ENABLE_WELCOME_SMS_CRON` — default off. When `true`, a job every 5 minutes sends the welcome contact-card MMS to new signups.
- `ENABLE_WELCOME_NUDGE_CRON` — default off. When `true`, an hourly job sends the 24-hour 0-resort plain SMS.
- `WELCOME_SMS_DELAY_MINUTES` — default `5`. Flow 1 waits this long after `createdAt` so `/onboarding` and `/go` can finish picking hills.
- `WELCOME_SMS_MAX_AGE_HOURS` — default `24`. Flow 1 ignores older accounts, so turning the flag on later does not blast historical users.
- `POWALERT_VCARD_URL` — default `https://powalert.com/powalert.vcf`.
- `TWILIO_STATUS_CALLBACK_URL` — optional status callback URL on outbound messages.
- `WELCOME_SMS_CATCHUP_INTERVAL_MS` — default `1000`. Gap between live catch-up sends.

Welcome and nudge eligibility requires `notificationsActive.phone === true`, no recorded opt-out (`shouldSendStormSms`), and a valid US E.164 phone. Welcome and nudge bodies keep `powalert.com/go`. Every body keeps a STOP line.

`scripts/welcomeSmsCatchup.js` is dry-run by default. `--dry-run` prints the wave, body, whether the `.vcf` is attached, eligible count, skip counts, GSM-7 segment counts, up to 5 masked sample phones, and estimated cost. It sends nothing.

```
node scripts/welcomeSmsCatchup.js --wave=1
node scripts/welcomeSmsCatchup.js --wave=2 --dry-run
```

`--live` sends sequentially. `--live` needs Colin's yes. Do not run it against production until that yes. Live sending refuses the 7:30 AM MT storm-alert window unless `--override-storm-window` is passed, and refuses hours outside 9 AM-7 PM America/Denver unless `--override-quiet-hours` is passed.

```
node scripts/welcomeSmsCatchup.js --wave=1 --live
node scripts/welcomeSmsCatchup.js --wave=2 --live
```
