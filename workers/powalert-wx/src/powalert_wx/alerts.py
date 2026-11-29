"""Failed-run mail. A skipped day (Mini off) is not detected here.

This path runs only when the worker itself executed and the cycle failed.
The always-on check is the Render follow-on against wx/health.json
(see follow-on/MERN-HEALTH-CHECK.md).
"""

from __future__ import annotations

import json
import logging

from powalert_wx.http_range import request_bytes

log = logging.getLogger("powalert_wx.alerts")


def _from_address(cfg) -> str:
    return cfg.sendgrid_from or ""


def sendgrid_configured(cfg) -> bool:
    return bool(cfg.sendgrid_api_key and _from_address(cfg) and cfg.alert_to)


def notify(cfg, subject: str, body: str) -> dict:
    if not sendgrid_configured(cfg):
        log.error("alert (log only, SendGrid not configured): %s\n%s", subject, body)
        return {"sent": False, "logged": True}
    payload = {
        "personalizations": [{"to": [{"email": cfg.alert_to}]}],
        "from": {"email": _from_address(cfg)},
        "subject": subject,
        "content": [{"type": "text/plain", "value": body}],
    }
    try:
        status, _, response = request_bytes(
            "https://api.sendgrid.com/v3/mail/send",
            method="POST",
            headers={
                "Authorization": f"Bearer {cfg.sendgrid_api_key}",
                "Content-Type": "application/json",
            },
            body=json.dumps(payload).encode("utf-8"),
            timeout=30,
            attempts=3,
            ok_statuses=(200, 202),
        )
    except Exception as exc:
        log.error("SendGrid request failed: %s", exc)
        return {"sent": False, "logged": True, "error": str(exc)}
    if status not in (200, 202):
        log.error("SendGrid status %s body %s", status, response[:300])
        return {"sent": False, "logged": True, "status": status}
    return {"sent": True, "logged": True}


def notify_run_failure(cfg, run: dict) -> dict:
    subject = f"PowAlert wx {run.get('model')} {run.get('cycle')} {run.get('status')}"
    errors = run.get("errors") or []
    body = "\n".join(
        [
            "The Mac Mini weather worker ran and this cycle did not finish cleanly.",
            "This message is the on-Mini failure alert. It is not sent when the Mini is off.",
            f"model: {run.get('model')}",
            f"cycle: {run.get('cycle')}",
            f"status: {run.get('status')}",
            f"bytes: {run.get('bytes')}",
            f"errors: {json.dumps(errors)[:4000]}",
        ]
    )
    return notify(cfg, subject, body)


def notify_staleness(cfg, issues: list[dict], health_url: str | None) -> dict:
    subject = "PowAlert wx health.json is stale"
    body = "\n".join(
        [
            "wx/health.json does not show a successful 00z archive for at least one model.",
            "The Mini may be off, asleep, or unable to upload. This check does not call the Mini.",
            f"health: {health_url or '(object storage key)'}",
            json.dumps(issues)[:4000],
        ]
    )
    return notify(cfg, subject, body)
