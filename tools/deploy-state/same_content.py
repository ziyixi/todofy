"""Compare the released files and verified images of public VPS services. No image is unpacked to disk."""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import re
import tarfile
import zlib
from collections.abc import Callable, Mapping

from api import Reader

# These services only reference the operator-installed resources. The platform's release also carries the cluster's
# tunnel, the backup and K3s's own upgrade, so every commit that selects it is released and checked. A new service
# defaults to the same conservative path.
BUILD_INFO = {
    "books-convert": "opt/books-convert/build-info.json",
    "codex-gateway": "opt/codex-gateway/app/codex_gateway/build-info.json",
    "newsletter": "opt/newsletter/build-info.json",
}
REVISION = "org.opencontainers.image.revision"
IMAGE_TYPES = {
    "application/vnd.oci.image.manifest.v1+json": (
        "application/vnd.oci.image.config.v1+json",
        "application/vnd.oci.image.layer.v1.tar+gzip",
    ),
    "application/vnd.docker.distribution.manifest.v2+json": (
        "application/vnd.docker.container.image.v1+json",
        "application/vnd.docker.image.rootfs.diff.tar.gzip",
    ),
}
MAX_LAYER_BYTES = 1 << 20
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
SHA = re.compile(r"[0-9a-f]{40}")
Read = Callable[[str, str], bytes]


class ContentError(ValueError):
    """A fixed code safe for public logs."""


def _digest(body: bytes) -> str:
    return "sha256:" + hashlib.sha256(body).hexdigest()


def _read(read: Read, kind: str, digest: str) -> bytes:
    if not DIGEST.fullmatch(digest):
        raise ValueError
    body = read(kind, digest)
    if _digest(body) != digest:
        raise ValueError
    return body


def _identity(layer: bytes, unit: str, source: str) -> str:
    """Ignore only the source_sha field at the start of image_identity.py's build record.

    The tar header, path, permissions, access policy and every other byte still count.
    """
    with tarfile.open(fileobj=io.BytesIO(layer), mode="r:") as archive:
        [info] = [item for item in archive if not item.isdir()]
        if not info.isfile() or info.name.removeprefix("./") != BUILD_INFO[unit]:
            raise ValueError
        record = layer[info.offset_data : info.offset_data + info.size]
    match = re.match(rb'^\s*\{\s*"source_sha"\s*:\s*"([a-f0-9]{40})"', record)
    if not match or match[1] != source.encode() or json.loads(record)["source_sha"] != source:
        raise ValueError
    at = info.offset_data + match.start(1)
    return _digest(layer[:at] + b"0" * 40 + layer[at + 40 :])


def image_content(read: Read, digest: str, source: str, unit: str) -> str:
    """Compare every ordinary layer, the final identity layer and the entire runtime configuration."""
    try:
        manifest = json.loads(_read(read, "manifests", digest))
        layers = manifest["layers"]
        if manifest["schemaVersion"] != 2 or not isinstance(layers, list) or len(layers) < 2:
            raise ValueError
        config_type, layer_type = IMAGE_TYPES[manifest["mediaType"]]
        descriptor = manifest["config"]
        if descriptor["mediaType"] != config_type or layers[-1]["mediaType"] != layer_type:
            raise ValueError
        for item in [descriptor, *layers]:
            if not DIGEST.fullmatch(item["digest"]) or type(item["size"]) is not int or item["size"] <= 0:
                raise ValueError
        body = _read(read, "blobs", descriptor.pop("digest"))
        packed = _read(read, "blobs", layers[-1].pop("digest"))
        if len(body) != descriptor.pop("size") or len(packed) != layers[-1].pop("size"):
            raise ValueError
        config = json.loads(body)
        if config["config"]["Labels"].pop(REVISION) != source or config["rootfs"]["type"] != "layers":
            raise ValueError
        ids = config["rootfs"]["diff_ids"]
        if not isinstance(ids, list) or len(ids) != len(layers) or not all(DIGEST.fullmatch(item) for item in ids):
            raise ValueError
        with gzip.GzipFile(fileobj=io.BytesIO(packed)) as zipped:
            identity = zipped.read(MAX_LAYER_BYTES + 1)
        if len(identity) > MAX_LAYER_BYTES or _digest(identity) != ids[-1]:
            raise ValueError
        ids[-1] = _identity(identity, unit, source)
        return json.dumps([config, manifest], sort_keys=True, allow_nan=False)
    except (
        ValueError,
        KeyError,
        IndexError,
        TypeError,
        AttributeError,
        OSError,
        EOFError,
        zlib.error,
        tarfile.TarError,
        RecursionError,
    ):
        raise ContentError("SAME_CONTENT_IMAGE_UNREADABLE") from None


def release_files(api: Reader, repository: str, unit: str, source: str) -> tuple[str, str]:
    """Git identities of the exact deployment directory and the service declaration."""
    contents = f"/repos/{repository}/contents"
    manifests = api.call(f"{contents}/platform/k3s?ref={source}")
    declared = api.call(f"{contents}/{unit}/app.toml?ref={source}")
    if (
        not isinstance(manifests, list)
        or not isinstance(declared, dict)
        or declared.get("type") != "file"
        or declared.get("name") != "app.toml"
    ):
        raise ContentError("SAME_CONTENT_FILES_UNREADABLE")
    found = [
        item.get("sha")
        for item in manifests
        if isinstance(item, dict) and item.get("name") == unit and item.get("type") == "dir"
    ]
    app = declared.get("sha")
    if len(found) != 1:
        raise ContentError("SAME_CONTENT_FILES_UNREADABLE")
    directory = found[0]
    if not isinstance(directory, str) or not isinstance(app, str):
        raise ContentError("SAME_CONTENT_FILES_UNREADABLE")
    if not SHA.fullmatch(directory) or not SHA.fullmatch(app):
        raise ContentError("SAME_CONTENT_FILES_UNREADABLE")
    return directory, app


def same_release(
    api: Reader, repository: str, unit: str, read: Read, *, running: Mapping[str, str], wanted: Mapping[str, str]
) -> bool:
    if unit not in BUILD_INFO:
        return False
    old, new = (
        image_content(read, entry["image"].partition("@")[2], entry["source"], unit) for entry in (running, wanted)
    )
    return old == new and release_files(api, repository, unit, running["source"]) == release_files(
        api, repository, unit, wanted["source"]
    )
