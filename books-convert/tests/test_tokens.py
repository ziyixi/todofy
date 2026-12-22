"""The tokens, and that the container which has the key leaves nothing else behind."""

import tempfile
import unittest
from pathlib import Path

from ziyixi_tracing.report_key import derive

from books_convert import tokens as subject

KEY, OLDER = "ab" * 32, "cd" * 32
# books/deploy/test/deploy-vars.test.mjs holds the same pair.
TOKEN = "bkc_jn6Vcbd6Xx25ymWTF5hcWqm9kgdiB31zRrrjEmaNkFs"


class TokensTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.files = {name: str(Path(folder.name) / name) for name in ("BOOKS_TOKENS_FILE", "TRACES_TOKEN_FILE")}

    def test_the_service_reads_what_was_written_for_it(self) -> None:
        keys = {"FLEET_REPORT_HMAC_KEY": KEY, "FLEET_REPORT_HMAC_KEY_PREVIOUS": OLDER}
        self.assertEqual(subject.write(self.files | keys), 2)
        self.assertEqual(subject.read(self.files), [TOKEN, subject.convert_token(OLDER)])
        self.assertEqual(Path(self.files["TRACES_TOKEN_FILE"]).read_text(), derive(KEY))
        for path in self.files.values():
            self.assertNotIn(KEY, Path(path).read_text())

    def test_no_key_makes_no_token(self) -> None:
        for keys in ({}, {"FLEET_REPORT_HMAC_KEY": "ab"}, {"FLEET_REPORT_HMAC_KEY": ""}):
            with self.subTest(keys=keys):
                self.assertEqual(subject.write(self.files | keys), 0)
                self.assertEqual(subject.read(self.files), [])
        self.assertEqual(subject.read({}), [])


if __name__ == "__main__":
    unittest.main()
