"""The loop and its health answer."""

import contextlib
import io
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb

from books_convert import __main__ as subject
from books_convert.shelf import ShelfError


class ServiceTest(unittest.TestCase):
    def test_health_follows_the_loop(self) -> None:
        pulse = subject.Pulse()
        with mock.patch.dict(subject.os.environ, {"BOOKS_CONVERT_RELEASE_REQUEST_ID": "request-1"}):
            server = subject.health_server(pulse, 0)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        address = f"http://127.0.0.1:{server.server_address[1]}/healthz"
        with urllib.request.urlopen(address) as answer:
            said = json.load(answer)
        self.assertEqual((said["service"], said["status"]), ("books-convert", "ok"))
        self.assertEqual(said["release_request_id"], "request-1")
        with mock.patch.object(subject, "SILENT_SECONDS", -1), mock.patch.object(subject, "log") as log:
            for _ in range(2):
                with self.assertRaises(urllib.error.HTTPError) as caught:
                    urllib.request.urlopen(address)
                self.assertEqual(caught.exception.code, 503)
                caught.exception.close()
        # Said once, and with the place: this test waits for the answer, somewhere in the library it asked with.
        log.assert_called_once()
        said = log.call_args.args[0]
        self.assertEqual(said["event"], "hangs")
        self.assertIn("test_service.test_health_follows_the_loop", said["at"])

    def test_the_loop_outlives_a_shelf_that_is_away(self) -> None:
        stop = threading.Event()
        book = pb.ClaimBookResponse(book_id="b-0123456789", lease="lease-1", part_count=1, size_bytes=1)
        shelf = mock.Mock()
        shelf.claim.side_effect = [ShelfError("UNREACHABLE"), ShelfError("UNREACHABLE"), None, book, book]
        done: list[str] = []

        def turn(_shelf: object, taken: pb.ClaimBookResponse, _folder: object, **_: object) -> dict[str, object]:
            done.append(taken.book_id)
            if len(done) == 1:
                raise ShelfError("UNREACHABLE")
            stop.set()
            return {"event": "converted"}

        with (
            mock.patch.object(subject, "POLL_SECONDS", 0),
            mock.patch.object(subject, "AWAY_SECONDS", 0),
            mock.patch.object(subject, "turn", turn),
            mock.patch.object(subject, "log") as log,
        ):
            subject.serve(shelf, stop, subject.Pulse())
        self.assertEqual(len(done), 2)
        events = [call.args[0]["event"] for call in log.call_args_list]
        self.assertEqual(events, ["shelf_away", "gave_up", "converted"], "a shelf that stays away is named once")

    def test_a_restart_clears_only_abandoned_work(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            other = root / "book-personal"
            (other / "book").mkdir(parents=True)
            (other / "file.pdf").write_bytes(b"synthetic")
            token = root / "tokens"
            token.write_text("synthetic")
            for n in range(3):
                folder = root / f"book-aaaaaaa{n}"
                (folder / "book").mkdir(parents=True)
                (folder / "file.pdf").write_bytes(bytes(1_000_000))
                (folder / ".books-convert").touch()
            active = root / "book-aaaaaaaa"
            (active / "book").mkdir(parents=True)
            (active / "file.pdf").touch()
            (active / ".books-convert").touch()
            outside = root / "book-pointer1"
            outside.symlink_to(other, target_is_directory=True)
            with (
                subject._in_use(active),
                mock.patch("tempfile.gettempdir", return_value=tmp),
                mock.patch.dict(
                    subject.os.environ,
                    {"BOOKS_TOKENS_FILE": str(token), "BOOKS_ORIGIN": "http://127.0.0.1", "PORT": "0"},
                ),
                mock.patch.object(subject, "health_server"),
                mock.patch.object(subject, "serve"),
                mock.patch.object(subject, "start"),
                mock.patch.object(subject, "signal"),
            ):
                self.assertEqual(subject.run(), 0)
            self.assertEqual(list(root.glob("book-aaaaaaa*")), [active])
            self.assertTrue((active / "file.pdf").is_file())
            self.assertEqual((other / "file.pdf").read_bytes(), b"synthetic")
            self.assertTrue(outside.is_symlink())

    def test_it_does_not_start_without_a_token(self) -> None:
        # The key itself is of no use to it.
        for environment in ({}, {"BOOKS_TOKENS_FILE": "/nowhere"}, {"FLEET_REPORT_HMAC_KEY": "ab" * 32}):
            with mock.patch.dict(subject.os.environ, environment, clear=True), mock.patch.object(subject, "log"):
                self.assertEqual(subject.run(), 1)

    def test_a_book_goes_through_where_the_image_runs(self) -> None:
        with contextlib.redirect_stdout(io.StringIO()) as said:
            self.assertEqual(subject.probe(), 0)
        self.assertEqual(json.loads(said.getvalue())["pages"], 2)


if __name__ == "__main__":
    unittest.main()
