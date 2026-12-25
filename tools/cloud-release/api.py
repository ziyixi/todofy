"""Bounded provider requests; private response bodies never become diagnostics."""

import json
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from http.client import HTTPException, HTTPMessage
from typing import IO, Protocol

MAX_BYTES = 1_000_000
# A comparison's second page of one commit: GitHub lists the changed files (with their patches) only on the first
# page, so this answer keeps `status`, the counts and `merge_base_commit` and stays small however far apart the two
# commits are; the first page of a day's merges passed MAX_BYTES (2026-12-11).
COMPARE_PAGE = "?per_page=1&page=2"
# A read that got one of these, or no answer, is asked again after each wait: on 2026-12-22 one 500 from GitHub failed
# a release, which then waited out an hour. This layer never resends writes. Only the receipt recorder
# may repeat a write after readback. A refusal (4xx) is an answer.
UNAVAILABLE = frozenset({f"PROVIDER_HTTP_{code}" for code in (500, 502, 503, 504)} | {"PROVIDER_REQUEST_FAILED"})
READ_AGAIN_SECONDS = (2, 8)


class ReleaseError(ValueError):
    """A fixed diagnostic safe for public Actions logs."""


def http_status(error: Exception) -> int | None:
    match = re.fullmatch(r"PROVIDER_HTTP_([1-5][0-9]{2})", str(error))
    return int(match[1]) if match else None


class Reader(Protocol):
    """What a read-only caller needs: a provider path's decoded JSON answer (an Api, or another bounded reader)."""

    def call(self, path: str) -> object: ...


class NoRedirect(urllib.request.HTTPRedirectHandler):
    # The signature is urllib's: the override must accept what HTTPRedirectHandler passes positionally.
    def redirect_request(  # noqa: PLR0917
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: HTTPMessage,
        newurl: str,
    ) -> urllib.request.Request | None:
        return None


class Api:
    def __init__(
        self,
        provider: str,
        token: str,
        opener: urllib.request.OpenerDirector | None = None,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        if provider not in {"cloudflare", "github"} or not token:
            raise ReleaseError("PROVIDER_CREDENTIAL_MISSING")
        self.provider, self.token = provider, token
        self.base = "https://api.cloudflare.com/client/v4" if provider == "cloudflare" else "https://api.github.com"
        self.opener = opener or urllib.request.build_opener(NoRedirect())
        self.sleep = sleep

    def call(
        self,
        path: str,
        *,
        method: str = "GET",
        body: object = None,
        include_metadata: bool = False,
        object_body: bool = False,
    ) -> object:
        """`object_body`: the answer is a stored JSON object itself (R2's object read), not Cloudflare's envelope."""
        data = None if body is None else json.dumps(body).encode()
        return self.send(path, method=method, data=data, include_metadata=include_metadata, enveloped=not object_body)

    def send(
        self,
        path: str,
        *,
        method: str = "GET",
        data: bytes | None = None,
        content_type: str = "application/json",
        include_metadata: bool = False,
        enveloped: bool = True,
    ) -> object:
        """The same bounded request with a raw body (a Worker script upload's multipart form)."""
        comparison = self.provider == "github" and re.fullmatch(
            r"/repos/[A-Za-z0-9_][A-Za-z0-9_.-]*/[A-Za-z0-9_][A-Za-z0-9_.-]*/compare/[0-9a-f]{40}\.\.\.[0-9a-f]{40}"
            + re.escape(COMPARE_PAGE),
            path,
        )
        if not path.startswith("/") or (".." in path and not comparison) or "\n" in path:
            raise ReleaseError("PROVIDER_PATH_INVALID")
        request = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={
                "Authorization": "Bearer " + self.token,
                "Accept": "application/json",
                "Content-Type": content_type,
                "User-Agent": "TodofyPersonalCloud/1.0",
                **({"X-GitHub-Api-Version": "2022-11-28"} if self.provider == "github" else {}),
            },
        )
        waits = READ_AGAIN_SECONDS if method == "GET" else ()
        for wait in waits:
            try:
                return self._answer(request, include_metadata, enveloped)
            except ReleaseError as error:
                if str(error) not in UNAVAILABLE:
                    raise
            self.sleep(wait)
        return self._answer(request, include_metadata, enveloped)

    def _answer(self, request: urllib.request.Request, include_metadata: bool, enveloped: bool) -> object:
        method = request.get_method()
        try:
            with self.opener.open(request, timeout=30) as response:
                raw = response.read(MAX_BYTES + 1)
            if len(raw) > MAX_BYTES:
                raise ReleaseError("PROVIDER_RESPONSE_TOO_LARGE")
            result = json.loads(raw)
        except urllib.error.HTTPError as error:
            print(
                json.dumps(
                    {
                        "event": "release_provider_failure",
                        "provider": self.provider,
                        "method": method if method in {"GET", "POST", "PUT", "PATCH", "DELETE"} else "other",
                        "http_status": error.code,
                    }
                ),
                flush=True,
            )
            raise ReleaseError("PROVIDER_HTTP_" + str(error.code)) from None
        # HTTPException: the connection ended in the middle of the answer.
        except (OSError, HTTPException, ValueError) as error:
            if isinstance(error, ReleaseError):
                raise
            raise ReleaseError("PROVIDER_REQUEST_FAILED") from None
        if self.provider == "cloudflare" and enveloped:
            if not isinstance(result, dict) or result.get("success") is not True:
                raise ReleaseError("CLOUDFLARE_RESPONSE_INVALID")
            return result if include_metadata else result.get("result")
        return result
