"""Only ciphertext of a failing private check's output leaves the runner (synthetic logs throughout)."""

import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import private_failure_logs as logs

KEY = hashlib.sha1(b"synthetic private tree").hexdigest()
OTHER_KEY = hashlib.sha256(b"another synthetic private tree").hexdigest()
REVISION = hashlib.sha1(b"synthetic private commit").hexdigest()
SECRET_LINE = "FAIL: @@+local_repository+private//synthetic/hidden:case_test"


def files_of(bundle: bytes) -> dict[str, bytes]:
    files = {}
    with tarfile.open(fileobj=io.BytesIO(bundle), mode="r:gz") as archive:
        for member in archive.getmembers():
            extracted = archive.extractfile(member)
            if extracted is None:
                raise AssertionError(f"{member.name} is not a regular file")
            files[member.name] = extracted.read()
    return files


class Seal(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.kept = self.root / "private-failure-logs"
        self.kept.mkdir()
        (self.kept / "bazel.log").write_text(SECRET_LINE + "\n")
        (self.kept / "attempts.log").write_text("synthetic attempt line\n")
        self.output = self.root / "sealed.bin"

    def run_main(self, environment):
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.dict(os.environ, environment, clear=True),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = logs.main(["seal", "--directory", str(self.kept), "--output", str(self.output)])
        return code, out.getvalue(), err.getvalue()

    def test_sealed_output_opens_only_with_the_tree_key_and_leaves_no_plaintext(self):
        code, out, err = self.run_main({logs.KEY_VARIABLE: KEY, logs.REVISION_VARIABLE: REVISION})
        self.assertEqual((code, out, err), (0, "PRIVATE_FAILURE_LOGS_SEALED files=2\n", ""))
        self.assertFalse(self.kept.exists())
        self.assertEqual(self.output.stat().st_mode & 0o777, 0o600)
        data = self.output.read_bytes()
        self.assertTrue(data.startswith(logs.MAGIC))
        self.assertNotIn(b"synthetic", data)
        self.assertNotIn(KEY.encode(), data)
        revision, bundle = logs.open_sealed(data, KEY.encode())
        self.assertEqual(revision, REVISION)
        self.assertEqual(
            files_of(bundle),
            {"attempts.log": b"synthetic attempt line\n", "bazel.log": (SECRET_LINE + "\n").encode()},
        )
        with self.assertRaises(logs.Failure) as caught:
            logs.open_sealed(data, OTHER_KEY.encode())
        self.assertEqual(caught.exception.code, logs.MAC_MISMATCH)
        tampered = bytearray(data)
        tampered[-1] ^= 1
        with self.assertRaises(logs.Failure) as caught:
            logs.open_sealed(bytes(tampered), KEY.encode())
        self.assertEqual(caught.exception.code, logs.MAC_MISMATCH)

    def test_each_file_keeps_only_its_tail_and_two_seals_differ(self):
        (self.kept / "bazel.log").write_bytes(b"x" * 16 + b"y" * logs.MAX_FILE_BYTES)
        logs.seal(self.kept, self.output, KEY.encode(), REVISION)
        _, bundle = logs.open_sealed(self.output.read_bytes(), KEY.encode())
        self.assertEqual(files_of(bundle)["bazel.log"], b"y" * logs.MAX_FILE_BYTES)
        self.kept.mkdir()
        (self.kept / "bazel.log").write_text(SECRET_LINE)
        other = self.root / "again.bin"
        logs.seal(self.kept, other, KEY.encode(), REVISION)
        self.kept.mkdir()
        (self.kept / "bazel.log").write_text(SECRET_LINE)
        third = self.root / "third.bin"
        logs.seal(self.kept, third, KEY.encode(), REVISION)
        self.assertNotEqual(other.read_bytes(), third.read_bytes(), "a fresh nonce for every seal")

    def test_nothing_kept_seals_nothing_and_a_bad_key_removes_the_output_unsealed(self):
        shutil.rmtree(self.kept)
        self.assertEqual(self.run_main({}), (0, "PRIVATE_FAILURE_LOGS_NONE\n", ""))
        self.assertFalse(self.output.exists())
        for environment in (
            {},
            {logs.KEY_VARIABLE: "not-a-tree", logs.REVISION_VARIABLE: REVISION},
            {logs.KEY_VARIABLE: KEY, logs.REVISION_VARIABLE: "main"},
        ):
            with self.subTest(environment=sorted(environment)):
                self.kept.mkdir(exist_ok=True)
                (self.kept / "bazel.log").write_text(SECRET_LINE)
                self.assertEqual(self.run_main(environment), (1, "", logs.KEY_INVALID + "\n"))
                self.assertFalse(self.kept.exists())
                self.assertFalse(self.output.exists())

    def test_an_existing_output_is_never_overwritten(self):
        self.output.write_text("earlier")
        code, out, err = self.run_main({logs.KEY_VARIABLE: KEY, logs.REVISION_VARIABLE: REVISION})
        self.assertEqual((code, out, err), (1, "", logs.UNWRITABLE + "\n"))
        self.assertEqual(self.output.read_text(), "earlier")

    def test_the_private_helper_opens_what_the_job_seals(self):
        """With a private checkout beside this tree, its helper opens a sealed file from the commit's tree id."""
        helper = Path(__file__).absolute().parents[3] / "private/ci/failure_logs.py"
        if not helper.is_file():
            self.skipTest("no private checkout")
        repository = self.root / "repository"
        subprocess.run(["git", "init", "-q", str(repository)], check=True)
        (repository / "file").write_text("synthetic")
        git = ["git", "-C", str(repository), "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        subprocess.run([*git, "add", "file"], check=True)
        subprocess.run([*git, "commit", "-q", "-m", "synthetic"], check=True)
        revision = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
        tree = subprocess.check_output([*git, "rev-parse", "HEAD^{tree}"], text=True).strip()
        logs.seal(self.kept, self.output, tree.encode(), revision)
        target = self.root / "opened"
        result = subprocess.run(
            [sys.executable, str(helper), str(self.output), str(target), "--repository", str(repository)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((target / "bazel.log").read_text(), SECRET_LINE + "\n")
        self.assertNotIn("synthetic", result.stdout + result.stderr)


class Format(unittest.TestCase):
    def test_the_header_names_only_the_revision_the_nonce_and_the_mac(self):
        with tempfile.TemporaryDirectory() as temporary:
            kept = Path(temporary) / "kept"
            kept.mkdir()
            (kept / "drill.log").write_text(SECRET_LINE)
            output = Path(temporary) / "sealed.bin"
            logs.seal(kept, output, KEY.encode(), REVISION)
            header = json.loads(output.read_bytes()[len(logs.MAGIC) :].split(b"\n", 1)[0])
        self.assertEqual(sorted(header), ["mac", "nonce", "revision"])
        self.assertEqual(header["revision"], REVISION)


if __name__ == "__main__":
    unittest.main()
