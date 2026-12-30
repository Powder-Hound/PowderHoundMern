# SMS consent

Configure Twilio to POST form data to the public HTTPS endpoint at
`/api/webhooks/twilio/sms`. Set `TWILIO_WEBHOOK_URL` to the exact Console URL,
including the path, trailing slash if present and any query string. Production
rejects requests with HTTP 403 if the HTTPS URL is missing. Other environments
can reconstruct the URL from Express. Monitor `sms_webhook_signature_rejected`
for URL or signing configuration errors. Only development and test allow
`TWILIO_VALIDATE_SIGNATURE=false`.

Use the signing account's `TWILIO_AUTH_TOKEN`. Configure `TWILIO_ACCOUNT_SID`
and `TWILIO_PHONE_NUMBER` for alerts. Keep `TWILIO_WEBHOOK_SEND_REPLY=false`
when Twilio handles replies. Advanced Opt-Out events receive empty TwiML.
Clear stop requests take priority over START metadata. Resuming requires
a standalone START, YES or UNSTOP (case, whitespace and simple trailing
punctuation are ignored) or a signed START event.

## Storage

Allow reads, upserts and deletes in `smsSuppressions`. Each active block uses
the normalized phone as its indexed MongoDB `_id`. STOP and carrier error
21610 block the number before updating matching users. START clears matching
user flags before deleting the block. Retry failed webhooks after resolving
`sms_consent_update_failed`. The two writes are separate and partial failures
can leave a block active. Account deletion leaves the block in place.

Existing user flags still suppress sends through the legacy formatted phone
lookup. That regex can scan records. Before resuming alerts, reconcile prior
opt-outs and 21610 failures against later opt-ins. Backfill unresolved blocks
into both stores with their original timestamps. No backfill runs automatically.

## Sender review against de34fc4

The original service used only the configured sender. The middleware alone
had a hardcoded fallback. No active caller uses that fallback, so the shared
sender requires configuration to avoid sending from an unintended number.
The phone filter rejects empty digit strings and the formatter retains
international digits. The alert service passes phoneNumber alone, awaits
each segment and catches failures. Twilio Verify remains separate.

The API entry point and middleware already load dotenv. The cron starts from
the API and the standalone notification test initializes dotenv itself.
The shared sender reads configuration lazily. Future standalone scripts
must initialize their environment before sending.
