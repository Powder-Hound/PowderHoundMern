# Trip planner backend

The signed-out planner serves a season-versioned catalog, ranks resorts, and builds an itinerary from the submitted dates and party. It uses source links for pass access, road status, lessons, rentals and verified operators. Resorts with a published airport gateway get unpaid Google Flights and Kiwi search links. A fly trip needs at least two nights.

The pilot catalog and pending lodging seed cover 14 resorts, including Loveland on I-70.

## Flags

| Variable | Default | Effect |
| --- | --- | --- |
| `TRIP_PLANNER_ENABLED` | off | Exact value `true` mounts `/api/trips`. |
| `CHASE_ENGINE_ENABLED` | off | Exact value `true` adds the Chase context, preferences, and session endpoints when the trip planner is enabled. |
| `DUFFEL_MODE` | off | `mock` serves fixture stays. `test` requires a server-side `duffel_test_` token and serves a 503 stub. |
| `LODGING_LINKS_LIVE` | off | Exact value `true` allows approved planner URLs. |
| `CHASE_AFFILIATE_LIVE` | off | Exact value `true` enables approved Chase handoffs under the planner and Chase gates. |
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

## Chase storm context

`POST /api/trips/chase/context` accepts a JSON object with `alertRef` (22–64 base64url characters), optional `expectedRevision` (64 lowercase hex characters), and optional `resortSlug` (a pilot catalog slug). Omit `alertRef` for a resort-only lookup. Invalid fields and extra keys return HTTP 400. Either flag being off makes the endpoint return HTTP 404. The endpoint accepts up to 4 KiB of uncompressed JSON, allows 30 requests per IP per minute per server process, and sends `Cache-Control: no-store`.

The public context has these fields.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `1` |
| `alertRef` | Opaque 192-bit bearer reference minted on publication or on an eligible resort-only lookup. |
| `stormKey`, `stormRevision` | Pilot resort slug plus local storm start date, and a SHA-256 revision of normalized storm forecast content. A shifted peak within the same window can change the revision while preserving the key. |
| `resortSlug`, `timezone` | Pilot catalog slug and IANA timezone. |
| `targetDates` | Resort-local `start`, `end`, and nullable `peak` in YYYY-MM-DD. Notification records can omit the peak date. |
| `forecastIssuedAt`, `forecastCheckedAt`, `freshness` | UTC ISO timestamps or `null`, and `fresh`, `stale`, or `unknown`. The existing forecast policy marks checked data stale after 26 hours. |
| `evidence` | `peakInches`, `totalInches`, and nullable `stormRole`. |

- `ok` includes `context`. One eligible storm also returns `ok` on a resort-only lookup.
- `revised` includes the current `context` and `refresh: true`. Review the current dates and send its `stormRevision` as `expectedRevision` on the next lookup. The original reference retains its own expiry.
- `choose` includes up to eight public `options`, one per eligible storm key, for a resort-only lookup.
- `fallback` uses the same response for expired, unknown and mismatched references, ended storm windows, or requests without an eligible selection. Continue to the normal GO view or resort storm picker.

The isolated publication function takes a qualifying notification or storm-state record and a trusted resort slug, plus available forecast timestamps and normalized daily snapshots. The caller supplies the store and can configure expiry through `ttlMs` (72 hours by default). Mongo stores a SHA-256 digest and deduplicates by storm key and revision during the retention period. Only the successful insert returns the new raw capability. Identical replay retains the existing capability expiry. Resort-only lookups mint references against the latest eligible revision. Each reference expires with the source context or within 15 minutes. Mongo stores only SHA-256 digests in `chaseStormRefWindows`, atomically capped at 120 per storm revision per one-minute window across replicas. A full window returns the generic fallback. Create the digest lookup and TTL indexes before activation if automatic index creation is disabled. The background reader and durable source cursor remain separate from this resolver.

### Arrival coverage

