# Resort dedupe merge list

Scanned 327 resorts from the public harvest joined to `data/resorts.json` (name, state, city, website, coordinates, pass flags).

**CERTAIN groups: 9. REVIEW groups: 3.** Only CERTAIN groups are written by `scripts/dedupeResorts.js --write`. REVIEW groups are not merged.

**Follower counts in this file are not production counts.** This environment has no Mongo read access. Every id below is `unknown`, and the keeper was chosen as if followers were tied. Colin needs to run the dry-run against production before `--write`. If a dropped id has more followers, the dry-run keeps that id instead and `--write` stops until `--accept-live-keepers`.

## Columns

The CSV twin `docs/resort-dedupe-merge-list.csv` has: group, kept id, kept name, dropped ids, dropped names, confidence, reason, followers on each id, followers remapped, other references remapped by collection.

## Groups

| group | kept id + name | dropped id(s) + name(s) | confidence | reason | followers on each id | followers remapped | other references remapped |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 66eb1b97cbd1c8aacee63a84 Arapahoe Basin | 67b0fae68ff4e2851cea446a Arapahoe Basin Ski Area | CERTAIN | Same resort in Colorado (Dillon): normalized name "arapahoe basin", 0.04 km apart, same website host arapahoebasin.com. Pass flags for 2026-27 are Ikon true, Epic false, Indy false, Mountain Collective false. Source: https://www.ikonpass.com/en/destinations/arapahoe-basin (Ikon Pass and Ikon Base Pass are unlimited, no blackouts). Kept Arapahoe Basin (66eb1b97cbd1c8aacee63a84): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 1, coordinates yes, Expedia no, profile fields 3), then the oldest id. | 66eb1b97cbd1c8aacee63a84 Arapahoe Basin: unknown; 67b0fae68ff4e2851cea446a Arapahoe Basin Ski Area: unknown | unknown — prod dry-run required | users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required. |
| 2 | 66eb1b97cbd1c8aacee63ac7 Lost Trail Powder Mountain | 67b0fae68ff4e2851cea44aa Lost Trail - Powder Mtn | CERTAIN | Same resort in Montana (Sula / Conner): normalized name "lost trail powder mountain", 0.89 km apart, same website host losttrail.com. Pass flags: Indy true is confirmed for 2026-27 at https://www.indyskipass.com/our-resorts/lost-trail-powder-mountain and on the partner directory https://www.indyskipass.com/our-resorts. The other row is blank, so the union keeps Indy. Kept Lost Trail Powder Mountain (66eb1b97cbd1c8aacee63ac7): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 1, coordinates yes, Expedia no, profile fields 3), then the oldest id. | 66eb1b97cbd1c8aacee63ac7 Lost Trail Powder Mountain: unknown; 67b0fae68ff4e2851cea44aa Lost Trail - Powder Mtn: unknown | unknown — prod dry-run required | users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required. |
| 3 | 66eb1b97cbd1c8aacee63a9f Mount Baker | 67b0fae68ff4e2851cea44c0 Mt. Baker | CERTAIN | Same resort in Washington (Bellingham / Deming): normalized name "mount baker", 9.66 km apart, same website host mtbaker.us. Kept Mount Baker (66eb1b97cbd1c8aacee63a9f): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 0, coordinates yes, Expedia no, profile fields 3), then the oldest id. | 66eb1b97cbd1c8aacee63a9f Mount Baker: unknown; 67b0fae68ff4e2851cea44c0 Mt. Baker: unknown | unknown — prod dry-run required | users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required. |
| 4 | 66eb1b97cbd1c8aacee63aeb Mt. Rose Ski Tahoe | 67b0fae68ff4e2851cea44c4 Mt. Rose - Ski Tahoe | CERTAIN | Same resort in Nevada (Reno): normalized name "mount rose ski tahoe", 0.19 km apart, same website host mtrose.com. Kept Mt. Rose Ski Tahoe (66eb1b97cbd1c8aacee63aeb): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 0, coordinates yes, Expedia no, profile fields 3), then the oldest id. | 66eb1b97cbd1c8aacee63aeb Mt. Rose Ski Tahoe: unknown; 67b0fae68ff4e2851cea44c4 Mt. Rose - Ski Tahoe: unknown | unknown — prod dry-run required | users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required. |
| 5 | 66eb1b97cbd1c8aacee63a7a Nordic Valley | 67b0fae68ff4e2851cea44c9 Nordic Valley Resort | CERTAIN | Same resort in Utah (Eden): normalized name "nordic valley", 2.64 km apart, websites nordicvalley.com vs nordicvalley.ski. Kept Nordic Valley (66eb1b97cbd1c8aacee63a7a): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 0, coordinates yes, Expedia no, profile fields 3), then the oldest id. | 66eb1b97cbd1c8aacee63a7a Nordic Valley: unknown; 67b0fae68ff4e2851cea44c9 Nordic Valley Resort: unknown | unknown — prod dry-run required | users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required. |
| 6 | 66eb1b97cbd1c8aacee63ab8 Red River Ski Area | 67b0fae68ff4e2851cea44db Red River | CERTAIN | Same resort in New Mexico (Red River): normalized name "red river", 0.11 km apart, same website host redriverskiarea.com. Pass flags: Indy false. Red River Ski Area is not on the 2026-27 Indy directory https://www.indyskipass.com/our-resorts. Enchanted Forest XC is the only Red River, NM partner (https://www.indyskipass.com/our-resorts/enchanted-forest-xc). Kept Red River Ski Area (66eb1b97cbd1c8aacee63ab8): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 0, coordinates yes, Expedia no, profile fields 3), then the oldest id. | 66eb1b97cbd1c8aacee63ab8 Red River Ski Area: unknown; 67b0fae68ff4e2851cea44db Red River: unknown | unknown — prod dry-run required | users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required. |
| 7 | 66eb1b97cbd1c8aacee63ab9 Sipapu Ski & Summer Resort | 67b0fae68ff4e2851cea44e3 Sipapu Ski Resort | CERTAIN | Same resort in New Mexico (Vadito): "sipapu" is the core name, 29.08 km apart, same website host sipapu.ski. Kept Sipapu Ski & Summer Resort (66eb1b97cbd1c8aacee63ab9): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 0, coordinates yes, Expedia no, profile fields 3), then the oldest id. | 66eb1b97cbd1c8aacee63ab9 Sipapu Ski & Summer Resort: unknown; 67b0fae68ff4e2851cea44e3 Sipapu Ski Resort: unknown | unknown — prod dry-run required | users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required. |
| 8 | 66eb1b97cbd1c8aacee63a9e Stevens Pass | 67b0fae68ff4e2851cea44f3 Stevens Pass Resort | CERTAIN | Same resort in Washington (Skykomish): normalized name "stevens pass", 0.04 km apart, same website host stevenspass.com. Pass flags agree (Ikon=false, Epic=true, Indy=false, Mountain Collective=false). Kept Stevens Pass (66eb1b97cbd1c8aacee63a9e): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 1, coordinates yes, Expedia no, profile fields 3), then the oldest id. | 66eb1b97cbd1c8aacee63a9e Stevens Pass: unknown; 67b0fae68ff4e2851cea44f3 Stevens Pass Resort: unknown | unknown — prod dry-run required | users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required. |
| 9 | 66eb1b97cbd1c8aacee63ad7 Whiteface Mountain | 67b0fae68ff4e2851cea450e Whiteface Mountain Resort | CERTAIN | Same resort in New York (Wilmington): normalized name "whiteface mountain", 1.20 km apart, same website host whiteface.com. Kept Whiteface Mountain (66eb1b97cbd1c8aacee63ad7): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 0, coordinates yes, Expedia no, profile fields 3), then the oldest id. | 66eb1b97cbd1c8aacee63ad7 Whiteface Mountain: unknown; 67b0fae68ff4e2851cea450e Whiteface Mountain Resort: unknown | unknown — prod dry-run required | users.resortPreference.resorts; users.alertThreshold (only if it contains a resort id); forecastSnapshots.resortId; resortWeatherData.resortId; expediaLinks.resortId; notifications.resortId; stormAlertStates.resortId; obsDaily.resortId; forecastIngestRuns.failedIds; admin_audit.filters. Counts: not queried — prod dry-run required. |
| 10 | 67b0fae68ff4e2851cea4466 Alpental | 66eb1b97cbd1c8aacee63aa0 The Summit at Snoqualmie | REVIEW | Not auto-merged. The Summit at Snoqualmie and Alpental share website host summitatsnoqualmie.com and city Snoqualmie Pass (coordinates are 986.54 km apart, which looks like a bad geocode), and the names are different areas or an operator umbrella. Kept Alpental (67b0fae68ff4e2851cea4466): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 1, coordinates yes, Expedia no, profile fields 2), then the oldest id. Suggestion only; REVIEW groups are not written. | 67b0fae68ff4e2851cea4466 Alpental: unknown; 66eb1b97cbd1c8aacee63aa0 The Summit at Snoqualmie: unknown | 0 (not written) | not written (REVIEW) |
| 11 | 66eb1b97cbd1c8aacee63a93 Big Bear Mountain Resort | 66eb1b97cbd1c8aacee63a94 Snow Summit | REVIEW | Not auto-merged. Snow Summit and Big Bear Mountain Resort share website host bigbearmountainresort.com and city Big Bear Lake (2.76 km apart), and the names are different areas or an operator umbrella. Kept Big Bear Mountain Resort (66eb1b97cbd1c8aacee63a93): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 1, coordinates yes, Expedia no, profile fields 3), then the oldest id. Suggestion only; REVIEW groups are not written. | 66eb1b97cbd1c8aacee63a93 Big Bear Mountain Resort: unknown; 66eb1b97cbd1c8aacee63a94 Snow Summit: unknown | 0 (not written) | not written (REVIEW) |
| 12 | 67b0fae68ff4e2851cea447b Boston Mills | 67b0fae68ff4e2851cea447e Brandywine | REVIEW | Not auto-merged. Boston Mills and Brandywine share website host bmbw.com and city Peninsula (2.53 km apart), and the names are different areas or an operator umbrella. Kept Boston Mills (67b0fae68ff4e2851cea447b): follower counts were unavailable and treated as a tie, then richness (snapshots 0, pass flags 1, coordinates yes, Expedia no, profile fields 2), then the oldest id. Suggestion only; REVIEW groups are not written. | 67b0fae68ff4e2851cea447b Boston Mills: unknown; 67b0fae68ff4e2851cea447e Brandywine: unknown | 0 (not written) | not written (REVIEW) |

