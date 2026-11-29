"""Object storage. R2 and B2 are both the S3 API with a different endpoint.

Write credentials are used only by this process. Production reads the public
base URL and does not receive these keys.
"""

from __future__ import annotations

import hashlib
import json
import logging
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger("powalert_wx.storage")


@dataclass(frozen=True)
class ObjectStat:
    size: int
    sha256: str | None


class ObjectStore:
    def head(self, key: str) -> ObjectStat | None:
        raise NotImplementedError

    def put_file(self, key: str, path: Path, sha256: str) -> ObjectStat:
        raise NotImplementedError

    def put_json(self, key: str, document: dict) -> ObjectStat:
        raise NotImplementedError

    def get_json(self, key: str) -> dict | None:
        raise NotImplementedError


class FsStore(ObjectStore):
    """A directory pretending to be a bucket. Used by tests and local dry runs."""

    def __init__(self, root: Path):
        self.root = root

    def _path(self, key: str) -> Path:
        path = (self.root / key).resolve()
        if not str(path).startswith(str(self.root.resolve())):
            raise ValueError(f"key escapes the store: {key}")
        return path

    def head(self, key: str) -> ObjectStat | None:
        path = self._path(key)
        if not path.exists():
            return None
        data = path.read_bytes()
        return ObjectStat(size=len(data), sha256=hashlib.sha256(data).hexdigest())

    def put_file(self, key: str, path: Path, sha256: str) -> ObjectStat:
        data = path.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if digest != sha256:
            raise ValueError("local sha256 does not match the file about to upload")
        dest = self._path(key)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        return ObjectStat(size=len(data), sha256=digest)

    def put_json(self, key: str, document: dict) -> ObjectStat:
        body = json.dumps(document, indent=2, sort_keys=True).encode("utf-8")
        dest = self._path(key)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(body)
        return ObjectStat(size=len(body), sha256=hashlib.sha256(body).hexdigest())

    def get_json(self, key: str) -> dict | None:
        path = self._path(key)
        if not path.exists():
            return None
        return json.loads(path.read_text())


class S3Store(ObjectStore):
    def __init__(self, bucket: str, client):
        self.bucket = bucket
        self.client = client

    def head(self, key: str) -> ObjectStat | None:
        from botocore.exceptions import ClientError

        try:
            response = self.client.head_object(Bucket=self.bucket, Key=key)
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            if code in ("404", "NoSuchKey", "NotFound"):
                return None
            raise
        metadata = {k.lower(): v for k, v in (response.get("Metadata") or {}).items()}
        return ObjectStat(size=int(response["ContentLength"]), sha256=metadata.get("sha256"))

    def put_file(self, key: str, path: Path, sha256: str) -> ObjectStat:
        data = path.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if digest != sha256:
            raise ValueError("refusing to upload a file whose sha256 does not match")
        md5 = hashlib.md5(data).digest()
        import base64

        self.client.put_object(
            Bucket=self.bucket,
            Key=key,
            Body=data,
            ContentMD5=base64.b64encode(md5).decode("ascii"),
            Metadata={"sha256": sha256},
        )
        stat = self.head(key)
        if stat is None or stat.size != len(data):
            raise RuntimeError(f"upload verification failed for {key}")
        if stat.sha256 not in (None, sha256):
            raise RuntimeError(f"remote sha256 metadata mismatch for {key}")
        # Some S3-compatible stores drop user metadata. The Content-MD5 above
        # was checked by the service. Re-read when metadata did not round-trip
        # so the checksum we store is of the bytes that were stored.
        if stat.sha256 is None:
            remote = self.client.get_object(Bucket=self.bucket, Key=key)["Body"].read()
            remote_sha = hashlib.sha256(remote).hexdigest()
            if remote_sha != sha256 or len(remote) != len(data):
                raise RuntimeError(f"re-read checksum failed for {key}")
            return ObjectStat(size=len(remote), sha256=remote_sha)
        return stat

    def put_json(self, key: str, document: dict) -> ObjectStat:
        body = json.dumps(document, indent=2, sort_keys=True).encode("utf-8")
        digest = hashlib.sha256(body).hexdigest()
        import base64

        self.client.put_object(
            Bucket=self.bucket,
            Key=key,
            Body=body,
            ContentType="application/json",
            ContentMD5=base64.b64encode(hashlib.md5(body).digest()).decode("ascii"),
            Metadata={"sha256": digest},
        )
        return ObjectStat(size=len(body), sha256=digest)

    def get_json(self, key: str) -> dict | None:
        from botocore.exceptions import ClientError

        try:
            body = self.client.get_object(Bucket=self.bucket, Key=key)["Body"].read()
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            if code in ("404", "NoSuchKey", "NotFound"):
                return None
            raise
        return json.loads(body)


def open_store(cfg) -> ObjectStore | None:
    backend = (cfg.storage_backend or "none").lower()
    if backend in ("none", ""):
        return None
    if backend == "fs":
        root = cfg.cache_dir / "bucket"
        root.mkdir(parents=True, exist_ok=True)
        return FsStore(root)
    if backend in ("r2", "b2", "s3"):
        if not cfg.s3_bucket or not cfg.s3_access_key or not cfg.s3_secret_key:
            raise RuntimeError("object storage is selected but the bucket or keys are empty")
        import boto3

        client = boto3.client(
            "s3",
            endpoint_url=cfg.s3_endpoint or None,
            aws_access_key_id=cfg.s3_access_key,
            aws_secret_access_key=cfg.s3_secret_key,
            region_name=cfg.s3_region or "auto",
        )
        return S3Store(cfg.s3_bucket, client)
    raise RuntimeError(f"unknown WX_STORAGE_BACKEND {backend}")


def public_object_url(cfg, key: str) -> str | None:
    base = (cfg.public_base_url or "").rstrip("/")
    if not base:
        return None
    return f"{base}/{key}"