Existing `/go?from=share&hill=…` share arrivals, `/go?resort=…&storm=…` or `day=…` storm arrivals, and dashboard resort entries have enough context to support a future server-issued `alertRef` handoff when an eligible storm is known. Their current parameters provide selection hints. The Phase 1 client does not issue or consume Chase references. Forecast signup links with `passes` and `hills`, optimizer preference handoffs, and plain `/go` arrivals have no storm capability. A known pilot resort can seed the picker.

The current storm SMS formatter links to the generic `https://powalert.com/dashboard` URL. A context-free SMS arrival that continues to GO falls back to the normal view or storm picker. Exact SMS one-click attribution is **UNKNOWN**. SMS delivery and copy are unchanged.

## Chase preferences and signed-out sessions

Both the planner and Chase engine flags must be on. `POST /api/trips/chase/session` accepts an empty body or `{}` with no credentials and returns HTTP 201 with `{ token, expiresAt, provisional: true }`. The opaque token lasts 24 hours and must be sent as `X-Chase-Session`. Session issuance allows five requests per client IP per minute per server process. Mongo stores the token digest, expiration and optional airport. The `chaseSessions.expiresAt` TTL index cleans up expired rows, and reads and updates enforce expiration independently.

`GET /api/trips/chase/preferences` and `PUT /api/trips/chase/preferences` return `{ tripPreferences }`. Signed-in callers use the existing Bearer token. The PUT body is `{ airport, airportConfirmed: true, party, passes? }`. Airport codes are normalized to uppercase and must be a pilot origin or verified pilot gateway. Party uses 1–20 planner rows with `role`, `sport`, `ability`, and `ageBand` for children. Passes use up to five known pass families or `none`. GET returns an empty object for accounts that have no saved preferences. The user subdocument is excluded from existing user reads and requires no migration.

Signed-out callers use the session header. Their PUT body is `{ airport, party? }` with the same airport and party validation. The response labels the values `provisional: true` and echoes the supplied party for client state. GET returns the stored airport if set and `provisional: true`. The client submits its provisional party in the existing plan request. A session-backed fly plan can omit `origin.airport` when the session has a saved airport. An explicit pilot airport takes precedence. The response adds `plan.chase.provisional: true`. The context endpoint adds `provisional: true` to each returned context or picker option for a valid session. An invalid or expired session produces a generic 404 on preferences and plan, and a fallback on context.

### JSON and logging isolation

The planner mount stays before the global JSON parser. The crew router enforces its own limits and returns sanitized errors before the global error handler can log or expose parser details. The deals feed parser stays before both, with the existing 256 KiB cap. Non-trip requests retain the pre-crew parser order and behavior. Morgan skips the Chase crew, context, session, preferences and signed redirect routes.

## Chase partner approvals and attribution

`CHASE_AFFILIATE_LIVE` defaults off. The redirect also requires `TRIP_PLANNER_ENABLED` and `CHASE_ENGINE_ENABLED`, with `LODGING_LINKS_LIVE` additionally required for lodging. Each flag requires the exact value `true`. Signing requires `CHASE_AFFILIATE_SIGNING_KEY` (a random 32-byte key encoded as 64 lowercase hexadecimal characters) and `CHASE_AFFILIATE_ENVIRONMENT` (a deployment identifier). Use separate signing keys and environment identifiers for each deployment. Rotating the key invalidates all outstanding handles.

Phase 1 approvals still use the resort slug and the existing approval command. The optional `chase` approval on a lodging row has its own exact destination and revision. Gear and referral approvals use `chaseAffiliateOffers`. No partner configuration ships with the backend. Run the Chase lodging validation offline with an approval file under your control.

```sh
node scripts/approve-trip-lodging.js --resort snowbird --approved-by Colin \
  --chase-approval /path/to/approval.json
```

Supply `partner`, `network`, `placement`, `market`, `environment`, a positive integer `revision`, private `evidence` documenting the approval and parameter policy, and a future ISO timestamp `expiresAt`. Also supply the exact minted `url`, its exact `allowedHosts`, explicit `redirectAllowed: true`, and the approved `retentionDays` for the click collection. Use `subIdMode: "aggregate"` for an exact URL handoff without a sub-ID. Use `subIdMode: "query"` with `subIdField` only when the partner has documented the exact parameter. Keep approvals inert when redirect permission is unknown. The same local `--apply --uri` option writes the Chase scope separately from Phase 1. Each applied revision must increase and rotates the opaque offer ID. Retire or revoke the approval to prevent redemption. Production promotion and index setup require separately authorized operations. Before activation create the declared offer lookup indexes and the `chaseAffiliateClicks.expiresAt` TTL index.

