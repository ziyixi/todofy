"""The intent job's signer offline: a real git history with a bare origin, the contract's fixture bundle and policy,
and a stand-in curl on PATH that answers like GitHub's token service (no network)."""

import base64
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
sys.path.insert(0, str(Path(__file__).absolute().parent))

import bundle_tar
import host_intent
from bundle_fixture import FIXTURES, fixture_bundle, stand_in

POLICY = FIXTURES / "policy-production-test.json"
REPOSITORY, REPOSITORY_ID = "example-owner/example-repo", "123456789"
REQUEST_TOKEN = "synthetic-request-token"
REQUEST_URL = "https://token.example.invalid/request?api-version=2.0"

FAKE_CURL = """import base64, json, os, sys
argv, header = sys.argv[1:], sys.stdin.read()
with open(os.environ["FAKE_CURL_RECORD"], "w") as record:
    json.dump({{"argv": argv, "stdin": header}}, record)
mode = os.environ.get("FAKE_CURL_MODE", "ok")
if mode == "fail":
    sys.exit(22)
audience = next(value.split("=", 1)[1] for value in argv if value.startswith("audience="))
if mode == "other":
    audience = "host-converge-v1:" + "0" * 64
def part(value):
    return base64.urlsafe_b64encode(json.dumps(value).encode()).rstrip(b"=").decode()
token = part({{"alg": "RS256"}}) + "." + part({{"aud": audience, "sub": "synthetic"}}) + ".c2lnbmF0dXJl"
print(json.dumps({{"count": 1, "value": "not a token" if mode == "garbage" else token}}))
"""


def git(cwd: Path, *args: str) -> str:
    environment = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Example",
        "GIT_AUTHOR_EMAIL": "example@example.invalid",
        "GIT_COMMITTER_NAME": "Example",
        "GIT_COMMITTER_EMAIL": "example@example.invalid",
    }
    result = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True, env=environment)
    return result.stdout.strip()


class History:
    """main: c1, c2, a merge of a side branch (s1, only a second parent), c3; pushed to a bare origin."""

    def __init__(self, base: Path):
        self.origin, self.work = base / "origin.git", base / "work"
        git(base, "init", "--quiet", "--bare", "--initial-branch=main", str(self.origin))
        git(base, "init", "--quiet", "--initial-branch=main", str(self.work))
        self.commit("c1")
        self.commit("c2")
        git(self.work, "checkout", "--quiet", "-b", "side")
        self.side = self.commit("s1")
        git(self.work, "checkout", "--quiet", "main")
        git(self.work, "merge", "--quiet", "--no-ff", "-m", "merge", "side")
        self.head = self.commit("c3")
        git(self.work, "remote", "add", "origin", str(self.origin))
        git(self.work, "push", "--quiet", "origin", "main")

    def commit(self, name: str) -> str:
        (self.work / name).write_text(name)
        git(self.work, "add", name)
        git(self.work, "commit", "--quiet", "-m", name)
        return git(self.work, "rev-parse", "HEAD")

    def checkout(self, target: Path, sha: str, *options: str) -> Path:
        git(target.parent, "clone", "--quiet", *options, "file://" + str(self.origin), str(target))
        git(target, "checkout", "--quiet", "--detach", sha)
        return target


class SignTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.history = History(self.base)
        self.checkout = self.history.checkout(self.base / "checkout", self.history.head)
        self.policy = POLICY.read_bytes()
        bin_directory = self.base / "bin"
        bin_directory.mkdir()
        curl = bin_directory / "curl"
        program = self.base / "fake_curl.py"
        program.write_text(FAKE_CURL.format())
        curl.write_text(stand_in(program))
        curl.chmod(0o755)
        self.record = self.base / "curl.json"
        self.outputs = self.base / "github_output"
        self.outputs.touch()
        self.artifact = self.base / "vps-host-intent"
        self.environment = {
            "PATH": f"{bin_directory}{os.pathsep}{os.environ['PATH']}",
            "GITHUB_SHA": self.history.head,
            "GITHUB_REPOSITORY": REPOSITORY,
            "GITHUB_REPOSITORY_ID": REPOSITORY_ID,
            "GITHUB_REF": "refs/heads/main",
            "ACTIONS_ID_TOKEN_REQUEST_URL": REQUEST_URL,
            "ACTIONS_ID_TOKEN_REQUEST_TOKEN": REQUEST_TOKEN,
            "FAKE_CURL_RECORD": str(self.record),
        }
        self.tar = self.bundle(self.history.head, 4)
        self.pauses: list[float] = []
        pause = patch.object(host_intent, "wait", self.pauses.append)
        pause.start()
        self.addCleanup(pause.stop)
        here = Path.cwd()
        self.addCleanup(os.chdir, here)
        os.chdir(self.checkout)

    def bundle(
        self,
        sha: str,
        place: int,
        manifest_source: str = "",
        change: Callable[[Path], None] | None = None,
        **bodies: bytes,
    ) -> Path:
        """The fixture bundle of `sha` at `place`; `change` edits its tree after the manifest is made."""
        sequence_file = {"epoch": 1, "protocol": "host-converge-v1", "sequence": place, "source_sha": sha}
        files = {
            "sequence.json": json.dumps(sequence_file, sort_keys=True, separators=(",", ":")).encode() + b"\n",
            "trust-policy.json": self.policy,
            **{name.replace("_", "-") + ".json": body for name, body in bodies.items()},
        }
        directory = Path(tempfile.mkdtemp(dir=self.base))
        tar = directory / "bundle.tar"
        tree = fixture_bundle(directory / "tree", manifest_source or sha, files)
        if change:
            change(tree)
        bundle_tar.write(tree, tar)
        return tar

    def sign(
        self, tar: Path | None = None, policy: Path = POLICY, packed: tuple[str, str] | None = None, **environment: str
    ) -> tuple[int, dict]:
        tar = tar or self.tar
        digest, size = bundle_tar.digest(tar)
        sha256, size_text = packed or (digest, str(size))
        printed = io.StringIO()
        argv = ["--bundle", str(tar), "--bundle-sha256", sha256, "--bundle-bytes", size_text]
        argv += ["--policy", str(policy), "--github-output", str(self.outputs), "--artifact-dir", str(self.artifact)]
        with patch.dict(os.environ, {**self.environment, **environment}), contextlib.redirect_stdout(printed):
            code = host_intent.main(argv)
        lines = printed.getvalue().splitlines()
        line = json.loads(lines[0])
        # A failure is also an error annotation with the same line.
        self.assertEqual(lines[1:], [] if code == 0 else [f"::error title=VPS host::{lines[0]}"])
        return code, line

    def test_main_s_commit_gets_the_canonical_intent_and_a_token_for_exactly_it(self):
        self.history.commit("c4")
        git(self.history.work, "push", "--quiet", "origin", "main")
        code, line = self.sign()
        self.assertEqual(code, 0, line)
        digest, size = bundle_tar.digest(self.tar)
        intent = bundle_tar.intent(
            epoch=1,
            repository_id=REPOSITORY_ID,
            source_sha=self.history.head,
            sequence=4,
            bundle_sha256=digest,
            bundle_bytes=size,
        )
        audience = bundle_tar.audience(intent)
        outputs = self.outputs.read_text().splitlines()
        self.assertEqual(outputs[0], "intent=" + intent.decode())
        self.assertEqual(len(outputs), 2)
        token = outputs[1].removeprefix("token=")
        payload = token.split(".")[1]
        self.assertEqual(json.loads(base64.urlsafe_b64decode(payload + "==="))["aud"], audience)
        # The artifact Deploy's host converge job reads: the canonical bytes, no newline, and the same token.
        self.assertEqual(sorted(path.name for path in self.artifact.iterdir()), ["intent.json", "token"])
        self.assertEqual((self.artifact / "intent.json").read_bytes(), intent)
        self.assertEqual((self.artifact / "token").read_bytes(), token.encode())
        self.assertEqual(line, {"event": "host_intent", "status": "signed", "audience": audience, **json.loads(intent)})
        self.assertNotIn(token, json.dumps(line))
        request = json.loads(self.record.read_text())
        self.assertEqual(request["stdin"], f"Authorization: bearer {REQUEST_TOKEN}\n")
        self.assertNotIn(REQUEST_TOKEN, " ".join(request["argv"]))
        self.assertEqual(request["argv"][-1], REQUEST_URL)
        self.assertIn("audience=" + audience, request["argv"])
        self.assertTrue({"--get", "-sSf", "-H", "@-"} <= set(request["argv"]))

    def assert_refused(self, code: str, **options) -> None:
        exit_code, line = self.sign(**options)
        self.assertEqual((exit_code, line), (1, {"event": "host_intent", "status": "failed", "code": code}))
        self.assertEqual(self.outputs.read_text(), "")
        self.assertFalse(self.artifact.exists())

    def test_only_main_s_checked_out_commit_with_its_full_history_on_main_s_first_parent_chain_is_signed(self):
        self.assert_refused("INTENT_REF_NOT_MAIN", GITHUB_REF="refs/heads/other")
        self.assert_refused("INTENT_INPUT_INVALID", GITHUB_REPOSITORY_ID="0123")
        self.assert_refused("INTENT_CHECKOUT_MISMATCH", GITHUB_SHA=git(self.checkout, "rev-parse", "HEAD~1"))
        git(self.checkout, "checkout", "--quiet", "--detach", self.history.side)
        side = self.bundle(self.history.side, 3)
        self.assert_refused("INTENT_NOT_ON_MAIN", tar=side, GITHUB_SHA=self.history.side)
        shallow = self.history.checkout(self.base / "shallow", self.history.head, "--depth", "1")
        os.chdir(shallow)
        self.assert_refused("INTENT_HISTORY_SHALLOW")
        os.chdir(self.checkout)
        git(self.checkout, "remote", "set-url", "origin", "file://" + str(self.base / "missing.git"))
        git(self.checkout, "checkout", "--quiet", "--detach", self.history.head)
        self.pauses.clear()
        self.assert_refused("INTENT_GIT_FAILED")
        # Three fetches, with a pause before the second and the third.
        self.assertEqual(self.pauses, [5, 15])

    def test_only_the_tar_the_bundle_job_packed_is_signed(self):
        digest, size = bundle_tar.digest(self.tar)
        # Another tar under the artifact's name (the right commit and place, so every other check would pass).
        other = self.bundle(self.history.head, 4, runtime=b'{"forged": true}')
        self.assert_refused("INTENT_BUNDLE_NOT_PACKED", tar=other, packed=(digest, str(size)))
        self.assert_refused("INTENT_BUNDLE_NOT_PACKED", packed=(digest, str(size + 1)))
        self.assert_refused("INTENT_BUNDLE_NOT_PACKED", packed=("0" * 64, str(size)))
        for packed in ((digest.upper(), str(size)), (digest, "0" + str(size)), ("", ""), (digest, "1e3")):
            with self.subTest(packed=packed):
                self.assert_refused("INTENT_INPUT_INVALID", packed=packed)

    def test_a_bundle_that_is_not_this_commit_s_at_its_place_with_the_committed_policy_is_refused(self):
        head = self.history.head
        self.assert_refused("INTENT_SEQUENCE_MISMATCH", tar=self.bundle(head, 5))
        self.assert_refused("INTENT_SEQUENCE_MISMATCH", tar=self.bundle(head, 0))
        drift = json.dumps({"epoch": 2, "protocol": "host-converge-v1", "sequence": 4, "source_sha": head}).encode()
        self.assert_refused("INTENT_SEQUENCE_MISMATCH", tar=self.bundle(head, 4, sequence=drift))
        drill = (FIXTURES / "policy-drill-test.json").read_bytes()
        self.assert_refused("INTENT_POLICY_MISMATCH", tar=self.bundle(head, 4, trust_policy=drill))
        self.assert_refused("INTENT_POLICY_MISMATCH", tar=self.bundle(head, 4, trust_policy=self.policy.rstrip()))
        self.assert_refused("INTENT_MANIFEST_SOURCE_MISMATCH", tar=self.bundle(head, 4, manifest_source="d" * 40))
        cut = self.base / "cut.tar"
        cut.write_bytes(self.tar.read_bytes()[:-512])
        self.assert_refused("INTENT_BUNDLE_INVALID", tar=cut)

    def test_a_manifest_the_agent_would_refuse_is_not_signed(self):
        head = self.history.head

        def manifest(edit: Callable[[dict], None]) -> Callable[[Path], None]:
            def change(tree: Path) -> None:
                value = json.loads((tree / "manifest.json").read_text())
                edit(value)
                (tree / "manifest.json").write_text(json.dumps(value, sort_keys=True))

            return change

        def drop_versions(tree: Path) -> None:
            (tree / "versions.json").unlink()
            manifest(lambda value: value["files"].pop("versions.json"))(tree)

        # Each mirrors one of the agent's bundle checks (tar rule 4 and T): the listing, then the target's components.
        cases: list[tuple[str, Callable[[Path], None]]] = [
            ("INTENT_ENTRY_UNLISTED", lambda tree: (tree / "units/extra.conf").write_bytes(b"extra")),
            ("INTENT_ENTRY_MISSING", manifest(lambda value: value["files"].update({"units/ghost": "0" * 64}))),
            ("INTENT_ENTRY_DIGEST", manifest(lambda value: value["files"].update({"runtime.json": "0" * 64}))),
            ("INTENT_TARGET_COMPONENT_MISSING", drop_versions),
            ("INTENT_MANIFEST_INVALID", manifest(lambda value: value.update({"schema_version": 2}))),
            ("INTENT_MANIFEST_INVALID", manifest(lambda value: value.update({"schema_version": True}))),
            ("INTENT_MANIFEST_INVALID", manifest(lambda value: value.update({"files": []}))),
            ("INTENT_MANIFEST_INVALID", manifest(lambda value: value["files"].update({"runtime.json": "A" * 64}))),
            ("INTENT_MANIFEST_INVALID", manifest(lambda value: value["files"].update({"manifest.json": "0" * 64}))),
        ]
        for code, change in cases:
            with self.subTest(code=code):
                self.assert_refused(code, tar=self.bundle(head, 4, change=change))

    def test_the_target_s_components_are_the_contract_s_list_the_agent_checks_its_own_against(self):
        fixture = json.loads((FIXTURES / "target-cases.json").read_text())["components"]
        self.assertEqual(host_intent.target_components(), fixture)
        self.assertIn("installer/host-agent", fixture)
        for text in ("", "{}", '{"components": []}', '{"components": [1]}'):
            unreadable = self.base / "components.json"
            unreadable.write_text(text)
            with (
                self.subTest(text=text),
                self.assertRaisesRegex(host_intent.IntentError, "^INTENT_COMPONENTS_UNREADABLE$"),
            ):
                host_intent.target_components(unreadable)

    def test_the_committed_policy_must_be_this_repository_s_production_policy(self):
        self.assert_refused("INTENT_POLICY_REPOSITORY_MISMATCH", GITHUB_REPOSITORY_ID="987654321")
        self.assert_refused("INTENT_POLICY_REPOSITORY_MISMATCH", GITHUB_REPOSITORY="example-owner/other-repo")
        self.assert_refused("INTENT_POLICY_INVALID", policy=FIXTURES / "policy-drill-test.json")
        duplicate = self.base / "duplicate.json"
        duplicate.write_bytes(self.policy.replace(b'{"environment"', b'{"kind":"production","environment"', 1))
        self.assert_refused("INTENT_POLICY_INVALID", policy=duplicate)

    def test_a_token_for_any_other_audience_or_none_at_all_signs_nothing(self):
        self.assert_refused("INTENT_TOKEN_AUDIENCE", FAKE_CURL_MODE="other")
        self.assert_refused("INTENT_TOKEN_INVALID", FAKE_CURL_MODE="garbage")
        self.assert_refused("INTENT_TOKEN_UNAVAILABLE", FAKE_CURL_MODE="fail")
        self.assert_refused("INTENT_TOKEN_UNAVAILABLE", ACTIONS_ID_TOKEN_REQUEST_TOKEN="")


if __name__ == "__main__":
    unittest.main()
