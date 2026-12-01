"""Opaque model packages bound to exact notebook revisions through the ML-key API."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from .client import DatasetError, _NoRedirect
from .constants import __version__

SHARD_BYTES = 24 * 1024 * 1024
_SHA256 = re.compile(r"[0-9a-f]{64}")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")


def _origin(base_url: str, write_key: str) -> str:
    try:
        if not isinstance(base_url, str):
            raise TypeError
        parts = urllib.parse.urlsplit(base_url)
        hostname = parts.hostname
        if parts.port == 0:
            raise ValueError
    except (TypeError, ValueError):
        raise DatasetError(
            "BASE_URL_INVALID", "Model requests require a valid endpoint URL."
        ) from None
    loopback = parts.scheme == "http" and parts.hostname in {
        "localhost",
        "127.0.0.1",
        "::1",
    }
    if (
        not hostname
        or not (parts.scheme == "https" or loopback)
        or parts.username
        or parts.password
        or parts.query
        or parts.fragment
    ):
        raise DatasetError(
            "BASE_URL_INVALID",
            "Model requests require an HTTPS origin or loopback URL.",
        )
    if (
        not isinstance(write_key, str)
        or not write_key
        or any(character.isspace() for character in write_key)
    ):
        raise DatasetError("KEY_MISSING", "A model write key is required.")
    return base_url.rstrip("/")


def _revision(version_id: str, revision: int) -> None:
    if (
        not isinstance(version_id, str)
        or not _ID.fullmatch(version_id)
        or type(revision) is not int
        or not 1 <= revision <= 1000
    ):
        raise DatasetError(
            "MODEL_REVISION_INVALID",
            "Select an exact model version and notebook revision.",
        )


def _open(
    origin: str,
    write_key: str,
    route: str,
    *,
    body: bytes | None = None,
    media_type: str = "application/json",
    timeout: float = 120.0,
):
    headers = {
        "Authorization": f"Bearer {write_key}",
        "Accept-Encoding": "identity",
        "User-Agent": f"Todofy-Research-Datasets/{__version__}",
    }
    if body is not None:
        headers.update(
            {
                "Content-Type": media_type,
                "X-Content-Sha256": hashlib.sha256(body).hexdigest(),
            }
        )
    request = urllib.request.Request(
        f"{origin}/{route}",
        data=body,
        headers=headers,
        method="GET" if body is None else "POST",
    )
    try:
        response = urllib.request.build_opener(_NoRedirect).open(
            request, timeout=timeout
        )
        if response.status != 200:
            response.close()
            raise DatasetError(
                "MODEL_RESPONSE_INVALID",
                "The model endpoint returned an unexpected status.",
            )
        return response
    except urllib.error.HTTPError as error:
        error.close()
        raise DatasetError(
            "MODEL_HTTP", f"The model endpoint returned HTTP {error.code}.", error.code
        ) from None
    except (urllib.error.URLError, OSError):
        raise DatasetError(
            "MODEL_UNAVAILABLE", "The model endpoint did not answer."
        ) from None


def _json_response(response) -> dict[str, Any]:
    with response:
        raw = response.read(1024 * 1024 + 1)
    try:
        value = json.loads(raw)
        if len(raw) > 1024 * 1024 or not isinstance(value, dict):
            raise ValueError
        return value
    except (ValueError, TypeError, RecursionError):
        raise DatasetError(
            "MODEL_RESPONSE_INVALID", "The model endpoint returned invalid metadata."
        ) from None


def publish_bound_model(
    source: str | Path,
    *,
    base_url: str,
    write_key: str,
    version_id: str,
    revision: int,
    notebook_sha256: str,
    timeout: float = 120.0,
) -> dict[str, Any]:
    """Upload <=24 MiB shards, then bind only the remotely verified complete model."""
    origin = _origin(base_url, write_key)
    _revision(version_id, revision)
    if not isinstance(notebook_sha256, str) or not _SHA256.fullmatch(notebook_sha256):
        raise DatasetError(
            "MODEL_REVISION_INVALID",
            "Name the SHA-256 of the exact immutable training notebook.",
        )
    with tempfile.TemporaryDirectory(prefix="model-upload-") as temporary:
        snapshot = Path(temporary) / "model.bin"
        shutil.copyfile(source, snapshot)
        size = snapshot.stat().st_size
        if not size:
            raise DatasetError("MODEL_EMPTY", "The model package is empty.")
        with snapshot.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        parts = []
        with snapshot.open("rb") as stream:
            while data := stream.read(SHARD_BYTES):
                index = len(parts)
                query = urllib.parse.urlencode({"sha256": digest, "index": index})
                part = _json_response(
                    _open(
                        origin,
                        write_key,
                        f"models/shards?{query}",
                        body=data,
                        media_type="application/octet-stream",
                        timeout=timeout,
                    )
                )
                if (
                    part.get("key") != f"ml/models/{digest}/part-{index:04d}.bin"
                    or part.get("size_bytes") != len(data)
                    or part.get("sha256") != hashlib.sha256(data).hexdigest()
                    or not isinstance(part.get("content_hash"), str)
                    or not _SHA256.fullmatch(part["content_hash"])
                ):
                    raise DatasetError(
                        "MODEL_RESPONSE_INVALID",
                        "The model endpoint did not confirm the shard.",
                    )
                parts.append(part)
        manifest = {
            "schema": "ml-model-artifact-v1",
            "sha256": digest,
            "size_bytes": size,
            "parts": parts,
        }
        body = json.dumps(
            {
                "version_id": version_id,
                "revision": revision,
                "manifest": manifest,
                "notebook_sha256": notebook_sha256,
            },
            separators=(",", ":"),
        ).encode()
        binding = _json_response(
            _open(origin, write_key, "models:bind", body=body, timeout=timeout)
        )
        if (
            binding.get("sha256") != digest
            or binding.get("size_bytes") != size
            or binding.get("shard_count") != len(parts)
            or binding.get("manifest_object_key") != f"ml/models/{digest}/manifest.json"
            or binding.get("durable_confirmed") is not True
            or binding.get("notebook_sha256") != notebook_sha256
        ):
            raise DatasetError(
                "MODEL_RESPONSE_INVALID",
                "The model endpoint did not confirm the complete model.",
            )
        return binding


def load_bound_model(
    version_id: str,
    revision: int,
    *,
    base_url: str,
    write_key: str,
    destination: str | Path,
    timeout: float = 120.0,
) -> Path:
    """Download the exact revision's confirmed package and verify its complete SHA-256."""
    origin = _origin(base_url, write_key)
    _revision(version_id, revision)
    destination = Path(destination).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    query = urllib.parse.urlencode({"version_id": version_id, "revision": revision})
    temporary = None
    try:
        with _open(
            origin, write_key, f"models/bound?{query}", timeout=timeout
        ) as response:
            declared = response.headers.get("X-Content-Sha256", "")
            if not _SHA256.fullmatch(declared):
                raise DatasetError(
                    "MODEL_RESPONSE_INVALID", "The model digest is missing."
                )
            digest = hashlib.sha256()
            with tempfile.NamedTemporaryFile(
                dir=destination.parent, prefix=".model-", delete=False
            ) as stream:
                temporary = Path(stream.name)
                while data := response.read(1024 * 1024):
                    stream.write(data)
                    digest.update(data)
            if digest.hexdigest() != declared:
                raise DatasetError(
                    "MODEL_DIGEST_MISMATCH",
                    "The downloaded model does not match its digest.",
                )
        os.replace(temporary, destination)
        return destination
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