With both affiliate and lodging flags enabled, eligible overnight Chase plans look up the scoped approval on the selected resort’s lodging record. They append `{ kind: "lodging", method: "GET", path }` to `chase.actions` when the approval passes the redirect policy. The existing refresh-storm action remains available. With either gate off or no usable approval, the deterministic plan keeps its original bytes. `mintAffiliateAction` binds an approved offer to its deployment, market, placement and revision for up to five minutes. `GET /api/trips/chase/out/:action` requires same-origin, user-activated document navigation using Fetch Metadata headers. It rechecks the current approval and exact HTTPS host, records a minimal click, and returns a noncacheable 302 with a no-referrer policy. Invalid or expired handles, stale or revoked approvals, fixture and seed records, and storage failures return 404. The client can keep using direct resort checks. A query-mode destination receives only the generated `pa2_` sub-ID in the approved field, with the original URL otherwise preserved. Partner redirects, query parameters, account-level permissions and payout terms remain **UNKNOWN** pending written approval. Before activation, configure access logs to omit the redirect capability path.

### Import partner commissions

Normalize an approved manual export to UTF-8 CSV with this header.

```csv
partner,network,event_id,order_id,sub_id,currency,status,amount_minor
```

Use the configured partner and network keys, the transaction or adjustment ID for `event_id`, and an uppercase three-letter currency code. Use integer minor units in that currency and a status of `pending`, `completed`, `reversed` or `paid`. The importer makes reversals negative and reports net completed and paid amounts after reversals per currency, with pending separate. Normalize overlapping status snapshots to a single current contribution per transaction before import so the report does not count the same commission twice. Distinct adjustments need distinct event IDs. With no event ID, deduplication falls back to order ID plus status, or click sub-ID plus status when no order ID is available.

```sh
node scripts/import-chase-commissions.js --file /path/to/report.csv
```

Dry run validates the report and computes totals without opening Mongo or looking up clicks. Add `--apply --uri mongodb://127.0.0.1:27017/powalert_local` for local persist and reconciliation. Apply joins by documented sub-ID, partner and network within click retention. Missing and unmatched sub-IDs are stored with quarantine states and contribute to aggregate totals only. Re-importing the same event leaves its stored attribution and amount intact. A different row with the same event identity raises a conflict. Totals printed by the CLI describe the supplied report.

## Chase spend guardrails

`CHASE_LLM_MODE` accepts `off`, `batch`, or `live` and falls back to `off`. `batch` gates approved pre-generation and `live` gates on-demand work. Both need `TRIP_PLANNER_ENABLED=true` and `CHASE_ENGINE_ENABLED=true`. `CHASE_POOL_USD` defaults to zero and accepts unsigned decimal dollars with up to six fractional digits. Invalid or out-of-range settings resolve to zero. PR 8 has no generation or provider integration.

The budget service takes a trusted organization and project ID, a clock, and current operator policy. The Mongo store requires transactions, so use a replica set or sharded cluster. Each admission reserves the cold cost at the approved input ceiling and a 600-token output ceiling, plus any separately billable amount supplied by the trusted caller. Pricing specifies a version, verification and expiry timestamps, and integer microdollar rates per million input, cached-input, and output tokens for each approved model and tier. Web search has zero allocation. All persisted amounts are integer microdollars.

The pool is clamped to confirmed funding within its start and end timestamps. The default monthly allocations for December through May are 8%, 17%, 22%, 20%, 14%, and 4% of the pool. Other months default to zero and unused monthly capacity does not carry forward. The UTC daily ceiling is the lesser of 15% of that month's allocation or 2% of the pool. The stable-storm ceiling across revisions is the lesser of 5% of the month or 1% of the pool. Approved pre-generation additionally requires a separate monthly allocation, which defaults to zero. The ledger caps daily admissions at three per account or anonymous session and ten per IP. Confirmed failures return spend capacity while the admission still counts against those abuse limits. Callers supply opaque actor keys and a rotating keyed hash of the IP determined by trusted proxy handling. Endpoint burst limits belong at the future dispatch entry point.

