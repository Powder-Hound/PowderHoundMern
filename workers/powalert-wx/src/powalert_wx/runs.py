"""Optional Mongo wx_runs upsert. Object storage remains the source of truth."""

from __future__ import annotations

import logging

log = logging.getLogger("powalert_wx.runs")


def write_mongo(cfg, run: dict) -> str | None:
    if not cfg.mongo_uri:
        return None
    try:
        from pymongo import MongoClient
    except ImportError as exc:
        log.warning("MONGO_URI is set but pymongo is not installed: %s", exc)
        return f"pymongo missing: {exc}"
    try:
        client = MongoClient(cfg.mongo_uri, serverSelectionTimeoutMS=5000)
        collection = client[cfg.mongo_db][cfg.mongo_collection]
        collection.update_one(
            {"model": run["model"], "cycle": run["cycle"]},
            {"$set": run},
            upsert=True,
        )
        client.close()
    except Exception as exc:
        log.warning("mongo wx_runs upsert failed: %s", exc)
        return str(exc)
    return None
