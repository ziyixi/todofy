"""One conversion in a process of its own: `python -m books_convert.apart <file> <folder>`.

The file comes from anywhere, and the library that reads it is written in C: a file that breaks it, or that asks for all
the memory there is, ends this process and not the service. It writes the book's files into the folder and says on its
standard output, one JSON object a line, how far it is (`{"percent": 40}`) and, when there is no book, why
(`{"cause": "LOCKED"}`; `at` then names the line of code, never the file's words).
"""

import json
import os
import resource
import sys
import traceback
from collections.abc import Callable
from pathlib import Path

import pymupdf

from books_convert.book import convert
from books_convert.files import files
from books_convert.survey import words_per_page

PAGES_MAX = 5000
# Below the Pod's limit (platform/k3s/books-convert), so that a file too large ends in an answer.
MEMORY_BYTES = 1280 * 1024 * 1024
# A page of a scanned book has no letters, or a stamp's; the emptiest printed pages of a real text have more.
LETTERS_MIN = 20
# Where reading ends and drawing begins, of the 100 this process reports.
READ_SHARE = 50


class Refused(Exception):
    """The file cannot be converted: `cause` is a FailBookRequest.Cause."""

    def __init__(self, cause: str) -> None:
        super().__init__(cause)
        self.cause = cause


def check(path: Path) -> None:
    """Refuse a file there is no book in, before any work is done."""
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
    if words_per_page(doc) < LETTERS_MIN:
        raise Refused("PICTURES_ONLY")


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


def run(path: Path, folder: Path, say: Callable[[int], None]) -> None:
    """Write the files of the converted book into `folder`."""
    check(path)
    book = convert(path, _sharing(say, 0, READ_SHARE))
    for file in files(path, book, _sharing(say, READ_SHARE, 100)):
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
        run(Path(sys.argv[1]), Path(sys.argv[2]), lambda percent: say(percent=percent))
    except Refused as refused:
        say(cause=refused.cause)
    except MemoryError:
        say(cause="TOO_LARGE")
    except Exception as error:  # noqa: BLE001 - whatever a stranger's file brings out is this book's failure
        say(cause="CONVERTER", at=_where(error))
    return 0


if __name__ == "__main__":
    sys.exit(main())
