"""The shelf's interface as the converter calls it: messages as wire JSON (proto/books/convert/v1), files as bytes.

A call that did not arrive, or that the shelf could not answer just now, is sent again a bounded number of times: every
one of them but ClaimBook means the same the second time, and a claim whose answer was lost ends with its lease.
"""

import asyncio
import contextlib
import hashlib
import re
import threading
import time
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path
from time import monotonic
from typing import Any

import httpx
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.wire_json import WireJsonError, from_wire, to_wire
from ziyixi_tracing import call

from books_convert.limits import limit, wait

PREFIX = "/api/convert/v1/"
# app.toml's [[dependencies]] says how long one try and all of them may take.
WAITS = (wait(1), wait(3), wait(9), wait(27))
_USUAL = httpx.Timeout(limit(60), connect=limit(10))
# The shelf waits 110 seconds for the model that reads a page (books/app.toml).
_READING = httpx.Timeout(limit(120), connect=limit(10))
# The limits above are for each piece of an answer. This one is for all of it, however steadily the pieces drip in.
WHOLE_SECONDS = limit(150)
# Raised with a change that makes the books better: the shelf then has the ones it holds converted again by themselves,
# all but the scanned ones (books/docs/design.md "Converted files").
EDITION = 1
_ROUTES = {binding.request: (binding.path_template, binding.response) for binding in pb.HTTP_BINDINGS}


class ShelfError(Exception):
    """A call failed; `code` is safe for a log."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class LeaseLost(ShelfError):
    """The book is another converter's by now, or gone: whatever was made of it is thrown away."""


def _again(status: int, code: str) -> bool:
    """Whether the same call may be answered in a moment."""
    return status >= 500 or (status == 429 and code != "READING_LIMIT")


