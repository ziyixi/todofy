"""The release history keeps each verified release once, under its commit, and forgets the old ones."""

import base64
import json
import unittest
from datetime import UTC, datetime

import history
from api import ReleaseError
from test_state import BASE, REPO, FakeApi

NOW = datetime(2026, 12, 14, 12, 0, tzinfo=UTC)
A, B = "a" * 40, "b" * 40
OPAQUE = "0123456789abcdef"


def times(source: str, merged: str, runs: list[dict]) -> dict[str, object]:
    query = f"branch=main&event=push&head_sha={source}&per_page=5"
    return {
        f"{BASE}/commits/{source}": {"commit": {"committer": {"date": merged}}},
        f"{BASE}/actions/workflows/ci.yml/runs?{query}": {"workflow_runs": runs},
    }


def at(day: int, hour: int = 10) -> str:
    return f"2026-12-{day:02d}T{hour:02d}:00:00Z"


class History(unittest.TestCase):
    def test_a_new_release_joins_its_commit_with_the_times_read_once(self):
        api = FakeApi(
            times(A, at(14, 8), [{"conclusion": "failure"}, {"conclusion": "success", "updated_at": at(14, 9)}])
        )
        units = {"tasks": {"source": A, "verified_at": at(14)}, "watch": {"source": A, "verified_at": at(14, 11)}}
        first = history.extend(api, REPO, {}, units, NOW)
        self.assertEqual(
            first,
            {
                A: {
                    "merged_at": at(14, 8),
                    "checked_at": at(14, 9),
                    "units": {"tasks": at(14), "watch": at(14, 11)},
                }
            },
        )
        self.assertEqual(len(api.reads), 2)
        again = {"tasks": {"source": A, "verified_at": at(14, 12)}}
        self.assertEqual(history.extend(api, REPO, first, again, NOW), first)
        self.assertEqual(len(api.reads), 2)

    def test_a_release_after_a_failed_one_says_which_attempt_it_was(self):
        units = {"tasks": {"source": A, "verified_at": at(14), "attempt": 2}}
        found = history.extend(FakeApi(times(A, at(14, 8), [])), REPO, {}, units, NOW)
        self.assertEqual(
            found[A], {"merged_at": at(14, 8), "checked_at": None, "units": {"tasks": at(14)}, "attempts": {"tasks": 2}}
        )

    def test_private_sub_units_go_by_their_opaque_id_under_the_parent_commit(self):
        private = {
            "source": B,
            "verified_at": at(14, 11),
            "released_source": A,
            "private_units": {
                OPAQUE: {"action": "released", "verified_at": at(14)},
                "f" * 16: {"action": "deferred", "verified_at": at(14)},
                "not-an-id!": {"action": "released", "verified_at": at(14)},
            },
        }
        found = history.extend(FakeApi(times(A, at(14, 8), [])), REPO, {}, {"private": private}, NOW)
        self.assertEqual({source: list(row["units"]) for source, row in found.items()}, {A: [OPAQUE]})

    def test_only_verified_releases_count_and_an_unanswered_commit_keeps_no_times(self):
        units = {
            "links": {"state": "none"},
            "tasks": {"source": "main", "verified_at": at(14)},
            "watch": {"source": A, "verified_at": None},
            "recall": {"source": B, "verified_at": at(14)},
        }
        found = history.extend(FakeApi({}), REPO, {}, units, NOW)
        self.assertEqual(found, {B: {"merged_at": None, "checked_at": None, "units": {"recall": at(14)}}})
        with self.assertRaisesRegex(ReleaseError, "PROVIDER_HTTP_500"):
            history.extend(FakeApi({f"{BASE}/commits/{B}": ReleaseError("PROVIDER_HTTP_500")}), REPO, {}, units, NOW)

    def test_old_commits_go_and_the_newest_come_first(self):
        def commit(day: int) -> dict:
            return {"merged_at": None, "checked_at": None, "units": {"tasks": at(day)}}

        shas = [f"{day:040x}" for day in range(1, 15)]
        commits = {sha: commit(day) for day, sha in enumerate(shas, start=1)}
        late = history.extend(FakeApi({}), REPO, commits, {}, datetime(2026, 12, 20, 10, 0, tzinfo=UTC))
        self.assertEqual(list(late), list(reversed(shas[4:])))
        many = {f"{n:040x}": commit(14) for n in range(history.COMMITS_MAX + 5)}
        self.assertEqual(len(history.prune(many, at(1))), history.COMMITS_MAX)

    def test_the_file_reads_back_as_it_was_written(self):
        commits = {
            A: {"merged_at": at(14, 8), "checked_at": None, "units": {"tasks": at(14)}},
            B: {"merged_at": None, "checked_at": None, "units": {OPAQUE: at(13)}, "attempts": {OPAQUE: 2}},
        }
        text = history.render(commits)
        self.assertEqual(len(text.splitlines()), 7)
        blob = f"{BASE}/git/blobs/{'3' * 40}"
        held = {history.FILE: "3" * 40}
        answer = {"content": base64.b64encode(text.encode()).decode()}
        self.assertEqual(history.read(FakeApi({blob: answer}), REPO, held), commits)
        self.assertEqual(json.loads(history.render({})), {"format": history.FORMAT, "commits": []})
        for content in ("{", json.dumps({"format": "other", "commits": []}), "[]"):
            broken = {"content": base64.b64encode(content.encode()).decode()}
            self.assertEqual(history.read(FakeApi({blob: broken}), REPO, held), {})

    def test_the_first_record_takes_over_the_seed(self):
        seed = history.read(FakeApi({}), REPO, {})
        self.assertGreater(len(seed), 100)
        for source, row in seed.items():
            self.assertRegex(source, history.SHA)
            self.assertLessEqual(set(row), {"merged_at", "checked_at", "units", "attempts"})
            for unit, released in row["units"].items():
                self.assertRegex(unit, history.UNIT)
                self.assertRegex(released, history.INSTANT)
                self.assertGreater(released, row["merged_at"])


if __name__ == "__main__":
    unittest.main()
