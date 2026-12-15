"""The bootstrap bundle as an image in the platform package (contracts/host-converge-v1 "Bundle"): the tar package-vps
packed is the image's one uncompressed layer, and its entrypoint is the host agent the bundle carries.

  python3 tools/vps-bootstrap/host-bundle/bundle_image.py push --tar TAR --sha SHA --bundle-sha256 HEX
      --bundle-bytes N --github-output FILE

`push` is the `VPS bundle publish` job's step: from the checked tar alone (no build, no Docker) it uploads the layer and
a config, then puts the manifest at the tag `vps-bundle-<sha>` of `ghcr.io/<repository>-platform`, the existing public
package (config/cloud.toml names the repository). It takes the downloaded tar only when its SHA-256 and size are the
ones the bundle job packed (`--bundle-sha256`, `--bundle-bytes`: that job's outputs, which only it can set, while any
job of the run could replace an artifact of the same name). The config and manifest carry no time and no annotation,
so the same tar always gives the same manifest digest and a re-run publishes the same image again; a tag that already
names another image is never moved (BUNDLE_IMAGE_TAG_TAKEN: a later run of the same commit can pack another bundle,
when it built other images). It writes `name`, `digest` and `image` (the pinned reference) to the step's outputs for
the provenance attestation. It reads the job token from GH_TOKEN and the user from GITHUB_ACTOR, never from its
arguments.

`pull` is host_verify.py's: an anonymous pull of that tag, which must be exactly the image `push` makes for the
intent's layer digest and size, then the layer itself, by that digest. A redirect is followed for a GET only; a
redirect or an upload location must keep the registry's scheme (https: never a downgrade), and the registry token goes
only to the registry's own scheme and host (blobs are served from GitHub's package CDN).

A push gives up once PUSH_DEADLINE_SECONDS have passed since it started, and a pull once the deadline its caller set
(host_verify.py's) has passed: the deadline is checked before every request and every pause between attempts, and a
request waits at most the time left (BUNDLE_IMAGE_DEADLINE). So the publish job ends with its own code inside its
timeout-minutes instead of being cancelled at it, which is not the handled failure continue-on-error is there for.

Standard library only: CI runs it with the runner's python3. Any failure is one fixed code; `push` also prints it as a
warning annotation (the publish job continues on error until the host converge job consumes the image, series PR 7).
"""

import argparse
import base64
import contextlib
import hashlib
import http.client
import json
import os
import re
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from email.message import Message
from http.client import HTTPResponse
from pathlib import Path

import bundle_tar

REGISTRY = "ghcr.io"
TAG_PREFIX = "vps-bundle-"
ENTRYPOINT = "/bundle/installer/host-agent"
MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json"
CONFIG_TYPE = "application/vnd.oci.image.config.v1+json"
LAYER_TYPE = "application/vnd.oci.image.layer.v1.tar"
ACCEPT = {"Accept": MANIFEST_TYPE}
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
SHA = re.compile(r"[0-9a-f]{40}")
HEX_DIGEST = re.compile(r"[0-9a-f]{64}")
BYTES = re.compile(r"[1-9][0-9]{0,8}")
TITLE = "VPS bundle publish"
REDIRECTS = (301, 302, 303, 307, 308)
MAX_REDIRECTS = 3
MAX_SMALL_BYTES = 65536
ATTEMPTS = 4
BACKOFF_SECONDS = 2.0
TIMEOUT_SECONDS = 120
# The whole push, within the publish job's timeout-minutes with room for its checkout, download and attestation
# (.github/scripts/test_vps_host_workflow.py checks the fit).
PUSH_DEADLINE_SECONDS = 480
DEADLINE = "BUNDLE_IMAGE_DEADLINE"
ROOT = Path(__file__).resolve().parents[3]


class ImageError(Exception):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise ImageError(code)


