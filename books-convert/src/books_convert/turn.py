"""One book from the shelf and back: fetch the file, convert it in a process of its own, hand over what it wrote."""

import contextlib
import json
import queue
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path
from typing import IO, Any

from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.books.convert.v1.books_convert_service_pb import FailBookRequest_Cause as Cause
from ziyixi_tracing import inside, step

from books_convert.shelf import LeaseLost, Shelf, ShelfError

# A conversion that takes longer is stopped. The largest book measured, 3,251 pages, takes eight minutes.
LONGEST_SECONDS = 45 * 60
# Each page of a scanned book gives it as much more: a model takes some seconds for one, and several are read at once.
PAGE_SECONDS = 30
# The pages read at once, below what the Model Router lets the shelf ask at one time (its settings/budget.json).
READERS = 6
# The lease is ten minutes; a call this often keeps it.
REPORT_SECONDS = 60
UPLOADS = 8
FILES_MAX = 20_000
# Of the 100 the shelf shows: fetching ends at the first, converting at the second, and the rest is handing over.
FETCHED, CONVERTED = 5, 85


class Stopped(Exception):
    """The service is ending: the book goes back to wait."""


class Failed(Exception):
    """There is no book in the file, or none this time."""

    def __init__(self, cause: Cause, at: str = "") -> None:
        super().__init__(cause.name)
        self.cause, self.at = cause, at


class Teller:
    """Tells the shelf how far the book is, at most once in REPORT_SECONDS unless it moved."""

    def __init__(self, report: Callable[[int], None], beat: Callable[[], None]) -> None:
        self._report, self._beat = report, beat
        self._percent, self._told, self._lock = 0, time.monotonic(), threading.Lock()

    def tell(self, percent: int | None = None) -> None:
        """Note the progress, and pass it on when it is time."""
        self._beat()
        with self._lock:
            now, before = time.monotonic(), self._percent
            self._percent = max(before, percent or 0)
            due = REPORT_SECONDS if self._percent < before + 5 else 3
            if now - self._told < due:
                return
            self._told = now
        self._report(self._percent)


def _lines(stream: IO[str], into: "queue.Queue[dict[str, Any] | Exception | None]") -> None:
    for line in stream:
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            into.put(value)
    into.put(None)


def read_page(shelf: Shelf, book: pb.ClaimBookResponse, page: Path) -> None:
    """Have the picture of a scanned page read, and put what it says beside it: nothing for a page nobody can read."""
    for _ in range(max(1, book.page_attempts)):
        try:
            said = shelf.read(book, int(page.stem), page.read_bytes())
        except ShelfError as error:
            if error.code in ("READER_AWAY", "READING_LIMIT"):
                raise Failed(Cause[error.code]) from None
            if error.code != "PAGE_UNREADABLE":
                raise
        else:
            page.with_suffix(".json").write_bytes(said)
            break
    page.unlink()


def _no_reader(page: Path) -> None:
    raise Failed(Cause.READER_AWAY, page.name)


