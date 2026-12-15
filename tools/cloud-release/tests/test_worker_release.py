"""A Worker release outside the shared workflow: the guard, the deploy arguments, and the read-back of what production
serves, with fixed codes for every refusal."""

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import worker_release
from api import ReleaseError

SHA = "a" * 40
OTHER = "b" * 40
WRANGLER = ["bazel", "run", "//demo:wrangler", "--"]


def status(*versions):
    return json.dumps({"versions": [{"version_id": version, "percentage": percent} for version, percent in versions]})


def view(build):
    bindings = [{"name": "OTHER", "type": "plain_text", "text": "x"}]
    if build is not None:
        bindings.append({"name": "BUILD_SHA", "type": "plain_text", "text": build})
    return json.dumps({"resources": {"bindings": bindings}})


class FakeRun:
    """Answers `deployments status` and `versions view` from queues (an exception in one is raised, as the caller's run
    raises on a failed command); records every command."""

    def __init__(self, builds, statuses=None):
        self.builds, self.statuses, self.calls = list(builds), list(statuses or []), []

    def __call__(self, arguments, capture=False):
        self.calls.append(list(arguments))
        if "status" in arguments:
            answer = self.statuses.pop(0) if self.statuses else status(("v-1", 100))
        elif "view" in arguments:
            answer = self.builds.pop(0)
            answer = answer if isinstance(answer, Exception) else view(answer)
        else:
            return None
        if isinstance(answer, Exception):
            raise answer
        return answer


class WorkerReleaseTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.secrets = self.root / "secrets.json"
        self.secrets.write_text("{}")
        os.chmod(self.secrets, 0o600)

    def release(self, run, variables=None, sleeps=None):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            worker_release.release(
                run,
                WRANGLER,
                bundle=self.root / "index.js",
                config=self.root / "wrangler.toml",
                secrets_file=self.secrets,
                variables={"BUILD_SHA": SHA} if variables is None else variables,
                sleep=(sleeps.append if sleeps is not None else lambda _: None),
            )
        return out.getvalue()

    def test_guards_deploys_and_reads_back(self):
        run = FakeRun([SHA])
        log = self.release(run, {"BUILD_SHA": SHA, "GATEWAY_AUDIENCE": "c" * 64})
        self.assertEqual(
            run.calls[0], ["node", "tools/cf-guard/cf-guard.mjs", "--config", str(self.root / "wrangler.toml")]
        )
        self.assertEqual(
            run.calls[1],
            [
                *WRANGLER,
                "deploy",
                str(self.root / "index.js"),
                "--no-bundle",
                "--config",
                str(self.root / "wrangler.toml"),
                "--secrets-file",
                str(self.secrets),
                "--var",
                "BUILD_SHA:" + SHA,
                "--var",
                "GATEWAY_AUDIENCE:" + "c" * 64,
            ],
        )
        self.assertEqual(
            run.calls[2][len(WRANGLER) :],
            ["deployments", "status", "--json", "--config", str(self.root / "wrangler.toml")],
        )
        self.assertEqual(
            run.calls[3][len(WRANGLER) :],
            ["versions", "view", "v-1", "--json", "--config", str(self.root / "wrangler.toml")],
        )
        self.assertEqual([json.loads(line)["step"] for line in log.splitlines()], ["guarded", "deployed", "verified"])
        # Codes only: no var value, path or Wrangler JSON in the log.
        self.assertNotIn(SHA, log)

    def test_reads_again_while_the_previous_version_answers(self):
        sleeps = []
        self.release(FakeRun([OTHER, None, SHA]), sleeps=sleeps)
        self.assertEqual(sleeps, [5, 10])
        sleeps = []
        with self.assertRaisesRegex(ReleaseError, "^WORKER_NOT_BUILT_FROM_SOURCE$"):
            self.release(FakeRun([OTHER] * 6), sleeps=sleeps)
        self.assertEqual(sleeps, [5, 10, 15, 30, 30])

    def test_refuses_a_split_deployment_at_once(self):
        for answer, code in [
            (status(("v-1", 50), ("v-2", 50)), "WORKER_VERSION_SPLIT"),
            (status(("v-1", 90)), "WORKER_VERSION_SPLIT"),
            (status(("v 1; rm", 100)), "WORKER_VERSION_INVALID"),
        ]:
            sleeps = []
            with self.subTest(code=code), self.assertRaisesRegex(ReleaseError, f"^{code}$"):
                self.release(FakeRun([SHA], statuses=[answer]), sleeps=sleeps)
            self.assertEqual(sleeps, [])

    def test_reads_again_after_a_failed_read(self):
        """Right after a deploy a read can fail outright (production.sh): it is read again like a mismatch, and only the
        last failure refuses, with its own code and nothing of the command's message."""
        failed = RuntimeError("Command failed: account 0123")
        sleeps = []
        self.release(FakeRun([failed, SHA], statuses=["not json"]), sleeps=sleeps)
        self.assertEqual(sleeps, [5, 10])
        for statuses, builds, code in [
            (["not json", "[]", failed, failed, "not json", failed], [], "WORKER_DEPLOYMENT_UNREADABLE"),
            ([], [failed] * 6, "WORKER_VERSION_UNREADABLE"),
            ([failed], [OTHER] * 5, "WORKER_NOT_BUILT_FROM_SOURCE"),
        ]:
            sleeps = []
            with self.subTest(code=code), self.assertRaisesRegex(ReleaseError, f"^{code}$"):
                self.release(FakeRun(builds, statuses=statuses), sleeps=sleeps)
            self.assertEqual(sleeps, [5, 10, 15, 30, 30])

    def test_a_refused_hostname_guard_or_a_failed_deploy_stops_the_release(self):
        """The guard runs first, and its refusal (the caller's run raises on a non-zero exit) leaves production alone:
        no deploy and no read-back. A failed deploy is never read back as if it served, nor logged as deployed."""

        class Failing(FakeRun):
            def __init__(self, fails):
                super().__init__([SHA])
                self.fails = fails

            def __call__(self, arguments, capture=False):
                if self.fails(arguments):
                    self.calls.append(list(arguments))
                    raise RuntimeError("Command failed with exit 1")
                return super().__call__(arguments, capture)

        def attempt(run):
            with self.assertRaisesRegex(RuntimeError, "exit 1"), contextlib.redirect_stdout(io.StringIO()) as out:
                worker_release.release(
                    run,
                    WRANGLER,
                    bundle=self.root / "index.js",
                    config=self.root / "wrangler.toml",
                    secrets_file=self.secrets,
                    variables={"BUILD_SHA": SHA},
                    sleep=lambda _: self.fail("no read-back wait"),
                )
            return [json.loads(line)["step"] for line in out.getvalue().splitlines()]

        guard = Failing(lambda arguments: tuple(arguments[:2]) == worker_release.GUARD)
        self.assertEqual(attempt(guard), [])
        self.assertEqual(
            guard.calls, [["node", "tools/cf-guard/cf-guard.mjs", "--config", str(self.root / "wrangler.toml")]]
        )

        deploy = Failing(lambda arguments: arguments[len(WRANGLER) : len(WRANGLER) + 1] == ["deploy"])
        self.assertEqual(attempt(deploy), ["guarded"])
        self.assertEqual([call[: len(WRANGLER) + 1] for call in deploy.calls[1:]], [[*WRANGLER, "deploy"]])
        self.assertEqual(len(deploy.calls), 2)

    def test_refuses_bad_inputs_before_any_command(self):
        for variables, code in [
            ({}, "WORKER_BUILD_SHA_INVALID"),
            ({"BUILD_SHA": "main"}, "WORKER_BUILD_SHA_INVALID"),
            ({"BUILD_SHA": SHA, "lower": "x"}, "WORKER_VAR_INVALID"),
            ({"BUILD_SHA": SHA, "EMPTY": ""}, "WORKER_VAR_INVALID"),
            ({"BUILD_SHA": SHA, "LINES": "a\nb"}, "WORKER_VAR_INVALID"),
        ]:
            run = FakeRun([SHA])
            with self.subTest(code=code), self.assertRaisesRegex(ReleaseError, f"^{code}$"):
                self.release(run, variables)
            self.assertEqual(run.calls, [])
        os.chmod(self.secrets, 0o644)
        run = FakeRun([SHA])
        with self.assertRaisesRegex(ReleaseError, "^WORKER_SECRETS_FILE_INVALID$"):
            self.release(run)
        self.assertEqual(run.calls, [])


if __name__ == "__main__":
    unittest.main()
