"""One conversion in a process of its own: `python -m books_convert.apart <file> <folder>`.

The file comes from anywhere, and the library that reads it is written in C: a file that breaks it, or that asks for all
the memory there is, ends this process and not the service. It writes the book's files into the folder and says on its
standard output, one JSON object a line, how far it is (`{"percent": 40}`), how many source words per thousand are
missing (`{"lost": 3}`) and, when there is no book, why
(`{"cause": "LOCKED"}`; `at` then names the line of code, never the file's words).

A scanned book is read by a model, which this process cannot ask: it draws page 7 as `pages/7.jpg` beside the folder and
says `{"page": 7}`. The service has it read (turn.py), puts what the page says into `pages/7.json`, or nothing when
nobody could read it, and sends one byte on the standard input for each page that is done with.
"""

import json
import os
import resource
import sys
import traceback
from collections.abc import Callable
from pathlib import Path

import pymupdf
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.wire_json import from_wire

from books_convert.book import Converted, convert
from books_convert.files import files
from books_convert.scan import convert_scan, is_scan, picture

PAGES_MAX = 5000
# Below the Pod's limit (platform/k3s/books-convert), so that a file too large ends in an answer.
MEMORY_BYTES = 1280 * 1024 * 1024
# Where reading ends and drawing begins, of the 100 this process reports: a scanned book's pages wait for a model.
READ_SHARE, SCAN_SHARE = 50, 80
# The pictures of a scanned book's pages that may wait to be read.
AHEAD = 24


class Refused(Exception):
    """The file cannot be converted: `cause` is a FailBookRequest.Cause."""

    def __init__(self, cause: str) -> None:
        super().__init__(cause)
        self.cause = cause


def opened(path: Path) -> pymupdf.Document:
    """The file, or Refused when there is no book in it."""
    try:
        doc = pymupdf.open(path, filetype="pdf")
    except (pymupdf.FileDataError, pymupdf.EmptyFileError, RuntimeError):
        raise Refused("NOT_A_PDF") from None
    if doc.needs_pass and not doc.authenticate(""):
        raise Refused("LOCKED")
    if not doc.is_pdf or len(doc) == 0:
        raise Refused("NOT_A_PDF")
    if len(doc) > PAGES_MAX:
        raise Refused("TOO_LARGE")
    return doc


def _sharing(say: Callable[[int], None], start: int, end: int) -> Callable[[int, int], None]:
    """Progress of one half of the work, as percents of all of it, each said once."""
    last = -1

    def progress(done: int, of: int) -> None:
        nonlocal last
        percent = start + (end - start) * done // max(1, of)
        if percent != last:
            last = percent
            say(percent)

    return progress


def _read(doc: pymupdf.Document, pages: Path, say: Callable[..., None]) -> Converted:
    """Have every page of a scanned book read and put the book together."""
    pages.mkdir()
    progress, done = _sharing(lambda percent: say(percent=percent), 0, SCAN_SHARE), 0

    def wait(until: int) -> None:
        nonlocal done
        while done < until:
            heard = os.read(0, 64)
            if not heard:
                # The service is gone, and nobody waits for the book.
                sys.exit(1)
            done += len(heard)
            progress(done, len(doc))

    for number in range(1, len(doc) + 1):
        wait(number - AHEAD)
        (pages / f"{number}.jpg").write_bytes(picture(doc[number - 1]))
        say(page=number)
    wait(len(doc))

    def reading(number: int) -> pb.PageReading | None:
        said = pages / f"{number}.json"
        return from_wire(pb.PageReading, json.loads(said.read_text())).message if said.exists() else None

    return convert_scan(doc, reading)


def run(path: Path, folder: Path, say: Callable[..., None]) -> None:
    """Write the files of the converted book into `folder`."""
    doc = opened(path)
    scan = is_scan(doc)

    def percent(value: int) -> None:
        say(percent=value)

    book = _read(doc, folder.with_name("pages"), say) if scan else convert(path, _sharing(percent, 0, READ_SHARE))
    if not any(chapter.letters for chapter in book.written.chapters):
        raise Refused("PICTURES_ONLY")
    if book.words:
        say(lost=round(1000 * book.lost_share))
    for file in files(path, book, _sharing(percent, SCAN_SHARE if scan else READ_SHARE, 100)):
        target = folder / file.path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(file.body)


def _where(error: BaseException) -> str:
    """The error's kind and the line of this package it came through last."""
    own = [f for f in traceback.extract_tb(error.__traceback__) if "books_convert" in f.filename]
    return type(error).__name__ + (f" {Path(own[-1].filename).name}:{own[-1].lineno}" if own else "")


def main() -> int:
    """Convert the file named on the command line."""
    # What the libraries print goes nowhere near the lines the service reads.
    answers = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_BYTES, MEMORY_BYTES))
    pymupdf.TOOLS.mupdf_display_errors(False)
    pymupdf.TOOLS.mupdf_display_warnings(False)

    def say(**line: object) -> None:
        print(json.dumps(line), file=answers, flush=True)

    try:
        run(Path(sys.argv[1]), Path(sys.argv[2]), say)
    except Refused as refused:
        say(cause=refused.cause)
    except MemoryError:
        say(cause="TOO_LARGE")
    except Exception as error:  # noqa: BLE001 - whatever a stranger's file brings out is this book's failure
        say(cause="CONVERTER", at=_where(error))
    return 0


if __name__ == "__main__":
    sys.exit(main())