def canonical(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def sha256(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def config(layer: str) -> bytes:
    """The image config: linux/amd64, the host agent as entrypoint, the tar as its only (uncompressed) layer."""
    return canonical(
        {
            "architecture": "amd64",
            "config": {"Entrypoint": [ENTRYPOINT]},
            "os": "linux",
            "rootfs": {"diff_ids": [layer], "type": "layers"},
        }
    )


def manifest(config_bytes: bytes, layer: str, size: int) -> bytes:
    """The OCI image manifest of the config and the one tar layer, whose digest is the tar's (it is not compressed)."""
    return canonical(
        {
            "config": {"digest": sha256(config_bytes), "mediaType": CONFIG_TYPE, "size": len(config_bytes)},
            "layers": [{"digest": layer, "mediaType": LAYER_TYPE, "size": size}],
            "mediaType": MANIFEST_TYPE,
            "schemaVersion": 2,
        }
    )


def repository(root: Path = ROOT) -> str:
    """The platform package's name in the registry: `<cloud.toml repository, lower case>-platform`."""
    profile = tomllib.loads((root / "config/cloud.toml").read_text())
    return profile["repository"].lower() + "-platform"


def tag(sha: str) -> str:
    require(SHA.fullmatch(sha), "BUNDLE_IMAGE_SHA_INVALID")
    return TAG_PREFIX + sha


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Redirects come back as errors; Registry.send follows a GET's itself, without the token on another host."""

    def redirect_request(self, *args: object, **kwargs: object) -> None:
        return None


@dataclass
class Answer:
    status: int
    headers: Message
    body: bytes


class Registry:
    """One repository of an OCI registry, read and written with a bearer token from its token service."""

    def __init__(
        self,
        name: str,
        *,
        base: str = "https://" + REGISTRY,
        service: str = REGISTRY,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.name, self.base, self.service, self.sleep = name, base.rstrip("/"), service, sleep
        self.scheme, self.host = urllib.parse.urlsplit(self.base)[:2]
        self.bearer = ""
        self.opener = urllib.request.build_opener(_NoRedirect())
        self.clock = clock
        self.deadline: float | None = None

    def limit(self, seconds: float) -> float:
        """Sets the deadline `seconds` from now for every exchange after this; answers it on the clock's scale."""
        self.deadline = self.clock() + seconds
        return self.deadline

    def remaining(self) -> float:
        """The seconds left before the deadline (TIMEOUT_SECONDS when there is none); BUNDLE_IMAGE_DEADLINE once it
        passed."""
        if self.deadline is None:
            return TIMEOUT_SECONDS
        left = self.deadline - self.clock()
        require(left > 0, DEADLINE)
        return left

    def url(self, path: str) -> str:
        return f"{self.base}/v2/{self.name}/{path}"

    def follow(self, url: str, location: str) -> str:
        """`location` (a redirect's, or an upload session's) resolved against `url`, only over the registry's own
        scheme: https for GHCR, so never a downgrade to plain HTTP."""
        target = urllib.parse.urljoin(url, location)
        require(urllib.parse.urlsplit(target).scheme == self.scheme, "BUNDLE_IMAGE_LOCATION_REFUSED")
        return target

    def own(self, url: str) -> bool:
        """Whether `url` is the registry's own scheme and host, the only place the token or a credential goes."""
        return urllib.parse.urlsplit(url)[:2] == (self.scheme, self.host)

    def authorize(self, actions: str, user: str = "", password: str = "") -> None:
        """A token for `actions` (`pull`, or `push,pull`); anonymous without a user."""
        scope = urllib.parse.urlencode({"service": self.service, "scope": f"repository:{self.name}:{actions}"})
        basic = "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode() if user else ""
        self.bearer = ""
        answer = self.call("GET", f"{self.base}/token?{scope}", code="BUNDLE_IMAGE_AUTH_FAILED", authorization=basic)
        try:
            value = json.loads(answer.body)
            token = value.get("token") or value.get("access_token")
        except (ValueError, AttributeError):
            token = None
        require(isinstance(token, str) and token, "BUNDLE_IMAGE_AUTH_FAILED")
        self.bearer = token

    @contextlib.contextmanager
    def send(
        self, method: str, url: str, headers: dict[str, str], data: bytes | Path | None, authorization: str = ""
    ) -> Iterator[HTTPResponse]:
        """One exchange. The token (or `authorization`) goes to the registry's own scheme and host only; a GET follows
        redirects over the registry's scheme."""
        with contextlib.ExitStack() as stack:
            body: object = data
            if isinstance(data, Path):
                headers = {**headers, "Content-Length": str(data.stat().st_size)}
                body = stack.enter_context(data.open("rb"))
            for _ in range(MAX_REDIRECTS + 1):
                # The body goes in with the headers: setting Request.data later drops a Content-Length.
                request = urllib.request.Request(url, data=body, method=method, headers=headers)  # type: ignore[arg-type]
                credential = authorization or ("Bearer " + self.bearer if self.bearer else "")
                if credential and self.own(url):
                    request.add_header("Authorization", credential)
                timeout = min(TIMEOUT_SECONDS, self.remaining())
                try:
                    response = stack.enter_context(self.opener.open(request, timeout=timeout))
                except urllib.error.HTTPError as error:
                    location = error.headers.get("Location") if error.code in REDIRECTS else None
                    if method != "GET" or not location:
                        raise
                    error.close()
                    url = self.follow(url, location)
                    continue
                yield response
                return
            raise ImageError("BUNDLE_IMAGE_REDIRECTS")

    def retrying[T](self, code: str, action: Callable[[], T]) -> T:
        """`action`, run again on a transient failure (429, 5xx, a broken connection) up to ATTEMPTS times, while the
        deadline allows: it is checked before each attempt and each pause (a pause that would end past it is not
        taken)."""
        delay = BACKOFF_SECONDS
        for attempt in range(1, ATTEMPTS + 1):
            self.remaining()
            try:
                return action()
            except urllib.error.HTTPError as error:
                status = error.code
                error.close()
                if status != 429 and status < 500:
                    raise ImageError(code) from None
            except (OSError, http.client.HTTPException):
                # A broken connection, or an answer cut short or malformed (IncompleteRead, BadStatusLine).
                pass
            if attempt < ATTEMPTS:
                require(self.remaining() > delay, DEADLINE)
                self.sleep(delay)
                delay *= 2
        raise ImageError(code)

    def call(
        self,
        method: str,
        url: str,
        *,
        code: str,
        headers: dict[str, str] | None = None,
        data: bytes | Path | None = None,
        expect: tuple[int, ...] = (200,),
        missing: tuple[int, ...] = (),
        authorization: str = "",
    ) -> Answer:
        """One request with a small answer. An error status in `missing` comes back as is; any other unexpected
        answer is `code`."""

        def once() -> Answer:
            try:
                with self.send(method, url, headers or {}, data, authorization) as response:
                    body = response.read(MAX_SMALL_BYTES + 1)
                    status, answered = response.status, response.headers
            except urllib.error.HTTPError as error:
                if error.code not in missing:
                    raise
                error.close()
                return Answer(error.code, error.headers, b"")
            require(len(body) <= MAX_SMALL_BYTES and status in expect, code)
            return Answer(status, answered, body)

        return self.retrying(code, once)

    def has_blob(self, digest: str) -> bool:
        """Whether the repository holds the blob: 200, or a redirect to where it is served."""
        answer = self.call(
            "HEAD", self.url("blobs/" + digest), code="BUNDLE_IMAGE_PUSH_FAILED", missing=(*REDIRECTS, 404)
        )
        return answer.status != 404

    def upload(self, digest: str, data: bytes | Path) -> None:
        """A monolithic upload: open a session, put the whole blob with its digest; a new session if that fails."""
        for session in range(2):
            opened = self.call("POST", self.url("blobs/uploads/"), code="BUNDLE_IMAGE_PUSH_FAILED", expect=(202,))
            location = opened.headers.get("Location") or ""
            require(location, "BUNDLE_IMAGE_PUSH_FAILED")
            target = self.follow(self.base + "/", location)
            target += ("&" if "?" in target else "?") + urllib.parse.urlencode({"digest": digest})
            try:
                self.call(
                    "PUT",
                    target,
                    code="BUNDLE_IMAGE_PUSH_FAILED",
                    headers={"Content-Type": "application/octet-stream"},
                    data=data,
                    expect=(201,),
                )
                return
            except ImageError as error:
                if session or str(error) == DEADLINE:
                    raise

    def tagged(self, reference: str) -> str | None:
        """The digest of the manifest the tag names, or None when there is no such tag."""
        answer = self.call(
            "HEAD",
            self.url("manifests/" + reference),
            code="BUNDLE_IMAGE_PUSH_FAILED",
            headers=ACCEPT,
            missing=(404,),
        )
        if answer.status == 404:
            return None
        found = answer.headers.get("Docker-Content-Digest")
        require(isinstance(found, str) and DIGEST.fullmatch(found), "BUNDLE_IMAGE_PUSH_FAILED")
        return found

    def put_manifest(self, reference: str, body: bytes) -> str:
        """Puts the manifest at `reference`; answers its digest once the registry confirms it is the body's."""
        answer = self.call(
            "PUT",
            self.url("manifests/" + reference),
            code="BUNDLE_IMAGE_PUSH_FAILED",
            headers={"Content-Type": MANIFEST_TYPE},
            data=body,
            expect=(201,),
        )
        confirmed = answer.headers.get("Docker-Content-Digest")
        if not confirmed:
            read = self.call(
                "HEAD", self.url("manifests/" + reference), code="BUNDLE_IMAGE_PUSH_UNCONFIRMED", headers=ACCEPT
            )
            confirmed = read.headers.get("Docker-Content-Digest")
        require(confirmed == sha256(body), "BUNDLE_IMAGE_PUSH_UNCONFIRMED")
        return sha256(body)

    def get(self, path: str, code: str, headers: dict[str, str] | None = None) -> bytes:
        return self.call("GET", self.url(path), code=code, headers=headers).body

    def download(self, digest: str, size: int, target: Path) -> None:
        """The blob, streamed into `target` while hashing it: exactly `size` bytes with that digest."""

        def once() -> None:
            hashed, count = hashlib.sha256(), 0
            with self.send("GET", self.url("blobs/" + digest), {}, None) as response, target.open("wb") as out:
                for chunk in iter(lambda: response.read(bundle_tar.CHUNK), b""):
                    self.remaining()
                    count += len(chunk)
                    require(count <= size, "BUNDLE_IMAGE_LAYER_MISMATCH")
                    hashed.update(chunk)
                    out.write(chunk)
            require(count == size and "sha256:" + hashed.hexdigest() == digest, "BUNDLE_IMAGE_LAYER_MISMATCH")

        self.retrying("BUNDLE_IMAGE_PULL_FAILED", once)


def packed(sha256_hex: str, size: str) -> tuple[str, int]:
    """The digest and size the bundle job answered, in the forms its outputs take."""
    require(HEX_DIGEST.fullmatch(sha256_hex) and BYTES.fullmatch(size), "BUNDLE_IMAGE_INPUT_INVALID")
    return sha256_hex, int(size)


def push(
    registry: Registry, tar: Path, sha: str, user: str, password: str, *, expected: tuple[str, int]
) -> dict[str, str]:
    """Publishes the checked tar, which must be the `expected` (SHA-256, size) the bundle job packed, as the image of
    tag `vps-bundle-<sha>`, within PUSH_DEADLINE_SECONDS; answers its name, digest and pinned ref. A tag naming another
    image stays as it is."""
    registry.limit(PUSH_DEADLINE_SECONDS)
    reference = tag(sha)
    hexdigest, size = bundle_tar.digest(tar)
    require((hexdigest, size) == expected, "BUNDLE_IMAGE_NOT_PACKED")
    bundle_tar.check(tar)
    source = json.loads(bundle_tar.member(tar, bundle_tar.PREFIX + "manifest.json"))
    require(isinstance(source, dict) and source.get("source_sha") == sha, "BUNDLE_IMAGE_SOURCE_MISMATCH")
    layer = "sha256:" + hexdigest
    config_bytes = config(layer)
    body = manifest(config_bytes, layer, size)
    registry.authorize("push,pull", user, password)
    require(registry.tagged(reference) in (None, sha256(body)), "BUNDLE_IMAGE_TAG_TAKEN")
    for digest, data in ((layer, tar), (sha256(config_bytes), config_bytes)):
        if not registry.has_blob(digest):
            registry.upload(digest, data)
    digest = registry.put_manifest(reference, body)
    name = f"{registry.host}/{registry.name}"
    return {"name": name, "digest": digest, "image": f"{name}@{digest}", "tag": reference, "layer": layer}


def pull(registry: Registry, sha: str, layer: str, size: int, target: Path) -> str:
    """The tag `vps-bundle-<sha>`, read anonymously, must be exactly the image `push` makes for this layer; its layer is
    then written to `target`, before the registry's deadline (its caller's). Answers the manifest's digest."""
    require(DIGEST.fullmatch(layer) and 0 < size <= bundle_tar.MAX_BUNDLE_BYTES, "BUNDLE_IMAGE_LAYER_MISMATCH")
    registry.authorize("pull")
    body = registry.get("manifests/" + tag(sha), "BUNDLE_IMAGE_PULL_FAILED", ACCEPT)
    config_bytes = config(layer)
    if body != manifest(config_bytes, layer, size):
        try:
            layers = json.loads(body).get("layers")
        except (ValueError, AttributeError):
            layers = None
        require(isinstance(layers, list) and len(layers) == 1, "BUNDLE_IMAGE_LAYERS")
        require(layers[0] == {"digest": layer, "mediaType": LAYER_TYPE, "size": size}, "BUNDLE_IMAGE_LAYER_MISMATCH")
        raise ImageError("BUNDLE_IMAGE_MANIFEST_MISMATCH")
    served = registry.get("blobs/" + sha256(config_bytes), "BUNDLE_IMAGE_PULL_FAILED")
    require(served == config_bytes, "BUNDLE_IMAGE_CONFIG_MISMATCH")
    registry.download(layer, size, target)
    return sha256(body)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("push",))
    parser.add_argument("--tar", type=Path, required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--bundle-sha256", required=True)
    parser.add_argument("--bundle-bytes", required=True)
    parser.add_argument("--github-output", type=Path, required=True)
    args = parser.parse_args(argv)
    result: dict[str, object]
    try:
        expected = packed(args.bundle_sha256, args.bundle_bytes)
        user, password = os.environ.get("GITHUB_ACTOR", ""), os.environ.get("GH_TOKEN", "")
        require(user and password, "BUNDLE_IMAGE_CREDENTIALS_MISSING")
        published = push(Registry(repository()), args.tar, args.sha, user, password, expected=expected)
        with args.github_output.open("a", encoding="utf-8") as outputs:
            outputs.writelines(f"{key}={published[key]}\n" for key in ("name", "digest", "image"))
        result = {"event": "vps_bundle_publish", "status": "published", **published}
    except (ImageError, bundle_tar.BundleTarError) as error:
        result = {"event": "vps_bundle_publish", "status": "failed", "code": str(error)}
    except (OSError, ValueError, KeyError, http.client.HTTPException):
        result = {"event": "vps_bundle_publish", "status": "failed", "code": "BUNDLE_IMAGE_INPUT_INVALID"}
    line = json.dumps(result, sort_keys=True)
    print(line, flush=True)
    if result["status"] == "published":
        return 0
    # The job continues on error until PR 7, so the code is also an annotation on the run.
    print(f"::warning title={TITLE}::{line}", flush=True)
    return 1


if __name__ == "__main__":
    sys.exit(main())
