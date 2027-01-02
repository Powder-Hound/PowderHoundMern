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

`/pole` signup sends `utm_source=pole_sticker` and `from=pole`. Those values are stored on the user. They are not a Kit `src-*` tag, so `signupSource` stays `go` unless another known source is also present.

## Pole sticker requests

`POST /api/sticker-requests` requires `Authorization: Bearer <token>`. The signed-in user id comes from the token. Required body fields are `fullName`, `streetAddress`, `city`, `state`, `postalCode`, and `country`. Optional fields are `aptUnit`, `homeResort`, `socialHandle`, `utm_source`, `utm_medium`, `utm_campaign`, and `source` (defaults to `pole_sticker`). A second open request (`status: "received"`) for the same user returns `409`.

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

## Japan resorts

`data/japanResorts.json` is the Japan catalog. `scripts/seedJapanResorts.js` is dry-run by default. It upserts by stable `_id`, then by `resortName` + `Country: "Japan"`. Existing United States and Canada rows are left untouched.

```
node scripts/seedJapanResorts.js
```

`--write` performs the upserts. Do not run it against production until that write is approved.

```
node scripts/seedJapanResorts.js --write
```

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

Every morning storm text ends with `Reply STOP to opt out`. Consent on `/go` also says to reply STOP. When someone texts a keyword, Twilio should POST it here so the app records the opt-out and stops the next morning's SMS. Storm SMS is notifications only: no lodging, affiliate, or booking links.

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

`scripts/welcomeSmsCatchup.js` is dry-run by default. `--batch-size` defaults to `25`. `--dry-run` prints each batch with the user id, the resort-less segment, and the exact message text. It never prints phone numbers and sends nothing.

Resort-less segments:

- `zero_resorts_never_messaged` — alerts on, 0 resorts, no welcome / contact-card / nudge timestamp
- `zero_resorts_welcome_sent` — welcome MMS timestamp is set, still 0 resorts
- `zero_resorts_contact_card_sent` — catch-up contact card timestamp is set, still 0 resorts
- `zero_resorts_nudge_sent` — 0-resort nudge timestamp is set
- `has_resorts` — at least one resort is picked

`--audience=zero-resorts` is a separate audience for existing users who have phone alerts on and zero resorts picked. It uses:

```
PowAlert: You're signed up, but you haven't picked a mountain yet, so we can't text you when a storm shows up. Pick yours in 30 seconds: powalert.com/settings?section=hills Reply STOP to opt out.
```

That audience skips opted-out / STOP numbers, Twilio 21610 opt-outs, alerts-off rows, invalid phones, internal/test accounts, users who already have a resort, and users who already have `zero_resort_nudge_sent_at`.

```
node scripts/welcomeSmsCatchup.js --wave=1 --dry-run --batch-size 25
node scripts/welcomeSmsCatchup.js --wave=2 --dry-run --batch-size 25
node scripts/welcomeSmsCatchup.js --audience=zero-resorts --dry-run --batch-size 25
```

After this branch is deployed, run the dry-run from a Render Shell or an ephemeral shell on the API service. The process reads the service `MONGODB_URI`. Dry-run does not need Twilio credentials, `ENABLE_WELCOME_SMS_CRON`, `ENABLE_WELCOME_NUDGE_CRON`, or any other new env var. Do not pass `--live`.

```
node scripts/welcomeSmsCatchup.js --audience=zero-resorts --dry-run --batch-size 25
```

`--live` sends sequentially in the same batches. `--live` needs Colin's yes. Do not run it against production until that yes. Live sending refuses the 7:30 AM MT storm-alert window unless `--override-storm-window` is passed, and refuses hours outside 9 AM-7 PM America/Denver unless `--override-quiet-hours` is passed.

```
node scripts/welcomeSmsCatchup.js --wave=1 --live
node scripts/welcomeSmsCatchup.js --wave=2 --live
node scripts/welcomeSmsCatchup.js --audience=zero-resorts --live --batch-size 25
```

## Persistent SMS suppression and crew forwarding

See [SMS consent](docs/sms-opt-out.md). Storm emails and texts also support crew forwarding. Storm texts keep their existing STOP line and segment limits.