def _reason(answer: httpx.Response) -> str:
    """The shelf's reason for a refusal: ErrorInfo.reason, or the bare status."""
    try:
        details = answer.json()["error"]["details"]
        found = next(item["reason"] for item in details if "reason" in item)
    except (ValueError, KeyError, TypeError, StopIteration):
        found = None
    known = isinstance(found, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", found)
    return found if known else f"HTTP_{answer.status_code}"


class Shelf:
    """The shelf at `origin`. `tokens` are tried in turn: while the report key changes, the older one still opens it."""

    def __init__(
        self,
        origin: str,
        tokens: Sequence[str],
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        sleep: Callable[[float], None] = time.sleep,
        beat: Callable[[], None] = lambda: None,
    ) -> None:
        self._tokens, self._sleep, self._beat = list(tokens), sleep, beat
        self._http = httpx.AsyncClient(
            base_url=origin,
            transport=transport,
            # Cloudflare turns away the names that HTTP libraries give themselves.
            headers={"user-agent": "todofy-books-convert/1"},
        )

        # Page readers share a connection pool. Its loop can cancel a stalled read at the absolute deadline.
        self._loop = asyncio.new_event_loop()
        self._stop = asyncio.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        with asyncio.Runner(loop_factory=lambda: self._loop) as runner:
            runner.run(self._stop.wait())
            runner.run(self._http.aclose())

    def close(self) -> None:
        """Let go of the connections and cancel outstanding page reads."""
        self._loop.call_soon_threadsafe(self._stop.set)
        self._thread.join()

    async def _whole(self, request: httpx.Request, ends: float) -> httpx.Response:
        """The remaining attempt budget includes headers, every body read and token rotation."""
        body = bytearray()
        try:
            async with asyncio.timeout_at(ends):
                async with contextlib.aclosing(await self._http.send(request, stream=True)) as answer:
                    async for piece in answer.aiter_bytes():
                        # Buffered pieces may not yield control to the timer.
                        if monotonic() >= ends:
                            raise TimeoutError
                        body += piece
                return httpx.Response(answer.status_code, content=bytes(body))
        except TimeoutError as error:
            raise httpx.ReadTimeout("shelf deadline exceeded", request=request) from error

    def _once(
        self, method: str, path: str, headers: dict[str, str], body: bytes | None, *, slow: bool
    ) -> httpx.Response:
        ends = monotonic() + WHOLE_SECONDS
        for token in list(self._tokens):
            with call("books", alone=False) as attempt:
                sent = {**headers, **attempt.headers, "authorization": f"Bearer {token}"}
                timeout = _READING if slow else _USUAL
                request = self._http.build_request(method, PREFIX + path, content=body, headers=sent, timeout=timeout)
                self._beat()
                answer = asyncio.run_coroutine_threadsafe(self._whole(request, ends), self._loop).result()
                attempt.answered(answer.status_code)
            if answer.status_code != 401:
                # The one that opened it goes first from now on.
                self._tokens.sort(key=lambda other: other != token)
                return answer
        raise ShelfError("UNAUTHORIZED")

    def _send(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str],
        body: bytes | None = None,
        tries: int = 5,
        slow: bool = False,
    ) -> bytes:
        code = "UNREACHABLE"
        for pause in (*WAITS[: tries - 1], None):
            try:
                answer = self._once(method, path, headers, body, slow=slow)
            except httpx.TransportError:
                code = "UNREACHABLE"
            else:
                if answer.is_success:
                    return answer.content
                code = _reason(answer)
                if code == "LEASE_LOST":
                    raise LeaseLost(code)
                if not _again(answer.status_code, code):
                    raise ShelfError(code)
            if pause is not None:
                self._sleep(pause)
        raise ShelfError(code)

    def _call(self, request: Any, *, tries: int = 5) -> Any:
        path, response = _ROUTES[type(request)]
        body = httpx.Request("POST", "http://shelf", json=to_wire(request)).content
        headers = {"content-type": "application/json"}
        raw = self._send("POST", path.removeprefix(PREFIX), headers=headers, body=body, tries=tries)
        try:
            return from_wire(response, httpx.Response(200, content=raw).json()).message
        except (ValueError, WireJsonError):
            raise ShelfError("ANSWER_INVALID") from None

    def claim(self) -> pb.ClaimBookResponse | None:
        """The book that waits longest, now the caller's; None when none waits."""
        taken = self._call(pb.ClaimBookRequest(edition=EDITION), tries=1)
        return taken if taken.book_id and taken.lease else None

    def report(self, lease: str, percent: int) -> None:
        """Say how far the book is, which also keeps it the caller's."""
        self._call(pb.ReportProgressRequest(lease=lease, progress_percent=min(100, max(0, percent))))

    def finish(self, facts: pb.FinishBookRequest) -> None:
        """Say that every file of the book is there."""
        self._call(facts)

    def fail(self, lease: str, cause: pb.FailBookRequest_Cause) -> None:
        """Say that the book cannot be converted, or not now."""
        self._call(pb.FailBookRequest(lease=lease, cause=cause))

    def parts(self, book: pb.ClaimBookResponse) -> Iterator[bytes]:
        """The owner's file, part by part."""
        for number in range(book.part_count):
            yield self._send("GET", f"books/{book.book_id}/parts/{number}", headers={"x-lease": book.lease})

    def read(self, book: pb.ClaimBookResponse, page: int, picture: bytes) -> bytes:
        """What a scanned page says, a PageReading as wire JSON. PAGE_UNREADABLE, READER_AWAY and READING_LIMIT say why
        there is none."""
        headers = {"x-lease": book.lease, "content-type": "image/jpeg"}
        said = self._send("POST", f"books/{book.book_id}/pages/{page}:read", headers=headers, body=picture, slow=True)
        try:
            from_wire(pb.PageReading, httpx.Response(200, content=said).json())
        except (ValueError, WireJsonError):
            raise ShelfError("ANSWER_INVALID") from None
        return said

    def put(self, book: pb.ClaimBookResponse, path: str, file: Path) -> None:
        """Hand over one converted file."""
        body = file.read_bytes()
        headers = {"x-lease": book.lease, "x-part-sha256": hashlib.sha256(body).hexdigest()}
        self._send("PUT", f"books/{book.book_id}/files/{path}", headers=headers, body=body)
