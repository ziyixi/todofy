"""The service: asks the shelf for a book twice a minute, converts one at a time, and says that it is well.

It keeps nothing: a book it had not finished when it ended waits on the shelf again (../../README.md). `identity` and
`probe` are what the test of the finished image runs (tools/bazel/python/container_test.py).
"""

import contextlib
import fcntl
import json
import os
import shutil
import signal
import sys
import tempfile
import threading
import time
import traceback
from collections.abc import Iterator
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from ziyixi_tracing import start, step

from books_convert.limits import wait
from books_convert.probe import probe
from books_convert.shelf import Shelf, ShelfError
from books_convert.tokens import read
from books_convert.turn import turn

POLL_SECONDS = wait(30)
AWAY_SECONDS = wait(60)
# The loop beats at least once a minute, also while it converts, and before every call; one call and the pause after it
# take less than three (shelf.py). After more than this it hangs, and the cluster starts the program again.
SILENT_SECONDS = 240
FOLDER = "book-"
_WORKSPACE = ".books-convert"
# The image names the commit it was built from here (tools/bazel/images/image_identity.py).
BUILD_INFO = Path("/opt/books-convert/build-info.json")


class Pulse:
    """When the loop last did something. It is made in the loop's thread."""

    def __init__(self) -> None:
        self._at, self._loop, self._told = time.monotonic(), threading.get_ident(), False

    def beat(self) -> None:
        """The loop is alive."""
        self._at = time.monotonic()

    def alive(self) -> bool:
        """Whether it was within SILENT_SECONDS. The first time it was not, the log and the traces learn where."""
        alive = time.monotonic() - self._at < SILENT_SECONDS
        if not alive and not self._told:
            self._told = True
            places = [
                f"{Path(at.filename).stem}.{at.name}"
                for at in traceback.extract_stack(sys._current_frames()[self._loop])
            ]
            log({"event": "hangs", "at": places})
            with step(f"hangs.{places[-1]}".lower()):
                pass
        return alive


def log(line: dict[str, object]) -> None:
    """One line of the log: ids, counts and codes, never a book's words."""
    print(json.dumps(line), flush=True)


def _source_sha() -> str | None:
    try:
        value = json.loads(BUILD_INFO.read_text())
    except (OSError, ValueError):
        return None
    return value.get("source_sha") if isinstance(value, dict) else None


def health_server(pulse: Pulse, port: int) -> ThreadingHTTPServer:
    """`/healthz`, as platform's status service reads it: which release runs, and whether the loop still does."""
    about = {"service": "books-convert", "source_sha": _source_sha()}
    about["release_request_id"] = os.environ.get("BOOKS_CONVERT_RELEASE_REQUEST_ID")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            alive = pulse.alive()
            body = json.dumps(about | {"status": "ok" if alive else "silent"}).encode()
            status = HTTPStatus.OK if alive else HTTPStatus.SERVICE_UNAVAILABLE
            if self.path != "/healthz":
                body, status = b"{}", HTTPStatus.NOT_FOUND
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            """Probes are not logged."""

    server = ThreadingHTTPServer(("", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@contextlib.contextmanager
def _in_use(folder: Path) -> Iterator[None]:
    """Two local converters may share a temporary directory. A killed process releases its lock."""
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def _clear() -> None:
    """Only the converter's own marked, unlocked folders can be reclaimed."""
    for folder in Path(tempfile.gettempdir()).glob(FOLDER + "????????"):
        with contextlib.suppress(FileNotFoundError, BlockingIOError):
            if folder.is_symlink() or not folder.is_dir() or folder.stat().st_uid != os.geteuid():
                continue
            marker = folder / _WORKSPACE
            if marker.is_symlink() or not marker.is_file():
                continue
            with _in_use(folder):
                if all(child.name in {_WORKSPACE, "book", "file.pdf", "pages"} for child in folder.iterdir()):
                    shutil.rmtree(folder)


def serve(shelf: Shelf, stop: threading.Event, pulse: Pulse) -> None:
    """Take books until told to stop."""
    away = ""
    while not stop.is_set():
        pulse.beat()
        try:
            book = shelf.claim()
        except ShelfError as error:
            if error.code != away:
                log({"event": "shelf_away", "code": error.code})
            away = error.code
            stop.wait(AWAY_SECONDS)
            continue
        away = ""
        if book is None:
            stop.wait(POLL_SECONDS)
            continue
        with tempfile.TemporaryDirectory(prefix=FOLDER) as folder, _in_use(Path(folder)):
            (Path(folder) / _WORKSPACE).touch(exist_ok=False)
            try:
                with step("book.turn", [book.book_id]):
                    line = turn(shelf, book, Path(folder), stop=stop, beat=pulse.beat)
                log(line)
            except ShelfError as error:
                log({"event": "gave_up", "book": book.book_id, "code": error.code})


def run() -> int:
    """Serve until the Pod ends."""
    tokens = read(os.environ)
    if not tokens:
        log({"event": "misconfigured", "code": "NO_TOKEN"})
        return 1
    _clear()
    stop, pulse = threading.Event(), Pulse()
    for name in (signal.SIGTERM, signal.SIGINT):
        signal.signal(name, lambda *_: stop.set())
    server = health_server(pulse, int(os.environ.get("PORT", "8080")))
    stop_traces = start("books-convert")
    with contextlib.closing(Shelf(os.environ["BOOKS_ORIGIN"], tokens, beat=pulse.beat)) as shelf:
        serve(shelf, stop, pulse)
    stop_traces()
    server.shutdown()
    return 0


def identity() -> int:
    """Name the commit the image was built from."""
    print(json.dumps({"source_sha": _source_sha()}))
    return 0


COMMANDS = {"serve": run, "identity": identity, "probe": probe}

if __name__ == "__main__":
    sys.exit(COMMANDS[sys.argv[1]]())
