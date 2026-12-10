"""The backup's objects into Storage's VPS namespace, through its ordinary machine route (storage/docs/vps-backup.md).

The key is not stored anywhere: it is derived from the Fleet report key the job already holds, with HKDF-SHA256 under
its own info string (storage/deploy/deploy-vars.mjs derives the same, and Storage receives only that result). The
transport is jobkit's StorageObjects (packages/py-jobkit): create-only batches of at most 32 objects and 24 MiB, each
with its Dropbox content hash, a batch answered as retryable sent again as it is a bounded number of times, and
failures as fixed codes. Here the manifest goes alone in the last batch, so a backup without one is incomplete.
"""

import base64
import hashlib
import hmac
import re

from jobkit import StorageObjects

from .export import MANIFEST, BackupError

INFO = b"todofy storage vps-backup v1"
REPORT_KEY = re.compile(r"[0-9a-fA-F]{64}")


def storage_key(report_key: str) -> str:
    """HKDF-SHA256 (RFC 5869, empty salt) of the hex report key, as a Storage application key."""
    if REPORT_KEY.fullmatch(report_key) is None:
        raise BackupError("report_key_invalid")
    prk = hmac.new(b"\0" * 32, bytes.fromhex(report_key), hashlib.sha256).digest()
    okm = hmac.new(prk, INFO + b"\x01", hashlib.sha256).digest()
    return "sto_" + base64.urlsafe_b64encode(okm).decode().rstrip("=")


class UploadStore(StorageObjects):
    """A PartStore (export.py) on Storage's batches: the manifest is sent last and alone."""

    def put(self, key: str, data: bytes, *, alone: bool = False) -> None:
        super().put(key, data, alone=alone or key.endswith("/" + MANIFEST))