## Collections and fields the migration remaps

| collection | field | what happens |
| --- | --- | --- |
| users | `resortPreference.resorts` | Followed resorts. Remapped and de-duplicated so a user follows the kept id once. |
| users | `alertThreshold` | Global snowfall thresholds, not a per-resort map. Walked so an unexpected per-resort value is remapped. No SMS copy is edited. |
| forecastSnapshots | `resortId` | Unique per source, resort, issue time or run day, and target date. A colliding vintage on the kept id is kept and the dropped row is deleted. |
| resortWeatherData | `resortId` | Live Visual Crossing forecast. If both ids have a row, the newer lastChecked survives on the kept id. |
| expediaLinks | `resortId` | Creator links. Link URLs are unioned onto one document for the kept id. |
| notifications | `resortId` | Alert history. resortId is remapped. Message text is not rewritten. |
| stormAlertStates | `resortId` | Per-user storm memory. resortId only. If the kept id already has the same user and storm start, the dropped row is deleted. |
| obsDaily | `resortId` | Observation archive. Unique per resort, source, and date. The kept id's row wins a collision. |
| forecastIngestRuns | `failedIds` | String resort ids inside failedIds are remapped and de-duplicated. |
| admin_audit | `filters` | CRM audit filters that stored a resort id are remapped. |

