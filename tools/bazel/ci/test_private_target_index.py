"""The private test shards get positions in the private test list, never target names (synthetic labels throughout)."""

import contextlib
import hashlib
import hmac
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import private_target_index as index

CANONICAL = "@@+local_repository+private//"
SHORT = "@private//"
SYNTHETIC = [f"synthetic/{package}:{name}_test" for package in ("a", "b", "c") for name in ("one", "two", "three")]
# Synthetic private tree ids, a SHA-1 and a SHA-256 Git object id.
KEY = hashlib.sha1(b"synthetic private tree").hexdigest()
OTHER_KEY = hashlib.sha256(b"another synthetic private tree").hexdigest()


def keyed(key, purpose, text):
    """The index's HMAC-SHA256 under `key` (the tree id's text) of `purpose`, a NUL and `text`."""
    return hmac.new(key.encode(), purpose + b"\0" + text.encode(), hashlib.sha256).hexdigest()


def keyed_universe(labels, key):
    """The universe in the key's order: by each label's HMAC, then by the label."""
    return sorted(set(labels), key=lambda label: (keyed(key, b"position", label), label))


def awk_shard(lines, shard_index, shard_count):
    """`awk -v i=I -v n=N 'NF && (c++)%n == i'`, the rule the shards used on the planner's list."""
    awk = subprocess.run(
        ["awk", "-v", f"i={shard_index}", "-v", f"n={shard_count}", "NF && (c++)%n == i"],
        input="".join(line + "\n" for line in lines),
        capture_output=True,
        text=True,
        check=True,
    )
    return awk.stdout


class PrivateTargetIndexTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.universe = self.directory / "private-universe.txt"
        self.targets = self.directory / "private-targets.txt"
        self.index = self.directory / "private-target-index.json"
        self.shard = self.directory / "private-shard-targets.txt"
        environment = mock.patch.dict(os.environ, {index.KEY_VARIABLE: KEY})
        environment.start()
        self.addCleanup(environment.stop)

    def run_main(self, *arguments):
        """Status, stdout and stderr of the command line; a usage error's SystemExit status counts as its status."""
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            try:
                status = index.main([str(argument) for argument in arguments])
            except SystemExit as exit_:
                status = exit_.code
        return status, stdout.getvalue(), stderr.getvalue()

    def write_universe(self, labels):
        self.universe.write_text("".join(label + "\n" for label in labels))

    def encode(self, universe, targets):
        self.write_universe(universe)
        self.targets.write_text("".join(target + "\n" for target in targets))
        return self.run_main("encode", "--universe", self.universe, "--targets", self.targets, "--output", self.index)

    def decode(self, shard_index, shard_count):
        return self.run_main(
            "decode",
            "--universe",
            self.universe,
            "--index",
            self.index,
            "--shard-index",
            shard_index,
            "--shard-count",
            shard_count,
            "--output",
            self.shard,
        )

    def assert_quiet_failure(self, result, code, labels):
        status, stdout, stderr = result
        self.assertEqual(status, 1, "a failure exits with status 1")
        self.assertEqual(stdout, "", "a failure printed to stdout")
        self.assertEqual(stderr, code + "\n", "a failure printed more than its fixed code")
        for label in labels:
            self.assertNotIn(label.split("//", 1)[1], stdout + stderr, "a label reached the output")
        self.assertNotIn("synthetic", stdout + stderr, "a label reached the output")

    def test_normalizes_like_the_private_planner(self):
        cases = {
            "  @private//synthetic/a:b_test \n": "@private//synthetic/a:b_test",
            "@@+local_repository+private//synthetic/a:b_test": "@private//synthetic/a:b_test",
            "@@private+//synthetic/a:b_test": "@@private+//synthetic/a:b_test",
            "@@rules_x+private//synthetic/a:b_test": "@private//synthetic/a:b_test",
            "@@private//synthetic/a:b_test": "@@private//synthetic/a:b_test",
            "//synthetic/a:b_test": "//synthetic/a:b_test",
            "@other//synthetic/a:b_test": "@other//synthetic/a:b_test",
            "@private//synthetic/a//nested:b_test": "@private//synthetic/a//nested:b_test",
            "no-label": "no-label",
        }
        for raw, expected in cases.items():
            self.assertEqual(index.normalize(raw), expected, "normalization differs from the planner's")

    def test_round_trip_matches_the_awk_round_robin(self):
        """Encode then decode gives every shard exactly the bytes awk gave it from the planner's list, for more labels
        than shards, as many shards as labels and more shards than labels; the query's spelling and order and blank
        lines in either input do not matter."""
        selections = {
            "seven": [
                SHORT + label
                for label in (
                    SYNTHETIC[8],
                    SYNTHETIC[0],
                    SYNTHETIC[5],
                    SYNTHETIC[3],
                    SYNTHETIC[1],
                    SYNTHETIC[7],
                    SYNTHETIC[2],
                )
            ],
            "two": [SHORT + SYNTHETIC[4], SHORT + SYNTHETIC[6]],
        }
        query = [CANONICAL + label for label in reversed(SYNTHETIC)]
        query[2:2] = ["", "   ", CANONICAL + SYNTHETIC[0]]
        for name, selected in selections.items():
            for shard_count in (1, 2, 3, 7, 12):
                with self.subTest(selection=name, shards=shard_count):
                    targets = [*selected[:3], "", *selected[3:]]
                    self.assertEqual(self.encode(query, targets), (0, "", ""))
                    document = json.loads(self.index.read_text())
                    self.assertEqual(document["universe_count"], len(SYNTHETIC))
                    self.assertEqual(len(document["selected"]), len(selected))
                    for shard_index in range(shard_count):
                        self.assertEqual(self.decode(shard_index, shard_count), (0, "", ""))
                        self.assertEqual(
                            self.shard.read_text(),
                            awk_shard(targets, shard_index, shard_count),
                            "a shard's list differs from the awk round robin",
                        )

    def test_the_index_holds_keyed_positions_in_the_planners_order(self):
        """The document is the keyed digest of the distinct universe in the key's order, its size and each selected
        label's position in that order, in the planner's order; it holds no label and not the key."""
        query = [CANONICAL + label for label in reversed(SYNTHETIC)] + [SHORT + SYNTHETIC[0]]
        targets = [SHORT + SYNTHETIC[5], SHORT + SYNTHETIC[1], SHORT + SYNTHETIC[7]]
        self.assertEqual(self.encode(query, targets), (0, "", ""))
        ordered = keyed_universe([SHORT + label for label in SYNTHETIC], KEY)
        expected = {
            "version": 1,
            "universe_hmac": keyed(KEY, b"universe", "\n".join(ordered)),
            "universe_count": len(SYNTHETIC),
            "selected": [ordered.index(target) for target in targets],
        }
        text = self.index.read_text()
        self.assertEqual(json.loads(text), expected, "unexpected index document")
        self.assertNotIn("synthetic", text, "a label reached the index")
        self.assertNotIn("private", text, "a label reached the index")
        self.assertNotIn(KEY, text, "the key reached the index")
        self.assertEqual(self.decode(0, 1), (0, "", ""))
        self.assertEqual(self.shard.read_text(), "".join(target + "\n" for target in targets), "order was lost")

    def test_without_the_key_a_known_list_names_no_position(self):
        """The order and the digest depend on the key: for the whole list, selected in name order, the positions
        are not the names' sorted positions, another key gives other positions and another digest, and the plain
        SHA-256 of the list confirms nothing. Decoding with another key is a different universe."""
        labels = [SHORT + label for label in SYNTHETIC]
        everything = sorted(labels)
        documents = {}
        for key in (KEY, OTHER_KEY):
            with mock.patch.dict(os.environ, {index.KEY_VARIABLE: key}):
                self.assertEqual(self.encode([CANONICAL + label for label in SYNTHETIC], everything), (0, "", ""))
            documents[key] = json.loads(self.index.read_text())
        for key, document in documents.items():
            self.assertEqual(sorted(document["selected"]), list(range(len(labels))), "not every position")
            self.assertNotEqual(document["selected"], list(range(len(labels))), "positions follow the names")
            self.assertEqual(document["selected"], [keyed_universe(labels, key).index(label) for label in everything])
            for plain in ("\n".join(everything), "\n".join(everything) + "\n"):
                self.assertNotEqual(document["universe_hmac"], hashlib.sha256(plain.encode()).hexdigest())
        self.assertNotEqual(documents[KEY]["selected"], documents[OTHER_KEY]["selected"], "the key changes nothing")
        self.assertNotEqual(documents[KEY]["universe_hmac"], documents[OTHER_KEY]["universe_hmac"])
        # The index on disk is OTHER_KEY's; this test's environment decodes with KEY.
        self.assert_quiet_failure(self.decode(0, 1), index.UNIVERSE_MISMATCH, labels)
        self.assertFalse(self.shard.exists(), "a failed decode wrote a shard list")
        with mock.patch.dict(os.environ, {index.KEY_VARIABLE: OTHER_KEY}):
            self.assertEqual(self.decode(0, 1), (0, "", ""))
        self.assertEqual(self.shard.read_text(), "".join(label + "\n" for label in everything))

    def test_a_missing_or_malformed_key_fails_before_any_file_is_written(self):
        """The key is a Git object id in the environment; anything else fails with its fixed code, printing neither
        the key nor a label, and writes no index or shard list."""
        labels = [CANONICAL + label for label in SYNTHETIC]
        self.assertEqual(self.encode(labels, [SHORT + SYNTHETIC[0]]), (0, "", ""))
        document = self.index.read_bytes()
        keys = {
            "empty": "",
            "upper": KEY.upper(),
            "short": KEY[:39],
            "long": KEY + "0",
            "not hex": "g" * 40,
            "spaced": KEY + "\n",
            "between lengths": OTHER_KEY[:50],
        }
        for name, key in keys.items():
            with self.subTest(key=name), mock.patch.dict(os.environ, {index.KEY_VARIABLE: key}):
                self.index.write_bytes(document)
                self.shard.unlink(missing_ok=True)
                self.assert_quiet_failure(self.decode(0, 1), index.KEY_INVALID, labels)
                self.assertFalse(self.shard.exists(), "a failed decode wrote a shard list")
                self.index.unlink()
                self.assert_quiet_failure(self.encode(labels, [SHORT + SYNTHETIC[0]]), index.KEY_INVALID, labels)
                self.assertFalse(self.index.exists(), "a failed encode left an index")
        with mock.patch.dict(os.environ):
            del os.environ[index.KEY_VARIABLE]
            self.assert_quiet_failure(self.encode(labels, [SHORT + SYNTHETIC[0]]), index.KEY_INVALID, labels)
        self.assertEqual(list(self.directory.glob(".private-target-index-*")), [], "a temporary file was left")

    def test_an_empty_selection_and_an_empty_shard_write_empty_files(self):
        self.assertEqual(self.encode([CANONICAL + label for label in SYNTHETIC], []), (0, "", ""))
        self.assertEqual(json.loads(self.index.read_text())["selected"], [])
        for shard_index in range(3):
            self.shard.write_text("stale\n")
            self.assertEqual(self.decode(shard_index, 3), (0, "", ""))
            self.assertEqual(self.shard.read_bytes(), b"", "an empty shard is not an empty file")
        self.assertEqual(self.encode([CANONICAL + label for label in SYNTHETIC], [SHORT + SYNTHETIC[0]]), (0, "", ""))
        self.assertEqual(self.decode(1, 2), (0, "", ""))
        self.assertEqual(self.shard.read_bytes(), b"", "an empty shard is not an empty file")

    def test_unknown_and_duplicate_targets_fail_without_naming_them(self):
        universe = [CANONICAL + label for label in SYNTHETIC[:4]]
        cases = (
            ([SHORT + SYNTHETIC[0], SHORT + SYNTHETIC[5]], index.UNKNOWN_TARGET),
            ([SHORT + SYNTHETIC[1], SHORT + SYNTHETIC[2], SHORT + SYNTHETIC[1]], index.DUPLICATE),
            ([SHORT + SYNTHETIC[1], CANONICAL + SYNTHETIC[1]], index.DUPLICATE),
            (["//synthetic/public:a_test"], index.UNKNOWN_TARGET),
        )
        for targets, code in cases:
            with self.subTest(code=code), tempfile.TemporaryDirectory() as directory:
                self.index = Path(directory) / "private-target-index.json"
                self.assert_quiet_failure(self.encode(universe, targets), code, universe + targets)
                self.assertFalse(self.index.exists(), "a failed encode left an index")

    def test_a_different_universe_fails_with_a_mismatch(self):
        self.assertEqual(self.encode([CANONICAL + label for label in SYNTHETIC], [SHORT + SYNTHETIC[2]]), (0, "", ""))
        changed = (
            [CANONICAL + label for label in SYNTHETIC[1:]],
            [CANONICAL + label for label in SYNTHETIC] + [CANONICAL + "synthetic/d:new_test"],
            [CANONICAL + label.replace("_test", "_check") for label in SYNTHETIC],
        )
        for universe in changed:
            with self.subTest(size=len(universe)):
                self.write_universe(universe)
                self.shard.unlink(missing_ok=True)
                self.assert_quiet_failure(self.decode(0, 1), index.UNIVERSE_MISMATCH, universe)
                self.assertFalse(self.shard.exists(), "a failed decode wrote a shard list")
        # The same tests in another spelling, order or with repeats are the same universe.
        self.write_universe([SHORT + label for label in reversed(SYNTHETIC)] + [CANONICAL + SYNTHETIC[2]])
        self.assertEqual(self.decode(0, 1), (0, "", ""))
        self.assertEqual(self.shard.read_text(), SHORT + SYNTHETIC[2] + "\n")

    def test_malformed_documents_are_invalid(self):
        labels = [CANONICAL + label for label in SYNTHETIC]
        self.assertEqual(self.encode(labels, [SHORT + SYNTHETIC[0], SHORT + SYNTHETIC[4]]), (0, "", ""))
        valid = json.loads(self.index.read_text())
        count = valid["universe_count"]
        documents = {
            "not json": "{",
            "a list": [],
            "a string": "synthetic",
            "null": None,
            "version 2": {**valid, "version": 2},
            "version as text": {**valid, "version": "1"},
            "version true": {**valid, "version": True},
            "version float": {**valid, "version": 1.0},
            "no version": {key: value for key, value in valid.items() if key != "version"},
            "extra key": {**valid, "labels": []},
            "digest not hex": {**valid, "universe_hmac": "z" * 64},
            "digest short": {**valid, "universe_hmac": valid["universe_hmac"][:12]},
            "digest upper": {**valid, "universe_hmac": valid["universe_hmac"].upper()},
            "digest as a number": {**valid, "universe_hmac": 0},
            "former digest name": {
                **{key: value for key, value in valid.items() if key != "universe_hmac"},
                "universe_sha256": valid["universe_hmac"],
            },
            "count as text": {**valid, "universe_count": str(count)},
            "count true": {**valid, "universe_count": True},
            "count negative": {**valid, "universe_count": -1},
            "wrong count": {**valid, "universe_count": count + 1},
            "smaller count": {**valid, "universe_count": count - 1},
            "selected not a list": {**valid, "selected": 0},
            "selected as text": {**valid, "selected": "0,4"},
            "position as text": {**valid, "selected": ["0", 4]},
            "position float": {**valid, "selected": [0.0, 4]},
            "position bool": {**valid, "selected": [True, 4]},
            "position null": {**valid, "selected": [None]},
            "duplicate position": {**valid, "selected": [0, 4, 0]},
            "negative position": {**valid, "selected": [-1, 4]},
            "position at count": {**valid, "selected": [0, count]},
            "position beyond count": {**valid, "selected": [0, count + 5]},
        }
        for name, document in documents.items():
            with self.subTest(document=name):
                self.index.write_text(document if isinstance(document, str) else json.dumps(document))
                self.shard.unlink(missing_ok=True)
                self.assert_quiet_failure(self.decode(0, 2), index.INVALID, labels)
                self.assertFalse(self.shard.exists(), "a failed decode wrote a shard list")
        self.index.write_text(json.dumps(valid))
        self.assertEqual(self.decode(0, 2), (0, "", ""))

    def test_shard_numbers_must_name_one_of_the_shards(self):
        """0 <= index < count, checked before any file is read: a usage error, never a shard list."""
        status, _, stderr = self.decode(0, 0)
        self.assertEqual(status, 2, "a bad shard number is a usage error")
        self.assertIn(index.SHARD_INVALID, stderr, "the shard check has no fixed code")
        self.assertEqual(self.encode([CANONICAL + label for label in SYNTHETIC], [SHORT + SYNTHETIC[0]]), (0, "", ""))
        for shard_index, shard_count in ((0, 0), (1, 1), (3, 3), (-1, 3), (0, -2), ("x", 3), (0, "1.5")):
            with self.subTest(shard_index=shard_index, shard_count=shard_count):
                status, stdout, stderr = self.decode(shard_index, shard_count)
                self.assertEqual(status, 2, "a bad shard number is a usage error")
                self.assertEqual(stdout, "", "a usage error printed to stdout")
                self.assertNotIn("synthetic", stderr, "a label reached the output")
                self.assertFalse(self.shard.exists(), "a usage error wrote a shard list")
        status, _, stderr = self.decode(2, 2)
        self.assertEqual(status, 2, "a bad shard number is a usage error")
        self.assertIn(index.SHARD_INVALID, stderr, "the shard check has no fixed code")

    def test_unreadable_inputs_and_outputs_fail_with_fixed_codes(self):
        labels = [CANONICAL + label for label in SYNTHETIC]
        missing = self.directory / "missing.txt"
        self.write_universe(labels)
        self.targets.write_text(SHORT + SYNTHETIC[0] + "\n")
        result = self.run_main("encode", "--universe", missing, "--targets", self.targets, "--output", self.index)
        self.assert_quiet_failure(result, index.UNREADABLE, labels)
        result = self.run_main("encode", "--universe", self.universe, "--targets", missing, "--output", self.index)
        self.assert_quiet_failure(result, index.UNREADABLE, labels)
        result = self.run_main(
            "encode", "--universe", self.universe, "--targets", self.targets, "--output", self.directory / "no/index"
        )
        self.assert_quiet_failure(result, index.UNWRITABLE, labels)
        self.assertEqual(self.encode(labels, [SHORT + SYNTHETIC[0]]), (0, "", ""))
        result = self.run_main(
            "decode",
            "--universe",
            self.universe,
            "--index",
            missing,
            "--shard-index",
            0,
            "--shard-count",
            1,
            "--output",
            self.shard,
        )
        self.assert_quiet_failure(result, index.UNREADABLE, labels)
        self.universe.write_bytes(b"\xff\xfe" + labels[0].encode())
        self.assert_quiet_failure(self.decode(0, 1), index.UNREADABLE, labels)
        self.assertEqual(list(self.directory.glob(".private-target-index-*")), [], "a temporary file was left")

    def test_an_unexpected_error_prints_only_a_fixed_code(self):
        labels = [CANONICAL + label for label in SYNTHETIC]

        def broken(*_):
            raise RuntimeError(labels[0])

        original = index.encode
        index.encode = broken
        try:
            result = self.encode(labels, [SHORT + SYNTHETIC[0]])
        finally:
            index.encode = original
        self.assert_quiet_failure(result, index.FAILED, labels)

    def test_command_line_exit_statuses(self):
        """Run as a script: silent success, a fixed code with status 1, status 2 for usage."""
        script = str(Path(index.__file__))
        labels = [CANONICAL + label for label in SYNTHETIC]
        self.write_universe(labels)
        self.targets.write_text(SHORT + SYNTHETIC[3] + "\n" + SHORT + SYNTHETIC[3] + "\n")

        def run(*arguments):
            return subprocess.run(
                [sys.executable, script, *map(str, arguments)],
                capture_output=True,
                text=True,
                check=False,
                env={**os.environ, index.KEY_VARIABLE: KEY},
            )

        duplicate = run("encode", "--universe", self.universe, "--targets", self.targets, "--output", self.index)
        self.assertEqual(
            (duplicate.returncode, duplicate.stdout, duplicate.stderr),
            (1, "", index.DUPLICATE + "\n"),
            "a duplicate target did not fail with its fixed code alone",
        )
        self.targets.write_text(SHORT + SYNTHETIC[3] + "\n")
        encoded = run("encode", "--universe", self.universe, "--targets", self.targets, "--output", self.index)
        self.assertEqual((encoded.returncode, encoded.stdout, encoded.stderr), (0, "", ""), "encode was not silent")
        decoded = run(
            "decode",
            "--universe",
            self.universe,
            "--index",
            self.index,
            "--shard-index",
            0,
            "--shard-count",
            3,
            "--output",
            self.shard,
        )
        self.assertEqual((decoded.returncode, decoded.stdout, decoded.stderr), (0, "", ""), "decode was not silent")
        self.assertEqual(self.shard.read_text(), SHORT + SYNTHETIC[3] + "\n")
        usage = run("decode", "--universe", self.universe, "--index", self.index, "--output", self.shard)
        self.assertEqual(usage.returncode, 2, "a missing argument is not a usage error")
        self.assertEqual(run().returncode, 2, "a missing command is not a usage error")


if __name__ == "__main__":
    unittest.main()
