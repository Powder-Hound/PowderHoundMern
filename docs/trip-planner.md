# Trip planner backend

The signed-out planner serves a season-versioned catalog, ranks resorts, and builds an itinerary from the submitted dates and party. It uses source links for pass access, road status, lessons, rentals and verified operators. Resorts with a published airport gateway get unpaid Google Flights and Kiwi search links. A fly trip needs at least two nights.

The pilot catalog and pending lodging seed cover 14 resorts, including Loveland on I-70.

## Flags

| Variable | Default | Effect |
| --- | --- | --- |
| `TRIP_PLANNER_ENABLED` | off | Exact value `true` mounts `/api/trips`. |
| `DUFFEL_MODE` | off | `mock` serves fixture stays. `test` requires a server-side `duffel_test_` token and serves a 503 stub. |
| `LODGING_LINKS_LIVE` | off | Exact value `true` allows approved planner URLs. |
| `VITE_TRIP_PLANNER` | off | Controls the planner UI in the client. |
| `VITE_TRIP_PLANNER_FIXTURES` | off | Client value `1` replays bundled backend plans. |
| `VITE_TRIP_PLANNER_MOCK_STAYS` | off | Client value `1` shows sandbox stays when the server or fixture offers them. |

Startup rejects tokens with the `duffel_live_` prefix. The planner and adapter make no supplier calls.

## Run locally

Run the tests and export the shared fixtures from the backend checkout.

```sh
npm test
node scripts/export-trip-fixtures.js
```

The exporter writes five `{ plan }` responses, `scenario-requests.json`, `resorts.json` and `lodging-links.json` to the workspace's `shared-fixtures/` using a fixed timestamp. Copy the JSON files into the client’s `src/tripPlanner/fixtures/` to refresh preview mode. Tests use in-memory HTTP streams and fixture data.

To serve only the planner locally, start Express with the mock stays adapter. This avoids starting the main server's scheduled jobs and connecting to Mongo.

```sh
node --input-type=module <<'JS'
import express from 'express';
import { mountTripPlanner } from './api/trips.routes.js';

const app = express();
app.use(express.json());
mountTripPlanner(app, { TRIP_PLANNER_ENABLED: 'true', DUFFEL_MODE: 'mock' });
app.listen(5050, '127.0.0.1');
JS
```

`GET /api/trips/resorts`, `POST /api/trips/plan` and `GET /api/trips/lodging-links` are public. Mock stays use `POST /api/trips/stays/search`, `/quote` and `/book`. Send `confirm: true`, the reviewed quote ID and a fixture guest such as `{ "synthetic": true }` to book. A changed or expired quote returns HTTP 409 and includes a replacement quote while the rate remains available. Review and confirm the replacement ID in a separate request. The optional `Idempotency-Key` header defaults to the quote ID. Booking state and rate limits are in memory and reset on restart.

## Catalog and planning limits

Catalog facts include an issuer or official source and a verification flag. An unverified fact has a null `verifiedAt`. Published pass-family membership is separate from a traveler's entitlement. The request has no exact product, remaining days or reservation data, so the planner asks travelers to check. Indy lists Loveland. Other unconfirmed memberships stay unknown. The Mountain Collective’s published 2026/27 roster excludes Arapahoe Basin and Palisades Tahoe. Unchecked templated lessons, rentals and map pages are marked unverified. Lesson age bands are populated only when reviewed. Approximate map centers are used for mock stays search. Operating dates and property-to-lift access remain checks.

Storm dates come from the request. Road and resort checks point to official sources for current conditions. The itinerary leaves flight schedules, lodging availability and prices, and winter transfer times for the traveler to verify.

## Approve an Expedia Creator link

Planner approvals live in `tripLodgingLinks`. The existing Dashboard query and resort population expose legacy `expediaLinks` documents. A separate collection keeps planner approvals out of those reads and allows stable slug-based lookup without a resort ID migration. Missing approval rows fall back to the checked-in 14-resort seed. The public endpoint omits URLs unless approval and the live flag are both present, and a fixture plan keeps its lodging action pending.

Once Colin has re-minted and reviewed a Creator URL, dry-run the update. Replace the sample code before applying it.

```sh
node scripts/approve-trip-lodging.js \
  --resort snowbird --url https://expedia.com/affiliate/REPLACE_ME --approved-by Colin
```

Add `--apply --uri mongodb://127.0.0.1:27017/powalert_local` to write to a local database. A URI without `--apply` is rejected. The CLI checks the URL format offline and writes the exact approved URL.

## Open items

- Seller-of-travel review before in-app booking or a commercial launch.
- Duffel sandbox replay and live mode review, including payment, cancellation and servicing. The test adapter remains a stub.
- Expedia Creator re-mint, approval and review before lodging activation.
