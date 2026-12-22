"""Private test results reach the public log as counts and label hashes only (synthetic labels throughout)."""

import contextlib
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import private_test_summary as summary

CANONICAL = "@@+local_repository+private//synthetic/alpha:"
SELECTED = "@private//synthetic/alpha:"


def expected_hash(name, package="synthetic/alpha"):
    return hashlib.sha256(f"private//{package}:{name}".encode()).hexdigest()[:10]


def summary_event(label, status=None, attempts=None):
    body = {"totalRunCount": attempts or 1, "runCount": 1}
    if status is not None:
        body["overallStatus"] = status
    if attempts is not None:
        body["attemptCount"] = attempts
    return {"id": {"testSummary": {"label": label, "configuration": {"id": "synthetic"}}}, "testSummary": body}


def result_event(label, attempt, status):
    identity = {"label": label, "run": 1, "shard": 1, "attempt": attempt, "configuration": {"id": "synthetic"}}
    return {
        "id": {"testResult": identity},
        "testResult": {
            "status": status,
            "testActionOutput": [{"name": "test.log", "uri": "file:///synthetic/test.log"}],
        },
    }


def lines(*events):
    return "".join(json.dumps(event) + "\n" for event in events).encode()


class PrivateTestSummaryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.bep = self.directory / "private-bep.json"
        self.targets = self.directory / "private-targets.txt"
        self.step_summary = self.directory / "step-summary.md"

    def run_summary(self, bep_content, targets, *, step_summary=True):
        if bep_content is not None:
            self.bep.write_bytes(bep_content)
        self.targets.write_text("".join(target + "\n" for target in targets))
        environment = {"GITHUB_STEP_SUMMARY": str(self.step_summary)} if step_summary else {}
        with mock.patch.dict(os.environ, environment), contextlib.redirect_stdout(io.StringIO()) as output:
            if not step_summary:
                os.environ.pop("GITHUB_STEP_SUMMARY", None)
            status = summary.main(["--bep", str(self.bep), "--targets", str(self.targets)])
        return status, output.getvalue()

    def test_counts_and_hashes_never_print_labels(self):
        names = ("one_test", "two_test", "three_test", "four_test", "five_test")
        bep = lines(
            {"id": {"started": {}}, "started": {"command": "test"}},
            {
                "id": {"progress": {"opaqueCount": 1}},
                "progress": {"stderr": f"INFO: From Testing {CANONICAL}one_test:\n"},
            },
            result_event(CANONICAL + "one_test", 1, "PASSED"),
            summary_event(CANONICAL + "one_test", "PASSED", 1),
            result_event(CANONICAL + "two_test", 1, "FAILED"),
            result_event(CANONICAL + "two_test", 2, "PASSED"),
            summary_event(CANONICAL + "two_test", "FLAKY", 2),
            *(result_event(CANONICAL + "three_test", attempt, "FAILED") for attempt in (1, 2, 3)),
            summary_event(CANONICAL + "three_test", "FAILED", 3),
            *(result_event(CANONICAL + "four_test", attempt, "TIMEOUT") for attempt in (1, 2, 3)),
            summary_event(CANONICAL + "four_test", "TIMEOUT", 3),
        )
        status, output = self.run_summary(bep, [SELECTED + name for name in names] + ["//public:other_test"])
        self.assertEqual(status, 0)
        listed = sorted(
            [
                ("FLAKY", expected_hash("two_test"), 2),
                ("FAILED", expected_hash("three_test"), 3),
                ("TIMEOUT", expected_hash("four_test"), 3),
                ("NO_STATUS", expected_hash("five_test"), 1),
            ],
            key=lambda row: row[1],
        )
        self.assertEqual(
            output.splitlines(),
            ["PRIVATE_TEST_COUNTS targets=5 passed=1 flaky=1 failed=1 timeout=1 other=1 retried=3"]
            + [f"PRIVATE_TEST_{name} {digest} attempts={tries}" for name, digest, tries in listed],
        )
        written = self.step_summary.read_text()
        self.assertIn("### Private tests", written)
        self.assertIn("targets=5 passed=1 flaky=1 failed=1 timeout=1 other=1 retried=3", written)
        for name, digest, tries in listed:
            self.assertIn(f"| `{digest}` | {name} | {tries} |", written)
        for text in (output, written):
            self.assertNotIn("synthetic/alpha", text)
            self.assertNotIn("//", text)
            self.assertNotIn("one_test", text)

    def test_label_forms_share_one_hash(self):
        forms = (
            "@private//synthetic/beta:x_test",
            "@@private//synthetic/beta:x_test",
            "@@+local_repository+private//synthetic/beta:x_test",
            "@@+_repo_rules+private//synthetic/beta:x_test",
            " @private//synthetic/beta:x_test\n",
        )
        self.assertEqual({summary.normalize(form) for form in forms}, {"private//synthetic/beta:x_test"})
        self.assertEqual(summary.label_hash(summary.normalize(forms[0])), expected_hash("x_test", "synthetic/beta"))
        self.assertEqual(summary.normalize("@private//synthetic/beta"), "private//synthetic/beta:beta")
        for foreign in (
            "//public:x",
            "@other//synthetic/beta:x_test",
            "@@+local_repository+privateer//synthetic/beta:x_test",
            "@private//",
            "@private//synthetic beta:x_test",
            "private",
            None,
            7,
        ):
            with self.subTest(foreign=foreign):
                self.assertIsNone(summary.normalize(foreign))
        # A canonical BEP spelling matches the planner's apparent spelling.
        bep = lines(summary_event("@@+_repo_rules+private//synthetic/beta:x_test", "FAILED", 1))
        _, output = self.run_summary(bep, ["@private//synthetic/beta:x_test", "//public:x"], step_summary=False)
        self.assertEqual(
            output.splitlines(),
            [
                "PRIVATE_TEST_COUNTS targets=1 passed=0 flaky=0 failed=1 timeout=0 other=0 retried=0",
                f"PRIVATE_TEST_FAILED {expected_hash('x_test', 'synthetic/beta')} attempts=1",
            ],
        )

    def test_attempts_fall_back_to_test_results(self):
        bep = lines(
            *(result_event(CANONICAL + "six_test", attempt, "FAILED") for attempt in (2, 3, 1)),
            summary_event(CANONICAL + "six_test", "FAILED"),
        )
        _, output = self.run_summary(bep, [SELECTED + "six_test"], step_summary=False)
        self.assertEqual(
            output.splitlines(),
            [
                "PRIVATE_TEST_COUNTS targets=1 passed=0 flaky=0 failed=1 timeout=0 other=0 retried=1",
                f"PRIVATE_TEST_FAILED {expected_hash('six_test')} attempts=3",
            ],
        )

    def test_malformed_oversized_and_foreign_lines_are_skipped(self):
        oversized = summary_event(CANONICAL + "a_test", "FAILED", 3)
        oversized["testSummary"]["padding"] = "x" * 70000
        odd_status = summary_event(CANONICAL + "b_test", None, None)
        odd_status["testSummary"].update(overallStatus=5, attemptCount=True)
        content = (
            b'{"id":\n\xff\n[1, 2]\n"text"\n{"id": "synthetic"}\n{"id": {"testSummary": "synthetic"}}\n'
            + json.dumps(oversized).encode()
            + b"\n"
            + lines(
                summary_event(CANONICAL + "a_test", "PASSED", 1),
                odd_status,
                summary_event(["synthetic"], "FAILED", 2),
                summary_event("//public:x_test", "FAILED", 2),
                summary_event("@other//synthetic/alpha:c_test", "FAILED", 2),
                result_event(CANONICAL + "c_test", "2", "FAILED"),
                summary_event(CANONICAL + "d_test", "FAILED @private//synthetic/alpha:d_test", 1),
            )
            # A last line without its newline still counts.
            + json.dumps(summary_event(CANONICAL + "c_test", "FLAKY", 2)).encode()
        )
        _, output = self.run_summary(
            content, [SELECTED + name for name in ("a_test", "b_test", "c_test", "d_test")], step_summary=False
        )
        listed = sorted(
            [
                ("NO_STATUS", expected_hash("b_test"), 1),
                ("FLAKY", expected_hash("c_test"), 2),
                ("OTHER", expected_hash("d_test"), 1),
            ],
            key=lambda row: row[1],
        )
        self.assertEqual(
            output.splitlines(),
            ["PRIVATE_TEST_COUNTS targets=4 passed=1 flaky=1 failed=0 timeout=0 other=2 retried=1"]
            + [f"PRIVATE_TEST_{name} {digest} attempts={tries}" for name, digest, tries in listed],
        )
        self.assertNotIn("synthetic", output)

    def test_missing_bep_prints_unavailable_and_exits_zero(self):
        for bep in (None, "directory"):
            with self.subTest(bep=bep):
                if bep == "directory":
                    self.bep.mkdir()
                status, output = self.run_summary(None, [SELECTED + "one_test"])
                self.assertEqual((status, output), (0, "PRIVATE_TEST_SUMMARY_UNAVAILABLE\n"))
        self.assertFalse(self.step_summary.exists())
        result = subprocess.run(
            [
                sys.executable,
                str(Path(summary.__file__)),
                "--bep",
                str(self.directory / "missing.json"),
                "--targets",
                str(self.directory / "missing.txt"),
            ],
            env={key: value for key, value in os.environ.items() if key != "GITHUB_STEP_SUMMARY"},
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            (result.returncode, result.stdout, result.stderr), (0, "PRIVATE_TEST_SUMMARY_UNAVAILABLE\n", "")
        )

    def test_listing_is_capped_at_fifty(self):
        names = [f"t{index:02d}_test" for index in range(60)]
        bep = lines(*(summary_event(CANONICAL + name, "FAILED", 3) for name in names))
        _, output = self.run_summary(bep, [SELECTED + name for name in names])
        hashes = sorted(expected_hash(name) for name in names)
        self.assertEqual(
            output.splitlines(),
            ["PRIVATE_TEST_COUNTS targets=60 passed=0 flaky=0 failed=60 timeout=0 other=0 retried=60"]
            + [f"PRIVATE_TEST_FAILED {digest} attempts=3" for digest in hashes[:50]]
            + ["PRIVATE_TEST_LISTING_TRUNCATED 10"],
        )
        written = self.step_summary.read_text()
        self.assertEqual(written.count("| FAILED | 3 |"), 50)
        self.assertIn("10 more not listed.", written)

    def test_map_refuses_inside_actions_and_maps_locally(self):
        labels = (
            "@private//synthetic/gamma:x_test\n//public:y_test\n@@+local_repository+private//synthetic/gamma:x_test\n"
        )
        script = str(Path(summary.__file__))
        refused = subprocess.run(
            [sys.executable, script, "--map"],
            input=labels,
            env={**os.environ, "GITHUB_ACTIONS": "true"},
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual((refused.returncode, refused.stdout, refused.stderr), (2, "", ""))
        local = subprocess.run(
            [sys.executable, script, "--map"],
            input=labels + "@private//synthetic/gamma:z_test\n",
            env={key: value for key, value in os.environ.items() if key != "GITHUB_ACTIONS"},
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            (local.returncode, local.stdout.splitlines(), local.stderr),
            (
                0,
                [
                    f"{expected_hash('x_test', 'synthetic/gamma')} private//synthetic/gamma:x_test",
                    f"{expected_hash('z_test', 'synthetic/gamma')} private//synthetic/gamma:z_test",
                ],
                "",
            ),
        )

    def test_attempts_near_their_timeout_are_listed_by_hash(self):
        def completed(name, timeout):
            identity = {"targetCompleted": {"label": CANONICAL + name, "configuration": {"id": "synthetic"}}}
            return {"id": identity, "completed": {"success": True, "testTimeout": timeout}}

        def attempt(name, duration, number=1, **body):
            event = result_event(CANONICAL + name, number, "PASSED")
            event["testResult"].update({"testAttemptDuration": duration, **body})
            return event

        bep = lines(
            completed("near_test", "300s"),
            attempt("near_test", "120s"),
            attempt("near_test", "284.4s", 2),
            completed("edge_test", "60s"),
            attempt("edge_test", "54s"),
            # Two shards of one test each have the whole timeout: their sum does not count.
            completed("shards_test", "60s"),
            attempt("shards_test", "50s"),
            attempt("shards_test", "51s"),
            completed("cached_test", "60s"),
            attempt("cached_test", "59s", cachedLocally=True),
            attempt("unknown_test", "59s"),
        )
        names = ("near_test", "edge_test", "shards_test", "cached_test", "unknown_test")
        status, output = self.run_summary(bep, [SELECTED + name for name in names])
        self.assertEqual(status, 0)
        self.assertEqual(
            [line for line in output.splitlines() if line.startswith("PRIVATE_TEST_NEAR_TIMEOUT")],
            [
                f"PRIVATE_TEST_NEAR_TIMEOUT {expected_hash('near_test')} 95% 284/300 s",
                f"PRIVATE_TEST_NEAR_TIMEOUT {expected_hash('edge_test')} 90% 54/60 s",
            ],
        )
        self.assertNotIn("synthetic/alpha", output)

    def test_salted_hashes_and_duration_attribution(self):
        salt_hex = "ab" * 32
        salt_bytes = bytes.fromhex(salt_hex)
        salt_file = self.directory / "salt.hex"
        salt_file.write_text(salt_hex + "\n", encoding="utf-8")
        ev_alpha = summary_event(CANONICAL + "slow_test", "PASSED", 1)
        ev_alpha["testSummary"]["totalRunDurationMillis"] = 4500
        ev_beta = summary_event("@@+local_repository+private//otherpkg:fast_test", "FAILED", 1)
        ev_beta["testSummary"]["totalRunDuration"] = "1.25s"
        self.bep.write_bytes(lines(ev_alpha, ev_beta))
        self.targets.write_text(
            "@private//synthetic/alpha:slow_test\n@private//otherpkg:fast_test\n",
            encoding="utf-8",
        )
        with (
            mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(self.step_summary)}),
            contextlib.redirect_stdout(io.StringIO()) as out,
        ):
            code = summary.main(["--bep", str(self.bep), "--targets", str(self.targets), "--salt-file", str(salt_file)])
        self.assertEqual(code, 0)
        text = out.getvalue()
        slow_h = summary.label_hash("private//synthetic/alpha:slow_test", salt_bytes)
        fast_h = summary.label_hash("private//otherpkg:fast_test", salt_bytes)
        grp_syn = summary.group_hash("synthetic", salt_bytes)
        grp_oth = summary.group_hash("otherpkg", salt_bytes)
        self.assertIn(f"PRIVATE_TEST_FAILED {fast_h} attempts=1", text)
        self.assertIn(
            f"PRIVATE_TEST_GROUPS {grp_syn}:targets=1:duration_ms=4500:failed=0 "
            f"{grp_oth}:targets=1:duration_ms=1250:failed=1",
            text,
        )
        self.assertIn(f"PRIVATE_TEST_SLOW {slow_h} duration_ms=4500 status=PASSED", text)
        self.assertIn(f"PRIVATE_TEST_SLOW {fast_h} duration_ms=1250 status=FAILED", text)
        self.assertNotIn("synthetic", text)
        self.assertNotIn("otherpkg", text)


if __name__ == "__main__":
    unittest.main()
