"""Read immutable image identity and this process's release request."""

import json
import os
import pathlib
import re
import uuid

# What the image build wrote (tools/bazel/images/image_identity.py).
BUILD_INFO = pathlib.Path("/opt/newsletter/build-info.json")


def build_sha() -> str | None:
    """A missing development build has no production provenance."""
    try:
        with BUILD_INFO.open("rb") as stream:
            body = stream.read(1025)
        if len(body) > 1024:
            return None
        value = json.loads(body)
    except (OSError, ValueError):
        return None
    sha = value.get("source_sha") if isinstance(value, dict) else None
    return (
        sha
        if isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha)
        else None
    )


def release_request_id() -> str | None:
    """A process reports only the canonical UUID supplied when it started."""
    value = os.getenv("NEWSLETTER_RELEASE_REQUEST_ID", "")
    try:
        identifier = uuid.UUID(value)
    except ValueError:
        return None
    if identifier.version == 4 and str(identifier) == value:
        return value
    return None
