# SMS consent

Twilio should POST form data to the existing signed endpoint
POST /api/sms/inbound and delivery failures to POST /api/sms/status.
This extends the inbound STOP handling already on main. There is no second
inbound webhook.

Both endpoints require a valid Twilio signature using TWILIO_AUTH_TOKEN.
By default they reconstruct the public URL from Render's proxy headers.
Optionally set TWILIO_WEBHOOK_URL to the exact HTTPS URL of
https://powderhoundmern.onrender.com/api/sms/inbound to pin signature
validation for inbound messages. TWILIO_STATUS_CALLBACK_URL remains the
optional status callback attached to outgoing messages.

Keep TWILIO_WEBHOOK_SEND_REPLY unset or false when Twilio sends confirmations.
Twilio Advanced Opt-Out events always receive empty TwiML. Clear opt-out
requests take priority over resubscribe requests.

## Storage

User consent stays in the existing users.smsOptOut field and
notificationsActive.phone. The separate smsSuppressions collection stores one
block per normalized phone number, including unknown numbers. It survives
account deletion. Account deletion also copies an existing user opt-out into
this collection before deleting the account. Only a signed START, YES or
UNSTOP clears the block.

Existing opt-outs on user records are checked before every shared SMS send,
so no migration is required. Historical carrier opt-outs that were never
recorded have not been backfilled.

Storm, welcome and catch-up messages use the shared sender. Twilio MMS and
status callbacks are preserved. Twilio Verify login codes remain separate.
Allow database reads, upserts and deletes on smsSuppressions. The two stores
are updated separately, and writes are ordered so a partial failure keeps
messages blocked.

Legacy formatted phone numbers are matched with a regular expression, which
can scan user records. Out-of-order webhook deliveries are not fully ordered.