Contest fields (`contestEnteredAt`, `entries`, `refCode`) and CRM rows do not store a resort id of their own. Followed resorts on the user are `resortPreference.resorts`. There is no game collection in this API. A dry-run also counts any other collection that has a `resortId` or `resortPreference.resorts` value in the dropped set, and remaps a plain `resortId` if one shows up.

## Pass flags

Arapahoe Basin is set from the 2026-27 Ikon destination page. Lost Trail Indy is confirmed on the Indy partner list. Red River Ski Area is not on that directory, so Indy is set false. Any other blank-versus-flagged pair is a union. Stevens Pass already agrees (Epic on both rows).

- **Arapahoe Basin:** Arapahoe Basin: Ikon=true, Epic=false, Indy=false, Mountain Collective=false; Arapahoe Basin Ski Area: Ikon=true, Epic=false, Indy=false, Mountain Collective=true. Written from https://www.ikonpass.com/en/destinations/arapahoe-basin: Ikon=true, Epic=false, Indy=false, Mountain Collective=false.
- **Lost Trail Powder Mountain:** Lost Trail Powder Mountain: Ikon=false, Epic=false, Indy=true, Mountain Collective=false; Lost Trail - Powder Mtn: Ikon=false, Epic=false, Indy=false, Mountain Collective=false. Indy confirmed at https://www.indyskipass.com/our-resorts/lost-trail-powder-mountain. Written: Ikon=false, Epic=false, Indy=true, Mountain Collective=false.
- **Red River Ski Area:** Red River Ski Area: Ikon=false, Epic=false, Indy=false, Mountain Collective=false; Red River: Ikon=false, Epic=false, Indy=false, Mountain Collective=false. Indy set false. Not on https://www.indyskipass.com/our-resorts. Enchanted Forest XC is the only Red River, NM partner (https://www.indyskipass.com/our-resorts/enchanted-forest-xc). Written: Ikon=false, Epic=false, Indy=false, Mountain Collective=false.
- **Stevens Pass:** Stevens Pass: Ikon=false, Epic=true, Indy=false, Mountain Collective=false; Stevens Pass Resort: Ikon=false, Epic=true, Indy=false, Mountain Collective=false. Union result: Ikon=false, Epic=true, Indy=false, Mountain Collective=false.

