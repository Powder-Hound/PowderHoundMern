from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from powalert_wx.bbox import NA_BBOX, BBox


def _flag(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


@dataclass
class Config:
    storage_backend: str
    s3_endpoint: str
    s3_bucket: str
    s3_region: str
    s3_access_key: str
    s3_secret_key: str
    public_base_url: str
    prefix: str
    cache_dir: Path
    mongo_uri: str
    mongo_db: str
    mongo_collection: str
    sendgrid_api_key: str
    sendgrid_from: str
    alert_to: str
    require_storage: bool
    lookback_days: int
    retention_days: int
    concurrency: int
    cdo_bin: str
    bbox: BBox = NA_BBOX


def load_config() -> Config:
    cache = os.environ.get("WX_CACHE_DIR") or str(Path.home() / ".cache" / "powalert-wx")
    return Config(
        storage_backend=(os.environ.get("WX_STORAGE_BACKEND") or "none").strip().lower(),
        s3_endpoint=(os.environ.get("WX_S3_ENDPOINT") or "").strip(),
        s3_bucket=(os.environ.get("WX_S3_BUCKET") or "").strip(),
        s3_region=(os.environ.get("WX_S3_REGION") or "").strip(),
        s3_access_key=(os.environ.get("WX_S3_ACCESS_KEY_ID") or "").strip(),
        s3_secret_key=(os.environ.get("WX_S3_SECRET_ACCESS_KEY") or "").strip(),
        public_base_url=(os.environ.get("WX_PUBLIC_BASE_URL") or "").strip(),
        prefix=(os.environ.get("WX_S3_PREFIX") or "wx").strip().strip("/"),
        cache_dir=Path(cache).expanduser(),
        mongo_uri=(os.environ.get("MONGO_URI") or "").strip(),
        mongo_db=(os.environ.get("MONGO_DB") or "powalert").strip(),
        mongo_collection=(os.environ.get("MONGO_WX_COLLECTION") or "wx_runs").strip(),
        sendgrid_api_key=(os.environ.get("SENDGRID_API_KEY") or "").strip(),
        sendgrid_from=(
            os.environ.get("SENDGRID_FROM") or os.environ.get("SENDGRID_SENDER_EMAIL") or ""
        ).strip(),
        alert_to=(os.environ.get("ALERT_EMAIL_TO") or "").strip(),
        require_storage=_flag("WX_REQUIRE_STORAGE", True),
        lookback_days=int(os.environ.get("WX_LOOKBACK_DAYS") or "3"),
        retention_days=int(os.environ.get("WX_RETENTION_DAYS") or "14"),
        concurrency=max(1, int(os.environ.get("WX_CONCURRENCY") or "4")),
        cdo_bin=(os.environ.get("WX_CDO_BIN") or "cdo").strip(),
    )
