# Follow-on: Render missed-day check

This is not wired into the Node app. Nothing in this PR changes Render, `cron/`, or `ENABLE_POWDER_ALERT_CRON`.

The Mac Mini alerts only when it actually ran and the cycle failed (`notify_run_failure` in `src/powalert_wx/alerts.py`). If launchd did not fire, or the Mini was off, that function never runs. The check below runs where Render already runs, reads `wx/health.json` from object storage, and does not call the Mini.

Do not turn it on until the first successful `wx/health.json` is in the bucket. A missing object is a miss, and it would email on an empty bucket.

## What Render reads

Public HTTPS GET of `wx/health.json`. No storage secret on Render. The bucket (or this prefix) is world-readable because the bytes are NOAA open data and ECMWF open data. Write keys stay on the Mini.

The document shape is `schema: 1` from `powalert_wx.health`. For each model the fresh state is:

- `runs[model].recent[expectedCycle].status == "ok"`, or, if `recent` is absent,
- `runs[model].cycle == expectedCycle` and `runs[model].status == "ok"`.

`expectedCycle` is the latest 00z whose source ready-time plus the grace in `staleness[model]` is already in the past. Ready times (UTC) shipped in the file:

| Model | `readyByUtc` | `graceHours` | Deadline UTC |
|---|---|---|---|
| hrrr | 02:15 | 12 | 14:15 same UTC day |
| nbm | 01:45 | 12 | 13:45 same UTC day |
| gefs | 06:30 | 12 | 18:30 same UTC day |
| ecmwf-ens | 08:30 | 12 | 20:30 same UTC day |

Also flag the file when `updatedAt` is missing or older than 36 hours. That catches a Mini that stopped rewriting health entirely.

The same rules are `evaluate_health` in `src/powalert_wx/cycles.py`, covered by `tests/test_cycles.py`. A port has to match those tests. `python -m powalert_wx check-health --url <public health.json> --email` is the same check for any host that is not the Mini; production should use the Node cron so it stays up when the Mini does not.

## Suggested cron

Once a day at 14:00 America/Denver (21:00 UTC while MST is in effect, 20:00 UTC while MDT is in effect). That is after the ECMWF grace deadline in winter and on it in summer; if summer mail feels early, use 15:00 America/Denver. Reuse the SendGrid sender the API already has. Do not import `utils/sendgridService.js` at module scope until the key is present: that module throws on import when `SENDGRID_API_KEY` is missing.

Sketch, not added to the app:

```js
// Proposed. Do not drop this into the tree until Colin asks for the follow-on.
const MODELS = {
  hrrr: { readyHour: 2, readyMinute: 15, graceHours: 12 },
  nbm: { readyHour: 1, readyMinute: 45, graceHours: 12 },
  gefs: { readyHour: 6, readyMinute: 30, graceHours: 12 },
  "ecmwf-ens": { readyHour: 8, readyMinute: 30, graceHours: 12 },
};

export function evaluateWxHealth(doc, now = new Date()) {
  if (!doc) return [{ model: "*", reason: "health.json missing" }];
  const issues = [];
  const updated = doc.updatedAt ? new Date(doc.updatedAt) : null;
  if (!updated || now - updated > 36 * 3600 * 1000) {
    issues.push({ model: "*", reason: "health.json updatedAt older than 36h or missing" });
  }
  for (const [model, rule] of Object.entries(MODELS)) {
    const expected = latestReadyCycle(now, rule.readyHour, rule.readyMinute);
    const deadline = new Date(expected);
    deadline.setUTCHours(rule.readyHour, rule.readyMinute, 0, 0);
    deadline.setUTCHours(deadline.getUTCHours() + rule.graceHours);
    if (now < deadline) continue;
    const iso = expected.toISOString().replace(".000Z", "Z");
    const run = (doc.runs && doc.runs[model]) || {};
    const state = (run.recent && run.recent[iso]) || (run.cycle === iso ? run : null);
    if (!state || state.status !== "ok") {
      issues.push({ model, reason: "expected cycle not ok", expectedCycle: iso, status: state && state.status });
    }
  }
  return issues;
}
```

`latestReadyCycle` is the UTC date at 00:00 whose ready clock time is already past; if today's ready time is still ahead, it is yesterday. The Python tests are the spec for the edge at exactly the ready minute.

On a non-empty `issues` array, send one plain-text mail. Subject: `PowAlert wx health.json is stale`. Body: the issues and the health URL. That is the missed-day alert.
