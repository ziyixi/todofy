"""The client: the token both sides derive, and what it does with each answer."""

import hashlib
import http.server
import itertools
import json
import tempfile
import threading
import time
import tomllib
import unittest
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from unittest import mock

import httpx
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb

from books_convert import shelf as subject
from books_convert.shelf import LeaseLost, Shelf, ShelfError

BOOK = pb.ClaimBookResponse(book_id="b-0123456789", lease="lease-1", part_count=2, size_bytes=9)


def refusal(status: int, reason: str) -> httpx.Response:
    return httpx.Response(status, json={"error": {"code": status, "details": [{"reason": reason}]}})


class ShelfTest(unittest.TestCase):
    def shelf(self, *answers: httpx.Response | Exception | Callable[[httpx.Request], httpx.Response]) -> Shelf:
        """A shelf that gives these answers in turn."""
        self.asked: list[httpx.Request] = []
        self.waited: list[float] = []
        left = list(answers)

        def answer(request: httpx.Request) -> httpx.Response:
            self.asked.append(request)
            following = left.pop(0)
            if isinstance(following, Exception):
                raise following
            return following(request) if callable(following) else following

        self.beat = mock.Mock()
        transport = httpx.MockTransport(answer)
        shelf = Shelf(
            "https://shelf.test", ["old", "new"], transport=transport, sleep=self.waited.append, beat=self.beat
        )
        self.addCleanup(shelf.close)
        return shelf

    def test_it_waits_as_long_as_app_toml_says(self) -> None:
        """A program without a library for it states the limits of its calls itself (docs/service-kit.md)."""
        declared = tomllib.loads((Path(__file__).parents[1] / "app.toml").read_text())["dependencies"]
        (books,) = (item for item in declared if item["id"] == "books")
        tries = len(subject.WAITS) + 1
        whole = tries * subject.WHOLE_SECONDS + sum(subject.WAITS)
        self.assertEqual(
            (books["attempts"], books["attempt_ms"], books["deadline_ms"]),
            (tries, subject.WHOLE_SECONDS * 1000, whole * 1000),
        )

    def test_a_claim_answers_a_book_or_none(self) -> None:
        shelf = self.shelf(
            httpx.Response(200, json={"book_id": "b-0123456789", "lease": "lease-1", "part_count": 2, "size_bytes": 9}),
            httpx.Response(200, json={}),
        )
        self.assertEqual(shelf.claim(), BOOK)
        self.assertIsNone(shelf.claim())
        self.assertEqual(self.asked[0].url.path, "/api/convert/v1/books:claim")
        self.assertEqual(json.loads(self.asked[0].content), {"edition": subject.EDITION})
        self.assertEqual(self.asked[0].headers["authorization"], "Bearer old")
        self.assertNotIn("python", self.asked[0].headers["user-agent"])

    def test_a_claim_is_not_repeated(self) -> None:
        shelf = self.shelf(httpx.ConnectError("away"))
        with self.assertRaises(ShelfError) as caught:
            shelf.claim()
        self.assertEqual((caught.exception.code, len(self.asked)), ("UNREACHABLE", 1))

    def test_the_other_token_is_tried_and_kept(self) -> None:
        shelf = self.shelf(refusal(401, "UNAUTHORIZED"), httpx.Response(200, json={}), httpx.Response(200, json={}))
        shelf.claim()
        shelf.claim()
        self.assertEqual([r.headers["authorization"][7:] for r in self.asked], ["old", "new", "new"])

    def test_no_token_opens_it(self) -> None:
        with self.assertRaises(ShelfError) as caught:
            self.shelf(refusal(401, "UNAUTHORIZED"), refusal(401, "UNAUTHORIZED")).claim()
        self.assertEqual(caught.exception.code, "UNAUTHORIZED")

    def test_a_shelf_that_is_away_is_asked_again(self) -> None:
        shelf = self.shelf(httpx.ReadTimeout("slow"), refusal(503, "RESTORE_RUNNING"), httpx.Response(200, json={}))
        shelf.report("lease-1", 140)
        self.assertEqual(json.loads(self.asked[-1].content), {"lease": "lease-1", "progress_percent": 100})
        self.assertEqual(self.waited, [1.0, 3.0])

    def test_a_part_that_drips_in_is_asked_for_again(self) -> None:
        """Each piece comes in time, but the answer would take hours: the read timeout alone never ends that."""
        clock = itertools.count(start=time.monotonic(), step=40)
        dripped: list[bytes] = []

        async def drip() -> AsyncIterator[bytes]:
            for _ in range(1_000):
                dripped.append(b"x")
                yield b"x"

        shelf = self.shelf(lambda _: httpx.Response(200, content=drip()), httpx.Response(200, content=b"whole"))
        with mock.patch("books_convert.shelf.monotonic", lambda: next(clock)):
            part = next(shelf.parts(BOOK))
        self.assertEqual((part, self.waited), (b"whole", [1.0]))
        self.assertEqual(len(dripped), 4, "it was left after 150 seconds")
        self.assertEqual(self.beat.call_count, 2, "each try is a sign of life")

    def test_rotating_the_token_does_not_reset_the_attempt_budget(self) -> None:
        shelf = self.shelf(refusal(401, "UNAUTHORIZED"), httpx.Response(200, content=b"stored"))
        clock = itertools.count(start=time.monotonic(), step=80)
        with mock.patch("books_convert.shelf.monotonic", lambda: next(clock)), self.assertRaises(httpx.ReadTimeout):
            shelf._once("GET", "part", {}, None, slow=True)
        self.assertEqual(len(self.asked), 2)

    def test_last_read_cannot_wait_past_the_whole_deadline(self) -> None:
        """An answer starts, drips bytes, then stalls just before the attempt would end."""
        stop = threading.Event()

        class Drip(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                self.send_response(200)
                self.send_header("content-length", "100")
                self.end_headers()
                for _ in range(4):
                    self.wfile.write(b"x")
                    self.wfile.flush()
                    if stop.wait(0.1):
                        return
                stop.wait(3)

            def log_message(self, format: str, *args: object) -> None:
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Drip)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(stop.set)
        shelf = Shelf(f"http://127.0.0.1:{server.server_port}", ["synthetic"])
        self.addCleanup(shelf.close)
        with (
            mock.patch.object(subject, "WHOLE_SECONDS", 0.6),
            mock.patch.object(subject, "_READING", httpx.Timeout(2.5)),
        ):
            started = time.monotonic()
            with self.assertRaises(httpx.ReadTimeout):
                shelf._once("GET", "part", {}, None, slow=True)
            took = time.monotonic() - started
        self.assertGreaterEqual(took, 0.5)
        self.assertLess(took, 1.1)

    def test_it_gives_up_with_the_reason(self) -> None:
        shelf = self.shelf(*[refusal(503, "RESTORE_RUNNING")] * 5)
        with self.assertRaises(ShelfError) as caught:
            shelf.report("lease-1", 1)
        self.assertEqual((caught.exception.code, len(self.waited)), ("RESTORE_RUNNING", 4))

    def test_a_lost_lease_and_a_refusal_are_final(self) -> None:
        with self.assertRaises(LeaseLost):
            self.shelf(refusal(409, "LEASE_LOST")).report("lease-1", 1)
        with self.assertRaises(ShelfError) as caught:
            self.shelf(refusal(400, "<b>no reason</b>")).report("lease-1", 1)
        self.assertEqual(caught.exception.code, "HTTP_400")

    def test_files_travel_with_their_lease_and_digest(self) -> None:
        shelf = self.shelf(
            httpx.Response(200, content=b"first"), httpx.Response(200, content=b"last"), httpx.Response(200)
        )
        self.assertEqual(b"".join(shelf.parts(BOOK)), b"firstlast")
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "p1.webp").write_bytes(b"picture")
            shelf.put(BOOK, "p/1.webp", Path(folder) / "p1.webp")
        paths = [r.url.path.removeprefix("/api/convert/v1/books/b-0123456789/") for r in self.asked]
        self.assertEqual(paths, ["parts/0", "parts/1", "files/p/1.webp"])
        self.assertEqual({r.headers["x-lease"] for r in self.asked}, {"lease-1"})
        self.assertEqual(self.asked[-1].headers["x-part-sha256"], hashlib.sha256(b"picture").hexdigest())


if __name__ == "__main__":
    unittest.main()
