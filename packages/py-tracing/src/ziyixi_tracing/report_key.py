"""The exporters' token, made from the Fleet report key."""

from __future__ import annotations

import base64
import hashlib
import hmac

# The same derivation as packages/go-tracing's Token and tools/cloud-config/trace-export.mjs.
INFO = b"todofy traces ingest v1"
KEY_BYTES = 32


def derive(report_key: str) -> str | None:
    """Return the token of a report key in hex, None for anything else: one block of HKDF-SHA256 without a salt."""
    try:
        key = bytes.fromhex(report_key)
    except ValueError:
        return None
    if len(key) != KEY_BYTES:
        return None
    extracted = hmac.digest(bytes(hashlib.sha256().digest_size), key, "sha256")
    expanded = hmac.digest(extracted, INFO + b"\x01", "sha256")
    return "trc_" + base64.urlsafe_b64encode(expanded).decode().rstrip("=")
