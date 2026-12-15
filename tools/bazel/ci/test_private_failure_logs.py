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
SALT = hashlib.sha256(b"synthetic private failure logs salt").hexdigest()
OTHER_SALT = hashlib.sha256(b"another synthetic failure logs salt").hexdigest()
REVISION = hashlib.sha1(b"synthetic private commit").hexdigest()
SECRET_LINE = "FAIL: @@+local_repository+private//synthetic/hidden:case_test"
# A release step's secrets (and one variable that is not), for `keep`.
MASKED_TOKEN = "synthetic-derived-token%value"
ENVIRONMENT = {
    "CLOUDFLARE_API_TOKEN": "synthetic-cloudflare-token-value",
    "PRIVATE_DEPLOY_VARS": json.dumps({"SYNTHETIC_SETTING": "synthetic-deploy-setting", "LIMIT": 3}),
    "INFRA_TFVARS": 'account_id = "synthetic-account-identifier"\nzone = synthetic-zone-identifier\n',
    "K3S_CLUSTER_CA": "-----BEGIN SYNTHETIC-----\nc3ludGhldGljLWNsdXN0ZXItY2E=\n-----END SYNTHETIC-----\n",
    "PRIVATE_RELEASE_OPERATION": "synthetic-operation-name",
    "SHORT_SECRET": "short",
}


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

    def test_salted_seal_requires_both_tree_key_and_256bit_salt(self):
        code, out, err = self.run_main(
            {logs.KEY_VARIABLE: KEY, logs.SALT_VARIABLE: SALT, logs.REVISION_VARIABLE: REVISION}
        )
        self.assertEqual((code, out, err), (0, "PRIVATE_FAILURE_LOGS_SEALED files=2\n", ""))
        data = self.output.read_bytes()
        self.assertTrue(data.startswith(logs.MAGIC_V2))
        self.assertNotIn(SALT.encode(), data)
        self.assertNotIn(b"synthetic", data)
        revision, bundle = logs.open_sealed(data, KEY.encode(), salt=SALT)
        self.assertEqual(revision, REVISION)
        self.assertEqual(
            files_of(bundle),
            {"attempts.log": b"synthetic attempt line\n", "bazel.log": (SECRET_LINE + "\n").encode()},
        )
        for bad_key, bad_salt in ((KEY.encode(), None), (KEY.encode(), OTHER_SALT), (OTHER_KEY.encode(), SALT)):
            with self.assertRaises(logs.Failure) as caught:
                logs.open_sealed(data, bad_key, salt=bad_salt)
            self.assertEqual(caught.exception.code, logs.MAC_MISMATCH)

    def test_invalid_salt_refuses_and_removes_unsealed_output(self):
        self.assertEqual(
            self.run_main({logs.KEY_VARIABLE: KEY, logs.SALT_VARIABLE: "not-hex", logs.REVISION_VARIABLE: REVISION}),
            (1, "", logs.KEY_INVALID + "\n"),
        )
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

        # Also verify salted v2 round-trip when the private commit includes ci/failure_logs_salt.hex.
        (repository / "ci").mkdir()
        (repository / "ci/failure_logs_salt.hex").write_text(SALT + "\n")
        subprocess.run([*git, "add", "ci/failure_logs_salt.hex"], check=True)
        subprocess.run([*git, "commit", "-q", "-m", "synthetic salt"], check=True)
        v2_rev = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
        v2_tree = subprocess.check_output([*git, "rev-parse", "HEAD^{tree}"], text=True).strip()
        self.kept.mkdir()
        (self.kept / "bazel.log").write_text(SECRET_LINE + "\n")
        v2_out = self.root / "sealed-v2.bin"
        logs.seal(self.kept, v2_out, v2_tree.encode(), v2_rev, salt=SALT)
        v2_target = self.root / "opened-v2"
        v2_res = subprocess.run(
            [sys.executable, str(helper), str(v2_out), str(v2_target), "--repository", str(repository)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(v2_res.returncode, 0, v2_res.stderr)
        self.assertEqual((v2_target / "bazel.log").read_text(), SECRET_LINE + "\n")


class Keep(unittest.TestCase):
    """A failed release operation's log is kept for the seal without the secrets that reach it."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.log = self.root / "private-operation.log"
        self.kept = self.root / "private-failure-logs"

    def run_main(self, environment=None):
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.dict(os.environ, environment if environment is not None else ENVIRONMENT, clear=True),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = logs.main(["keep", "--log", str(self.log), "--directory", str(self.kept)])
        return code, out.getvalue(), err.getvalue()

    def test_the_kept_log_has_no_masked_value_and_no_secret_variable(self):
        self.log.write_text(
            "::add-mask::" + MASKED_TOKEN.replace("%", "%25") + "\n"
            "authorization synthetic-derived-token%value accepted\n"
            "token synthetic-cloudflare-token-value and synthetic-deploy-setting\n"
            "account synthetic-account-identifier zone synthetic-zone-identifier\n"
            "ca c3ludGhldGljLWNsdXN0ZXItY2E=\n"
            "kept synthetic-operation-name short\n" + SECRET_LINE + "\n"
        )
        self.assertEqual(self.run_main(), (0, "", ""))
        kept = self.kept / logs.KEPT_LOG
        self.assertEqual(
            kept.read_text(),
            "authorization *** accepted\n"
            "token *** and ***\n"
            "account *** zone ***\n"
            "ca ***\n"
            # A variable whose name names no secret, and a value too short to tell apart, stay.
            "kept synthetic-operation-name short\n" + SECRET_LINE + "\n",
        )
        self.assertEqual(kept.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.kept.stat().st_mode & 0o777, 0o700)

    def test_a_long_log_keeps_its_redacted_tail_and_what_it_keeps_seals(self):
        secret = ENVIRONMENT["CLOUDFLARE_API_TOKEN"]
        filler = b"x" * (logs.MAX_FILE_BYTES - 4)
        self.log.write_bytes(secret.encode() + b"\n" + filler + b"\n" + secret.encode() + b"\nend\n")
        self.assertEqual(self.run_main(), (0, "", ""))
        kept = (self.kept / logs.KEPT_LOG).read_bytes()
        self.assertEqual(len(kept), logs.MAX_FILE_BYTES)
        self.assertTrue(kept.endswith(b"x\n***\nend\n"))
        self.assertNotIn(secret.encode(), kept)
        output = self.root / "sealed.bin"
        logs.seal(self.kept, output, KEY.encode(), REVISION, salt=SALT)
        _, bundle = logs.open_sealed(output.read_bytes(), KEY.encode(), salt=SALT)
        self.assertEqual(files_of(bundle), {logs.KEPT_LOG: kept})

    def test_no_log_or_an_earlier_kept_log_keeps_nothing_new_and_prints_only_a_code(self):
        self.assertEqual(self.run_main(), (1, "", logs.UNREADABLE + "\n"))
        self.assertFalse(self.kept.exists())
        self.log.write_text("synthetic-cloudflare-token-value\n")
        self.kept.mkdir()
        (self.kept / logs.KEPT_LOG).write_text("earlier")
        self.assertEqual(self.run_main(), (1, "", logs.UNWRITABLE + "\n"))
        self.assertEqual((self.kept / logs.KEPT_LOG).read_text(), "earlier")

    def test_the_runner_escapes_of_a_mask_command_are_undone(self):
        self.assertEqual(logs.unescape(b"a%25b%0Dc%0Ad%250A"), b"a%b\rc\nd%0A")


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
