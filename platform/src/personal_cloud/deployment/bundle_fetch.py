"""Fetch a host bundle from the public platform package by its digest (contracts/host-converge-v1).

CI publishes each bundle tar as the only, uncompressed layer of an image in the platform image's own public repository
(tools/vps-bootstrap/host-bundle/bundle_image.py), so the layer's digest is the tar's SHA-256 the intent names. The
daemon pulls that blob anonymously: a pull token from the registry's token service, then the blob, following at most
MAX_REDIRECTS redirects over https and sending the token only to the registry itself. It counts and hashes the bytes as
they arrive and keeps them only when both match the intent. Neither the registry nor the tag is trusted: root checks the
token and the bytes again. Any failure is BundleUnavailable, a dependency failure the attempt reports as UNAVAILABLE."""

from __future__ import annotations

import hashlib
import json
import time
import urllib.parse
from collections.abc import Callable, Iterator
from pathlib import Path

import httpx

from . import host_files

REGISTRY = "ghcr.io"
MAX_REDIRECTS = 3
TOKEN_LIMIT = 64 * 1024
CHUNK = 1024 * 1024


class BundleUnavailable(RuntimeError):
    """The bundle could not be fetched whole: never a partial file in the request directory."""


class Registry:
    """One repository of the registry, read anonymously."""

    def __init__(
        self,
        repository: str,
        *,
        base: str = "https://" + REGISTRY,
        client: httpx.Client | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.repository, self.base = repository, base.rstrip("/")
        self.origin = urllib.parse.urlsplit(self.base)[:2]
        self.http = client or httpx.Client(
            trust_env=False, follow_redirects=False, timeout=httpx.Timeout(30, connect=10)
        )
        self.clock = clock

    def close(self) -> None:
        self.http.close()

    def fetch(self, sha256: str, size: int, path: Path, *, seconds: float) -> None:
        """Write the blob `sha256` of `size` bytes to `path` in one rename, within `seconds`."""
        deadline = self.clock() + seconds
        try:
            token = self._token(deadline)
            host_files.stage(path, self._blob(sha256, size, token, deadline))
            host_files.commit(path)
        except (httpx.HTTPError, OSError, ValueError) as error:
            raise BundleUnavailable("UNAVAILABLE") from error

    def _left(self, deadline: float) -> float:
        left = deadline - self.clock()
        if left <= 0:
            raise ValueError("bundle_deadline")
        return left

    def _token(self, deadline: float) -> str:
        scope = urllib.parse.urlencode({"service": REGISTRY, "scope": f"repository:{self.repository}:pull"})
        with self.http.stream("GET", f"{self.base}/token?{scope}", timeout=min(30, self._left(deadline))) as response:
            if response.status_code != 200:
                raise ValueError("bundle_token")
            raw = bytearray()
            for chunk in response.iter_bytes():
                raw.extend(chunk)
                if len(raw) > TOKEN_LIMIT:
                    raise ValueError("bundle_token")
                self._left(deadline)
        value = json.loads(raw)
        token = value.get("token") or value.get("access_token") if isinstance(value, dict) else None
        if not isinstance(token, str) or not token or any(character.isspace() for character in token):
            raise ValueError("bundle_token")
        return token

    def _blob(self, sha256: str, size: int, token: str, deadline: float) -> Iterator[bytes]:
        """The blob's bytes as they arrive; ValueError when its size, digest or the deadline is wrong."""
        url = f"{self.base}/v2/{self.repository}/blobs/sha256:{sha256}"
        for _ in range(MAX_REDIRECTS + 1):
            headers = {"Accept-Encoding": "identity"}
            if urllib.parse.urlsplit(url)[:2] == self.origin:
                headers["Authorization"] = "Bearer " + token
            with self.http.stream("GET", url, headers=headers, timeout=min(30, self._left(deadline))) as response:
                if response.status_code in {301, 302, 303, 307, 308}:
                    target = urllib.parse.urljoin(url, response.headers.get("location", ""))
                    if urllib.parse.urlsplit(target).scheme != "https":
                        raise ValueError("bundle_redirect")
                    url = target
                    continue
                if response.status_code != 200:
                    raise ValueError("bundle_status")
                digest, count = hashlib.sha256(), 0
                for chunk in response.iter_raw(CHUNK):
                    count += len(chunk)
                    if count > size:
                        raise ValueError("bundle_size")
                    self._left(deadline)
                    digest.update(chunk)
                    yield chunk
                if count != size or digest.hexdigest() != sha256:
                    raise ValueError("bundle_digest")
                return
        raise ValueError("bundle_redirects")
