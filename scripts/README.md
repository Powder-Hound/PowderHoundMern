# scripts

## dedupeResorts.js

Dry-run is the default. `--write` is the only mode that changes MongoDB. `--verify` is read-only.

`RESORT_DEDUPE_HIDE=true`, and any delete of the dropped resort documents, **must not run before the `--write` migration has completed.** Hiding or deleting those ids first leaves followers and the alert cron pointing at hills that are no longer listed.

Order:

1. Deploy with `RESORT_DEDUPE_HIDE` unset.
2. `node scripts/dedupeResorts.js` (production dry-run, no writes).
3. Colin yes.
4. `node scripts/dedupeResorts.js --write`
5. `node scripts/dedupeResorts.js --verify` (must exit 0).
6. Only then set `RESORT_DEDUPE_HIDE=true`.

`--verify` scans `users.resortPreference.resorts`, `users.alertThreshold`, and `notifications.resortId` for the 9 dropped ids. If any remain it prints the counts and exits non-zero.
