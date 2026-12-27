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

## User count stats

`GET /api/internal/stats/users` returns counts only (no user records). It is disabled unless `STATS_READ_TOKEN` is set and at least 32 characters. A disabled request is `404` and does not query Mongo. A configured request requires `Authorization: Bearer <STATS_READ_TOKEN>`.

`npm run stats:users` (`scripts/user-stats.js`) prints the same JSON. It reads `MONGODB_URI` and does not use `STATS_READ_TOKEN`, so it can be run once in a Render shell. It only runs `countDocuments`.