def convert_apart(
    path: Path,
    folder: Path,
    teller: Teller,
    stop: threading.Event,
    read: Callable[[Path], None] = _no_reader,
) -> int | None:
    """Return the missing words per thousand, when measured. `read` has the picture of a scanned page read."""
    command = [sys.executable, "-m", "books_convert.apart", str(path), str(folder)]
    child = subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True
    )
    lines: queue.Queue[dict[str, Any] | Exception | None] = queue.Queue()
    assert child.stdout is not None
    assert child.stdin is not None
    answers, told = child.stdin, threading.Lock()
    reader = threading.Thread(target=_lines, args=(child.stdout, lines), daemon=True)
    reader.start()
    end = time.monotonic() + LONGEST_SECONDS
    refusal: dict[str, Any] | None = None
    lost: int | None = None
    readers = ThreadPoolExecutor(READERS)

    def have_read(page: Path) -> None:
        try:
            read(page)
            with told:
                answers.write(".")
                answers.flush()
        except Exception as error:  # noqa: BLE001 - whatever it is ends the conversion, in the thread that runs it
            lines.put(error)

    try:
        while True:
            if stop.is_set():
                raise Stopped
            if time.monotonic() > end:
                raise Failed(Cause.TOO_LARGE, "timeout")
            try:
                line = lines.get(timeout=1)
            except queue.Empty:
                teller.tell()
                continue
            if line is None:
                break
            if isinstance(line, Exception):
                raise line
            if "cause" in line:
                refusal = line
            elif isinstance(line.get("page"), int):
                end += PAGE_SECONDS
                readers.submit(inside(have_read), folder.with_name("pages") / f"{line['page']}.jpg")
            elif isinstance(line.get("lost"), int) and 0 <= line["lost"] <= 1000:
                lost = line["lost"]
            elif isinstance(line.get("percent"), int):
                teller.tell(FETCHED + (CONVERTED - FETCHED) * line["percent"] // 100)
        code = child.wait(timeout=30)
    finally:
        # A page still being read ends by itself; nobody waits for it.
        readers.shutdown(wait=False, cancel_futures=True)
        child.kill()
        child.wait()
        reader.join()
        child.stdout.close()
        with told, contextlib.suppress(OSError):
            answers.close()
    if refusal is not None:
        cause = Cause.__members__.get(str(refusal["cause"]), Cause.CONVERTER)
        raise Failed(cause, str(refusal.get("at", ""))[:80])
    if code != 0:
        raise Failed(Cause.CONVERTER, f"exit {code}")
    return lost


def _fetch(shelf: Shelf, book: pb.ClaimBookResponse, path: Path, teller: Teller) -> None:
    with path.open("wb") as out:
        for part in shelf.parts(book):
            out.write(part)
            teller.tell()
    if path.stat().st_size != book.size_bytes:
        raise Failed(Cause.CONVERTER, "size")


def _hand_over(shelf: Shelf, book: pb.ClaimBookResponse, folder: Path, *, teller: Teller, stop: threading.Event) -> int:
    paths = sorted(p for p in folder.rglob("*") if p.is_file())
    if len(paths) > FILES_MAX:
        raise Failed(Cause.TOO_LARGE, "files")

    def put(path: Path) -> None:
        if not stop.is_set():
            shelf.put(book, path.relative_to(folder).as_posix(), path)

    with ThreadPoolExecutor(UPLOADS) as pool:
        try:
            for done, _ in enumerate(pool.map(inside(put), paths), 1):
                teller.tell(CONVERTED + (99 - CONVERTED) * done // len(paths))
        except BaseException:
            pool.shutdown(cancel_futures=True)
            raise
    if stop.is_set():
        raise Stopped
    return len(paths)


def _facts(folder: Path, lease: str, count: int) -> pb.FinishBookRequest:
    said = json.loads((folder / "book.json").read_text())
    return pb.FinishBookRequest(
        lease=lease,
        title=said["title"],
        author=said["author"],
        language_code=said["lang"],
        page_count=said["pages"],
        letter_count=said["n"],
        cover_width=said["cover"][0],
        cover_height=said["cover"][1],
        file_count=count,
    )


def turn(
    shelf: Shelf, book: pb.ClaimBookResponse, folder: Path, *, stop: threading.Event, beat: Callable[[], None]
) -> dict[str, object]:
    """Convert the claimed book in `folder`, an empty one. What happened comes back as a line for the log."""
    started, out = time.monotonic(), folder / "book"
    teller = Teller(partial(shelf.report, book.lease), beat)
    line: dict[str, object] = {"book": book.book_id, "bytes": book.size_bytes}
    try:
        out.mkdir()
        with step("book.fetch", [book.book_id]):
            _fetch(shelf, book, folder / "file.pdf", teller)
        with step("book.convert", [book.book_id]):
            lost = convert_apart(folder / "file.pdf", out, teller, stop, partial(read_page, shelf, book))
            if lost is not None:
                line["lost"] = lost
        with step("book.hand_over", [book.book_id]):
            count = _hand_over(shelf, book, out, teller=teller, stop=stop)
        facts = _facts(out, book.lease, count)
        shelf.finish(facts)
        line |= {"event": "converted", "pages": facts.page_count, "files": facts.file_count}
    except LeaseLost:
        line |= {"event": "dropped"}
    except Failed as failed:
        shelf.fail(book.lease, failed.cause)
        line |= {"event": "failed", "cause": failed.cause.name, "at": failed.at}
    except Stopped:
        shelf.fail(book.lease, Cause.STOPPED)
        line |= {"event": "stopped"}
    except ShelfError as error:
        # The shelf is away: the lease ends by itself, and the book waits again.
        line |= {"event": "gave_up", "code": error.code}
    return line | {"seconds": round(time.monotonic() - started)}
