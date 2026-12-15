"""The converge job's read-back offline: the bundle image from an in-process registry, a stand-in host agent inside the
pulled tar, and the annotation it prints for each answer. It never fails the job."""

import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
sys.path.insert(0, str(Path(__file__).absolute().parent))

import bundle_image
import bundle_tar
import host_verify
from bundle_fixture import FIXTURES, SOURCE, fixture_bundle, stand_in
from fake_registry import NAME, PASSWORD, USER, FakeRegistry

POLICY = FIXTURES / "policy-production-test.json"
TOKEN = "synthetic-header.synthetic-payload.synthetic-signature"

# Answers as FAKE_AGENT_MODE says and records its arguments and the files it was given.
FAKE_AGENT = """import json, os, sys, time
argv = sys.argv[1:]
paths = dict(zip(argv[1::2], argv[2::2]))
record = {{"argv": argv, "intent": open(paths["--intent"], "rb").read().decode(),
           "token": open(paths["--token"], "rb").read().decode(), "policy": open(paths["--policy"]).read()}}
with open(os.environ["FAKE_AGENT_RECORD"], "w") as out:
    json.dump(record, out)
mode = os.environ.get("FAKE_AGENT_MODE", "verified")
if mode == "slow":
    time.sleep(5)
if mode == "silent":
    sys.exit(2)
code = {{"verified": "VERIFIED", "refused": "TOKEN_INVALID", "retry": "JWKS_UNAVAILABLE"}}.get(mode, "BUNDLE_INVALID")
detail = "100% odd\\nline" if mode == "odd" else ""
print(json.dumps({{"audience": "host-converge-v1:" + "a" * 64, "code": code, "detail": detail, "epoch": 1,
                  "sequence": 4242, "target": "b" * 64}}, sort_keys=True))
sys.exit({{"verified": 0, "retry": 3}}.get(mode, 1))
"""


class Clock:
    """A fake monotonic clock that only `sleep` (and the test) moves."""

    def __init__(self) -> None:
        self.now, self.slept = 1000.0, 0.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds
        self.slept += seconds


class VerifyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        program = self.base / "fake_agent.py"
        program.write_text(FAKE_AGENT.format())
        agent = stand_in(program).encode()
        self.tar = self.base / "bundle.tar"
        bundle_tar.write(fixture_bundle(self.base / "source", SOURCE, {"installer/host-agent": agent}), self.tar)
        self.fake = FakeRegistry()
        self.addCleanup(self.fake.close)
        self.registry = bundle_image.Registry(NAME, base=self.fake.registry.base, sleep=lambda seconds: None)
        bundle_image.push(self.registry, self.tar, SOURCE, USER, PASSWORD, expected=bundle_tar.digest(self.tar))
        digest, size = bundle_tar.digest(self.tar)
        self.intent = bundle_tar.intent(
            epoch=1,
            repository_id="123456789",
            source_sha=SOURCE,
            sequence=4242,
            bundle_sha256=digest,
            bundle_bytes=size,
        ).decode()
        self.record = self.base / "agent.json"
        self.environment = {
            "GITHUB_SHA": SOURCE,
            "HOST_INTENT": self.intent,
            "HOST_TOKEN": TOKEN,
            "FAKE_AGENT_RECORD": str(self.record),
            "RUNNER_TEMP": str(self.base),
        }

    def run_main(self, registry: bundle_image.Registry | None = None, **environment: str) -> tuple[int, str]:
        """main with the intent job's artifact downloaded: HOST_INTENT and HOST_TOKEN become its two files (an empty
        one is left out)."""
        printed = io.StringIO()
        registry = registry or bundle_image.Registry(NAME, base=self.fake.registry.base, sleep=lambda seconds: None)
        values = {**self.environment, **environment}
        artifact = self.base / "vps-host-intent"
        shutil.rmtree(artifact, ignore_errors=True)
        artifact.mkdir()
        for name, key in (("intent.json", "HOST_INTENT"), ("token", "HOST_TOKEN")):
            value = values.pop(key)
            if value:
                (artifact / name).write_text(value)
        with (
            patch.dict(os.environ, values),
            patch.object(bundle_image, "Registry", return_value=registry),
            contextlib.redirect_stdout(printed),
        ):
            code = host_verify.main(["--policy", str(POLICY), "--intent-dir", str(artifact)])
        return code, printed.getvalue()

    def test_a_verified_answer_is_a_notice_and_the_agent_got_the_intent_token_and_policy_byte_for_byte(self):
        code, printed = self.run_main()
        self.assertEqual(code, 0)
        self.assertTrue(printed.startswith("::notice title=VPS host::{"), printed)
        self.assertEqual(json.loads(printed.split("::", 2)[2])["code"], "VERIFIED")
        record = json.loads(self.record.read_text())
        self.assertEqual(record["argv"][0], "verify")
        self.assertEqual((record["intent"], record["token"]), (self.intent, TOKEN))
        self.assertEqual(record["policy"], POLICY.read_text())
        bundle = record["argv"][record["argv"].index("--bundle") + 1]
        self.assertFalse(Path(bundle).exists())
        self.assertFalse(list(self.base.glob("tmp*")))

    def test_any_other_answer_is_a_warning_and_never_fails_the_job(self):
        for mode, expected in (("refused", "TOKEN_INVALID"), ("retry", "JWKS_UNAVAILABLE")):
            with self.subTest(mode=mode):
                code, printed = self.run_main(FAKE_AGENT_MODE=mode)
                self.assertEqual(code, 0)
                self.assertTrue(printed.startswith("::warning title=VPS host::"), printed)
                self.assertEqual(json.loads(printed.split("::", 2)[2])["code"], expected)
        code, printed = self.run_main(FAKE_AGENT_MODE="silent")
        self.assertEqual((code, printed), (0, '::warning title=VPS host::{"code": "HOST_VERIFY_AGENT_SILENT"}\n'))
        with patch.object(host_verify, "AGENT_SECONDS", 0.5):
            code, printed = self.run_main(FAKE_AGENT_MODE="slow")
        self.assertEqual((code, printed), (0, '::warning title=VPS host::{"code": "HOST_VERIFY_AGENT_TIMEOUT"}\n'))

    def test_the_pull_and_the_agent_end_by_the_deadline_with_a_code(self):
        clock = Clock()
        registry = bundle_image.Registry(NAME, base=self.fake.registry.base, sleep=clock.sleep, clock=clock)
        # A registry that keeps failing: the pause that would end past the deadline is not taken.
        self.fake.fail("GET", f"/v2/{NAME}/manifests/", bundle_image.ATTEMPTS)
        with patch.object(bundle_image, "BACKOFF_SECONDS", 200.0):
            code, printed = self.run_main(registry)
        self.assertEqual((code, printed), (0, '::warning title=VPS host::{"code": "BUNDLE_IMAGE_DEADLINE"}\n'))
        self.assertLess(clock.slept, host_verify.VERIFY_DEADLINE_SECONDS)
        self.assertFalse(self.record.exists())
        self.fake.failures.clear()
        real_pull = bundle_image.pull

        def slow_pull(seconds: float) -> object:
            def pull(*args: object) -> str:
                digest = real_pull(*args)
                clock.now += seconds
                return digest

            return pull

        # A pull that used the whole budget: the agent does not start.
        clock = Clock()
        registry = bundle_image.Registry(NAME, base=self.fake.registry.base, sleep=clock.sleep, clock=clock)
        with patch.object(bundle_image, "pull", slow_pull(host_verify.VERIFY_DEADLINE_SECONDS)):
            code, printed = self.run_main(registry)
        self.assertEqual((code, printed), (0, '::warning title=VPS host::{"code": "HOST_VERIFY_DEADLINE"}\n'))
        self.assertFalse(self.record.exists())
        # Half a second left: the agent gets only that, not AGENT_SECONDS.
        clock = Clock()
        registry = bundle_image.Registry(NAME, base=self.fake.registry.base, sleep=clock.sleep, clock=clock)
        with patch.object(bundle_image, "pull", slow_pull(host_verify.VERIFY_DEADLINE_SECONDS - 0.5)):
            code, printed = self.run_main(registry, FAKE_AGENT_MODE="slow")
        self.assertEqual((code, printed), (0, '::warning title=VPS host::{"code": "HOST_VERIFY_AGENT_TIMEOUT"}\n'))

    def test_an_answer_stays_one_annotation(self):
        code, printed = self.run_main(FAKE_AGENT_MODE="odd")
        self.assertEqual(code, 0)
        self.assertEqual(printed.count("\n"), 1)
        self.assertIn('"detail":"100%25 odd\\nline"', printed)
        self.assertEqual(host_verify.escape("a%b\r\nc"), "a%25b%0D%0Ac")

    def test_no_intent_another_commit_or_an_image_that_does_not_pull_is_a_warning_and_runs_no_agent(self):
        cases = (
            ({"HOST_TOKEN": ""}, "HOST_VERIFY_INTENT_MISSING"),
            ({"HOST_INTENT": "not json"}, "HOST_VERIFY_INTENT_MISSING"),
            ({"HOST_TOKEN": "x" * (host_verify.MAX_INPUT_BYTES + 1)}, "HOST_VERIFY_INTENT_MISSING"),
            ({"HOST_TOKEN": "t\u00f6ken"}, "HOST_VERIFY_INTENT_MISSING"),
            ({"GITHUB_SHA": "c" * 40}, "HOST_VERIFY_OTHER_COMMIT"),
        )
        for environment, expected in cases:
            with self.subTest(code=expected):
                code, printed = self.run_main(**environment)
                self.assertEqual((code, printed), (0, f'::warning title=VPS host::{{"code": "{expected}"}}\n'))
        self.fake.manifests.clear()
        code, printed = self.run_main()
        self.assertEqual((code, printed), (0, '::warning title=VPS host::{"code": "BUNDLE_IMAGE_PULL_FAILED"}\n'))
        self.assertFalse(self.record.exists())


if __name__ == "__main__":
    unittest.main()
