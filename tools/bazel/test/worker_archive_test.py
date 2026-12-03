"""A Worker release archive (tools/bazel/cloudflare.bzl) keeps Wrangler's bundle but not the README.md it dates."""

import os
import tarfile
import unittest
from pathlib import Path


class WorkerArchive(unittest.TestCase):
    def test_the_dated_wrangler_readme_is_left_out_of_the_archive(self):
        bundle = Path(os.environ["WORKER_BUNDLE"])
        # The bundle itself (which budget tests read) still has it, so this archive really left it out.
        self.assertIn("generated at", (bundle / "README.md").read_text())
        with tarfile.open(os.environ["WORKER_ARCHIVE"]) as archive:
            files = {
                member.name.removeprefix("./")
                for member in archive.getmembers()
                if member.isfile()
            }
        self.assertEqual(
            files,
            {"fixture.toml", "worker/index.js", "worker/notes/README.md"},
        )


if __name__ == "__main__":
    unittest.main()