## PowAlertClient catalog

`Powder-Hound/PowAlertClient` `src/data/resort-catalog.json` commits the same nine duplicate ids (Nordic Valley, Arapahoe Basin, Stevens Pass, Mount Baker, Red River, Sipapu, Lost Trail, Whiteface, Mt. Rose) plus the three REVIEW pairs (Alpental / The Summit at Snoqualmie, Big Bear Mountain Resort / Snow Summit, Boston Mills / Brandywine). The Arapahoe chips disagree there too: `arapahoe-basin` is MountainCollective+Indy, and `arapahoe-basin-colorado` is Ikon+MountainCollective. This PR does not edit that repo. The client file needs the same dedupe, or the app will keep offering both chips.

## Aliases

CERTAIN dropped ids alias to the kept id in `resolveResortId` before resort, weather, Expedia, archive, notification create, CRM, and followed-resort lookups. Notification create only swaps the resort id. It does not change alert copy, the alert cron, `stormAlertGate`, or `weatherAlertService`. A follower or client that still sends the old id gets the kept resort. Deleting an alias id does not delete the kept resort. REVIEW ids are not aliases. The data migration still rewrites stored ids; the alias covers callers that have not updated.

## Scanned and kept apart

These share a normalized name or sit near each other and are different resorts. They are not CERTAIN or REVIEW groups.

- Crystal Mountain, Washington (`66eb1b97cbd1c8aacee63a9d`, Enumclaw) and Crystal Mountain, Michigan (`66eb1b97cbd1c8aacee63ae1`, Thompsonville). Same name, different states, different websites.
- Alpine Valley Resort, Wisconsin; Alpine Valley, Ohio; Alpine Valley Ski Area, Michigan.
- Magic Mountain, Vermont and Magic Mountain Ski Area, Idaho.
- Powder Ridge Park, Connecticut and Powder Ridge Ski Area, Minnesota.
- Jack Frost and Big Boulder, Pennsylvania, share jfbb.com and are separate hills about 6 km apart.
- Alta and Snowbird, Deer Valley and Park City, Steamboat and Howelsen Hill, Solitude and Brighton, Holiday Valley and Holimont, Sugar Bowl and Donner Ski Ranch are neighbors with different names and websites.

## Commands

Dry-run (default, no writes). With `MONGODB_URI` this reads production and prints real follower and reference counts:

```bash
node scripts/dedupeResorts.js
```

Write, after the dry-run keeper ids match this list. Writes a JSON backup of affected documents first:

```bash
node scripts/dedupeResorts.js --write
```

If the dry-run says a dropped id has more followers than the kept id in this list, `--write` exits without changes. Apply that live choice only after reviewing it:

```bash
node scripts/dedupeResorts.js --write --accept-live-keepers
```