Admission counts spend plus held reservations. Crossing 50%, 75%, or 90% of either monthly or pool capacity returns internal warning events. At 75% the service pauses speculative admissions. At 90% live admissions return a cache-or-template decision for the future caller. A lowered limit blocks new admissions while previously reserved charges can settle using their recorded rates and original buckets. Before dispatch, `beginSubmit` checks current switches, reconciliation freshness, pricing, and the reservation's UTC day. Use a stable job ID and call `beginSubmit` once. It marks the outcome unknown before dispatch so a lost response or a worker crash keeps the reserve held. Finalize with actual usage, release an undispatched reservation, or release an unknown submission only after confirmed rejection. An actual charge above its reserve is recorded and freezes subsequent admissions in that scope.

The Mongo usage ledger requires a transaction-capable replica set or sharded cluster through mongos. The store probes topology and logical-session support once per 60-second cache window and coalesces concurrent probes. Unsupported topology, an unknown result, or a failed probe denies admission with `txn_unsupported`. Counter increments are single-document conditional writes. Reservation spans the job plus pool, month, day, storm, actor, IP and optional probe counters, so it needs one transaction to commit or roll back together. Submission and settlement also use the transaction boundary to keep job state and shared counters consistent.

The policy can stop dispatch immediately via the kill switch or circuit state. Circuit state covers incident signals such as sustained provider errors, pricing mismatch, or invalid outputs when they become available. An approved cooldown window can admit one bounded probe per operator-supplied probe ID through normal caps. Missing or stale reconciliation, unavailable pricing, ledger errors, and the kill switch fail closed. Keep policy and switches consistent across workers. Funding, provider project permissions, and verified effective prices remain **UNKNOWN** until operator approval.

Run reconciliation against local snapshots with fake usage rows.

```sh
node scripts/reconcile-chase-usage.js /path/to/fixture.json
```

Supply `orgId`, `projectId`, `ledger` jobs and `provider` rows. Each row has a `scope` equal to the JSON string of the two-element organization/project array, and a `jobId`. Provider rows include integer `actualMicros` and optionally `providerRequestId`. The script runs read-only and reports missing, unmatched, duplicate, unsettled, and mismatched usage for that scope. Exit codes are 0 for a clean comparison, 1 for drift, and 2 for a command or input error. Reconcile unknown outcomes with confirmed evidence through the ledger before considering another submission.

## Chase Responses phrasing

With both Chase flags enabled, `CHASE_LLM_MODE=live` and a positive `CHASE_POOL_USD` allow the Chase plan route to use an explicitly injected enrichment service. A cache miss returns the deterministic plan with `chase.enrichment.reason: "pending"` while a bounded job runs. A subsequent plan request can pick up `chase.enrichment.choices`, an ordered list of `factId`, `phraseId`, and `text` entries. The original forecast note, verified values and plan eligibility remain authoritative. A failed job returns a reason alongside the deterministic plan. Mode off and a zero pool preserve the deterministic response byte for byte.

The prompt allowlist contains the verified storm window start and end dates and approved phrase templates. The server validates the strict output and renders each line from the matching template and date. Booking, passes, travel, terrain, snow amounts, prices, partner data and personal fields stay outside this request. Job keys digest the storm, revision, verified phrasing facts, selected dates, freshness timestamp, resort, locale and versioned policy inputs. The stored result contains only the validated choices or a reason code. Job reuse ends at the earliest forecast or storm deadline and after at most 24 hours. A Mongo lease and the unique job key collapse work across replicas. The `chaseBriefJobs.expiresAt` TTL index removes expired rows. Active revision and the kill switch are checked before dispatch, publication and reuse.

