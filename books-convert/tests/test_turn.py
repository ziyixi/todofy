"""One book from the shelf and back, with the conversion really in a process of its own."""

import json
import re
import shutil
import tempfile
import threading
import unittest
from collections.abc import Callable
from pathlib import Path
from unittest import mock

import httpx
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.wire_json import to_wire

from books_convert import turn as subject
from books_convert.shelf import Shelf
from tests import books, scans

PART = 4096


def refused(status: int, reason: str) -> httpx.Response:
    return httpx.Response(status, json={"error": {"details": [{"reason": reason}]}})


def model(number: int) -> httpx.Response:
    """What the shelf answers for a page of the scanned book."""
    said = scans.reading(number)
    return refused(409, "PAGE_UNREADABLE") if said is None else httpx.Response(200, json=to_wire(said))


def model_until(last: int, status: int, reason: str) -> Callable[[int], httpx.Response]:
    """The same model, away from page `last` on."""
    return lambda number: model(number) if number < last else refused(status, reason)


def not_a_pdf(path: Path) -> None:
    path.write_bytes(b"no file of that kind " * 99)


class FakeShelf:
    """Plays the Worker: hands out one file and keeps what comes back."""

    def __init__(self, file: bytes) -> None:
        self.file, self.lost_at = file, ""
        self.calls: list[tuple[str, dict]] = []
        self.files: dict[str, bytes] = {}
        # What the model says of each page, or the reason it does not; an empty page by default.
        self.says: Callable[[int], httpx.Response] = lambda _: httpx.Response(200, json={})
        self.read: list[int] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/api/convert/v1/")
        if self.lost_at and self.lost_at in path:
            return httpx.Response(409, json={"error": {"details": [{"reason": "LEASE_LOST"}]}})
        if page := re.search(r"pages/(\d+):read$", path):
            assert request.headers["x-lease"] == "lease-1"
            assert request.content.startswith(b"\xff\xd8\xff")
            self.read.append(int(page[1]))
            return self.says(int(page[1]))
        if part := re.search(r"parts/(\d+)$", path):
            at = int(part[1]) * PART
            return httpx.Response(200, content=self.file[at : at + PART])
        if name := re.search(r"files/(.+)$", path):
            self.files[name[1]] = request.content
            return httpx.Response(200, json={})
        self.calls.append((path, json.loads(request.content)))
        return httpx.Response(200, json={})

    def said(self, call: str) -> list[dict]:
        return [body for path, body in self.calls if path == call]


class TurnTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder, self.stop, self.beats = Path(folder.name), threading.Event(), 0

    def beat(self) -> None:
        self.beats += 1

    def take(
        self,
        make: Callable[[Path], None],
        *,
        lost_at: str = "",
        missing: int = 0,
        says: Callable[[int], httpx.Response] | None = None,
    ) -> tuple[FakeShelf, dict]:
        """Convert the file that `make` writes; the shelf's side and the line for the log."""
        source = self.folder / "source.pdf"
        make(source)
        fake = FakeShelf(source.read_bytes())
        fake.lost_at, fake.says = lost_at, says or fake.says
        size = len(fake.file)
        book = pb.ClaimBookResponse(
            book_id="b-0123456789",
            lease="lease-1",
            part_count=-(-size // PART),
            size_bytes=size + missing,
            page_attempts=2,
        )
        shelf = Shelf("https://shelf.test", ["token"], transport=httpx.MockTransport(fake), sleep=lambda _: None)
        self.addCleanup(shelf.close)
        work = self.folder / "work"
        work.mkdir()
        return fake, subject.turn(shelf, book, work, stop=self.stop, beat=self.beat)

    def test_a_book_arrives_whole(self) -> None:
        fake, line = self.take(books.small_book)
        self.assertEqual((line["event"], line["pages"]), ("converted", 8))
        self.assertEqual(line["lost"], 0)
        (facts,) = fake.said("books:finish")
        self.assertEqual((facts["title"], facts["file_count"]), ("The Keeper's Book", len(fake.files)))
        self.assertLessEqual({"book.json", "find.json", "cover.webp", "c000.json", "p/8.webp"}, set(fake.files))
        self.assertEqual(fake.said("books:fail"), [])
        self.assertGreater(self.beats, 0)
        self.assertNotIn("Keeper", json.dumps(line), "the log holds no word of a book")

    def test_a_file_without_a_book_says_why(self) -> None:
        cases: dict[str, Callable[[Path], None]] = {
            "not_a_pdf": not_a_pdf,
            "locked": books.locked,
            "pictures_only": books.pictures_only,
        }
        for cause, make in cases.items():
            with self.subTest(cause):
                fake, line = self.take(make)
                self.assertEqual(fake.said("books:fail"), [{"lease": "lease-1", "cause": cause}])
                self.assertEqual((line["event"], line["cause"], fake.files), ("failed", cause.upper(), {}))
                shutil.rmtree(self.folder / "work")

    def test_a_scanned_book_is_read_page_by_page(self) -> None:
        fake, line = self.take(scans.scan, says=model)
        self.assertEqual((line["event"], line["pages"]), ("converted", 8))
        self.assertEqual(sorted(fake.read), [*range(1, 9), 8], "a page nobody can read is asked for twice")
        (facts,) = fake.said("books:finish")
        self.assertEqual((facts["title"], facts["file_count"]), ("The Keeper's Book", len(fake.files)))
        self.assertIn("The river at night", fake.files["find.json"].decode())
        self.assertNotIn("Keeper", json.dumps(line), "the log holds no word of a book")

    def test_a_book_waits_while_no_model_can_read(self) -> None:
        for status, reason in ((503, "READER_AWAY"), (429, "READING_LIMIT")):
            with self.subTest(reason):
                fake, line = self.take(scans.scan, says=model_until(3, status, reason))
                self.assertEqual(fake.said("books:fail"), [{"lease": "lease-1", "cause": reason.lower()}])
                self.assertEqual((line["event"], line["cause"], fake.files), ("failed", reason, {}))
                shutil.rmtree(self.folder / "work")

    def test_a_file_that_came_short_is_tried_again(self) -> None:
        fake, line = self.take(books.locked, missing=1)
        self.assertEqual(fake.said("books:fail"), [{"lease": "lease-1", "cause": "converter"}])
        self.assertEqual(line["at"], "size")

    def test_a_process_that_dies_fails_the_book_only(self) -> None:
        failed = shutil.which("false")
        self.assertIsNotNone(failed)
        with mock.patch.object(subject.sys, "executable", failed):
            fake, line = self.take(books.small_book)
        self.assertEqual((line["cause"], line["at"]), ("CONVERTER", "exit 1"))
        self.assertEqual(len(fake.said("books:fail")), 1)

    def test_a_conversion_without_end_is_stopped(self) -> None:
        with mock.patch.object(subject, "LONGEST_SECONDS", -1):
            fake, line = self.take(books.small_book)
        self.assertEqual(fake.said("books:fail"), [{"lease": "lease-1", "cause": "too_large"}])
        self.assertEqual(line["at"], "timeout")

    def test_a_lost_book_is_dropped(self) -> None:
        fake, line = self.take(books.small_book, lost_at="files/")
        self.assertEqual((line["event"], fake.said("books:finish"), fake.said("books:fail")), ("dropped", [], []))

    def test_the_end_of_the_service_gives_the_book_back(self) -> None:
        self.stop.set()
        fake, line = self.take(books.small_book)
        self.assertEqual(fake.said("books:fail"), [{"lease": "lease-1", "cause": "converter"}])
        self.assertEqual((line["event"], fake.files), ("stopped", {}))


if __name__ == "__main__":
    unittest.main()