A pilot composition supplies `enrichChase` and `chaseAdmission` to `mountTripPlanner`. Create the service with the approved model and tier, the PR 8 budget service, and a transport. `chaseAdmission` supplies trusted budget identity inputs such as the opaque actor key and rotated IP hash. The optional real transport takes `apiKey` from caller-managed server configuration and is constructed only by an explicit pilot composition. The current application startup has no provider composition. Model approval, project configuration, provider behavior and customer-facing copy approval remain **UNKNOWN** until the separate pilot.

The PR 8 ledger reserves before dispatch and settles reported usage even when the output fails validation or the revision changes. The job retries confirmed rate-limit rejections at most twice, with budget and revision checks before retry. A confirmed rejection releases the reservation. Timeout and ambiguous provider failures retain it for reconciliation. Missing usage keeps the reservation held and prevents successful publication.

## Chase batch pre-generation

Run `node scripts/run-chase-pregen.js` for a dry run. Writes require `--write` in addition to the planner and Chase engine switches, `CHASE_LLM_MODE=batch`, a positive `CHASE_POOL_USD`, and `CHASE_PREGEN_ENABLED=true` (default off). The standalone command has no provider or database composition and exits with a no-op message. A future operator-owned entry point can inject the dependencies into `runChasePregen`. No schedule is registered.

SPEC §4 caps the first rollout at three storms, five hubs per storm and two verified resort candidates per hub. The optional `maxStorms`, `maxHubs` and `maxResorts` settings can lower those limits. Composition supplies one generic party with no pass assumptions, plus the latest storm revision, storm start time, the time that revision became stable and measured demand. Timestamps use epoch milliseconds. The source and unit of demand must match the approved threshold. `minLeadMs`, `minStableMs` and `minDemand` are required positive integers. The measured thresholds, demand source, approved model and provider eligibility are **UNKNOWN**. Set `providerApproved: true` only after approval. Each sweep also requires explicit positive `maxJobs` and `maxReserveMicros` limits. The existing budget adds its shared caps, automatic speculative pause and separate pre-generation allocation, which defaults to zero.

The injected `listStorms()` returns ranked candidate inputs with `stormKey`, `stormRevision`, `startsAt`, `stableSince`, `demand`, and `hubs`. Each hub supplies `resorts` entries containing a verified marker and a deterministic `plan`. Supply `readActiveStorm(stormKey)` for revision and expiry checks and a trusted worker identity for budget admission. The sweep ranks qualified storms by demand, then earliest start. Identical facts for the same revision, model and resort collapse across hub combinations. The JSONL lines carry opaque IDs and the same allowlisted dates and strict output schema used for live phrasing. Each line has its own cold reservation at the configured `batch` tier. Provide verified effective Batch rates in the pricing table. Settlement uses those already-discounted rates once and counts input at the cold rate.

A subsequent write sweep polls outstanding journals. Set `cancel: true` in the injected runner to request cancellation without starting new batches. At the 24-hour deadline the runner stops accepting phrasing and cancels any known pending batch. Results from superseded revisions, failed or cancelled batches and expired jobs are discarded. Confirmed unbilled lines release reservations. Billed lines settle even if their result cannot be served. Missing or duplicate result lines and unknown submits retain unresolved reservations until reconciliation can establish their billing outcome. Quarantine records retain opaque orphan identifiers only.

The batch transport seam takes a stable application batch ID for `createBatch`, `getBatch`, `readResults` and `cancelBatch`. TODO before a separately approved provider pilot: implement lookup by application ID after ambiguous submission, normalized immutable terminal snapshots and idempotent cancellation. Tests provide the only adapter. The journal in `chaseBriefBatches` persists beyond the phrasing cache TTL. Batch-mode plan reads use only valid cached results, and live mode can reuse this cache when the pre-generation flag is enabled.

`node scripts/reconcile-chase-usage.js <fixture.json>` accepts an optional `batches` array alongside the ledger and provider snapshots. The report includes quarantined orphan IDs, journal and ledger drift, total settled Batch microdollars, and distinct results first used by a Chase plan. Cost per used result divides all settled Batch spend, including discarded and rejected copy, by the number of distinct results used. When no result was used, it reports null. The command is read-only.
