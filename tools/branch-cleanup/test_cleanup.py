"""Branch cleanup deletes only finished branches (synthetic repository answers throughout)."""

import io
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import UTC, datetime, timedelta
from pathlib import Path

import cleanup

REPO = "synthetic/repo"
NOW = datetime(2026, 12, 21, 23, 0, tzinfo=UTC)
MAIN_SHA = "0" * 40


def at(days):
    return (NOW - timedelta(days=days)).isoformat().replace("+00:00", "Z")


def branch(name, sha, protected=False):
    return {"name": name, "commit": {"sha": sha}, "protected": protected}


def pull(ref, sha, *, state="closed", merged=None, closed=None, repo=REPO, number=0):
    return {
        "number": number,
        "state": state,
        "merged_at": merged,
        "closed_at": closed,
        "head": {"ref": ref, "sha": sha, "repo": {"full_name": repo}},
    }


class Fake:
    """GitHub's REST API for one synthetic repository."""

    def __init__(
        self, branches, pulls, *, contained=(), commit_days=None, refuse=(), orphans=(), search=None, ancestors=()
    ):
        self.branches = branches
        self.search = search or {}
        self.ancestors = set(ancestors)
        self.pulls = pulls
        self.contained = set(contained)
        self.orphans = set(orphans)
        self.commit_days = commit_days or {}
        self.refuse = set(refuse)
        self.deleted = []
        self.calls = []

    def __call__(self, method, path):
        self.calls.append((method, path))
        if method == "DELETE":
            name = path.split("/git/refs/heads/", 1)[1]
            if name in self.refuse:
                raise cleanup.ApiError("github_status_422")
            self.deleted.append(name)
            return None
        if path == f"/repos/{REPO}":
            return {"default_branch": "main"}
        if path.startswith(f"/repos/{REPO}/branches?"):
            return self.branches if path.endswith("page=1") else []
        if path.startswith(f"/repos/{REPO}/pulls?"):
            return self.pulls if path.endswith("page=1") else []
        if path.startswith(f"/repos/{REPO}/compare/main..."):
            sha = path.rsplit("...", 1)[1]
            if sha in self.orphans:
                raise cleanup.ApiError("github_status_404")
            return {"ahead_by": 0 if sha in self.contained else 3}
        if path.startswith("/search/issues?q="):
            sha = path.split("q=", 1)[1].split("%20", 1)[0]
            return {"items": [{"number": number} for number in self.search.get(sha, ())]}
        if path.startswith(f"/repos/{REPO}/compare/"):
            ancestor, head = path.rsplit("/", 1)[1].split("...")
            return {"status": "ahead" if (ancestor, head) in self.ancestors else "diverged"}
        if path.startswith(f"/repos/{REPO}/commits/"):
            sha = path.rsplit("/", 1)[1]
            return {"commit": {"committer": {"date": at(self.commit_days.get(sha, 30))}}}
        raise AssertionError(path)


def run(fake, apply=True):
    environ = {"GITHUB_REPOSITORY": REPO, "BRANCH_CLEANUP_APPLY": "true" if apply else "false"}
    out = io.StringIO()
    with redirect_stdout(out):
        code = cleanup.main(environ, send=fake, now=NOW)
    return code, out.getvalue()


class Decide(unittest.TestCase):
    def test_deletes_only_finished_branches(self):
        fake = Fake(
            branches=[
                branch("main", MAIN_SHA),
                branch("published", "p" * 40),
                branch("deploy-state", "5" * 40),
                branch("claude/merged", "a" * 40),
                branch("claude/merged-then-pushed", "b" * 40),
                branch("claude/closed-long-ago", "c" * 40),
                branch("claude/closed-recently", "d" * 40),
                branch("other/closed-long-ago", "e" * 40),
                branch("claude/open", "f" * 40),
                branch("agent/contained-old", "1" * 40),
                branch("agent/contained-new", "2" * 40),
                branch("agent/own-work", "3" * 40),
                branch("release/locked", "4" * 40, protected=True),
            ],
            pulls=[
                pull("claude/merged", "a" * 40, merged=at(2), closed=at(2)),
                pull("claude/merged-then-pushed", "old" + "b" * 37, merged=at(9), closed=at(9)),
                pull("claude/closed-long-ago", "c" * 40, closed=at(8)),
                pull("claude/closed-recently", "d" * 40, closed=at(3)),
                pull("other/closed-long-ago", "e" * 40, closed=at(30)),
                pull("claude/open", "f" * 40, state="open"),
                pull("agent/own-work", "3" * 40, state="open", repo="someone/fork"),
            ],
            contained=["1" * 40, "2" * 40],
            commit_days={"2" * 40: 0.5},
        )
        code, out = run(fake)
        self.assertEqual(code, 0)
        self.assertEqual(sorted(fake.deleted), ["agent/contained-old", "claude/closed-long-ago", "claude/merged"])
        self.assertIn("| `claude/merged-then-pushed` | keep | unmerged_work |", out)
        self.assertIn("| `claude/closed-recently` | keep | recent_pull_request |", out)
        self.assertIn("| `other/closed-long-ago` | keep | unmerged_work |", out)
        self.assertIn("| `claude/open` | keep | open_pull_request |", out)
        self.assertIn("| `agent/contained-new` | keep | recent_branch |", out)
        self.assertIn("| `agent/own-work` | keep | unmerged_work |", out)
        self.assertIn("| `release/locked` | keep | protected |", out)
        self.assertIn("| `main` | keep | kept_name |", out)
        self.assertIn("| `published` | keep | kept_name |", out)
        self.assertIn("| `deploy-state` | keep | kept_name |", out)
        self.assertIn("BRANCH_CLEANUP deleted=3 to_delete=0 kept=10", out)
        self.assertFalse(any("5" * 40 in path for _, path in fake.calls))

    def test_deletes_automated_codex_prefixes_but_keeps_manual_codex_branches(self):
        fake = Fake(
            branches=[
                branch("main", MAIN_SHA),
                branch("codex/ops-fix-m17", "a" * 40),
                branch("codex/docs-2026-12-10", "b" * 40),
                branch("codex/deps-vitest", "c" * 40),
                branch("codex/rules-2026-12-10", "d" * 40),
                branch("codex/ci-health-2026-12-10", "e" * 40),
                branch("codex/review-2026-12-10", "f" * 40),
                branch("codex/security-2026-12-10", "1" * 40),
                branch("codex/manual-feature", "2" * 40),
            ],
            pulls=[
                pull("codex/ops-fix-m17", "a" * 40, closed=at(8)),
                pull("codex/docs-2026-12-10", "b" * 40, closed=at(8)),
                pull("codex/deps-vitest", "c" * 40, closed=at(8)),
                pull("codex/rules-2026-12-10", "d" * 40, closed=at(8)),
                pull("codex/ci-health-2026-12-10", "e" * 40, closed=at(8)),
                pull("codex/review-2026-12-10", "f" * 40, closed=at(8)),
                pull("codex/security-2026-12-10", "1" * 40, closed=at(8)),
                pull("codex/manual-feature", "2" * 40, closed=at(30)),
            ],
        )
        code, out = run(fake)
        self.assertEqual(code, 0)
        self.assertEqual(
            sorted(fake.deleted),
            [
                "codex/ci-health-2026-12-10",
                "codex/deps-vitest",
                "codex/docs-2026-12-10",
                "codex/ops-fix-m17",
                "codex/review-2026-12-10",
                "codex/rules-2026-12-10",
                "codex/security-2026-12-10",
            ],
        )
        self.assertIn("| `codex/manual-feature` | keep | unmerged_work |", out)

    def test_deletes_a_branch_a_merged_pull_request_took(self):
        fake = Fake(
            [
                branch("agent/continued", "7" * 40),
                branch("agent/mentioned", "9" * 40),
                branch("agent/just-taken", "8" * 40),
            ],
            [
                pull("claude/next", "a" * 40, merged=at(3), closed=at(3), number=5),
                pull("claude/other", "b" * 40, merged=at(4), closed=at(4), number=6),
                pull("claude/fresh", "c" * 40, merged=at(0.2), closed=at(0.2), number=7),
            ],
            search={"7" * 40: [6, 5], "9" * 40: [6, 99], "8" * 40: [7]},
            ancestors=[("7" * 40, "a" * 40), ("8" * 40, "c" * 40)],
        )
        code, out = run(fake)
        self.assertEqual(code, 0)
        self.assertEqual(fake.deleted, ["agent/continued"])
        self.assertIn("| `agent/continued` | deleted | in_merged_pull_request |", out)
        self.assertIn("| `agent/mentioned` | keep | unmerged_work |", out)
        self.assertIn("| `agent/just-taken` | keep | recent_pull_request |", out)

    def test_a_failed_search_keeps_the_branch(self):
        fake = Fake([branch("agent/continued", "7" * 40)], [pull("claude/next", "a" * 40, merged=at(3), number=5)])

        def no_search(method, path):
            if path.startswith("/search/"):
                raise cleanup.ApiError("github_status_403")
            return Fake.__call__(fake, method, path)

        code, out = run(no_search)
        self.assertEqual((code, fake.deleted), (0, []))
        self.assertIn("| `agent/continued` | keep | unmerged_work |", out)

    def test_keeps_a_branch_with_no_shared_history(self):
        fake = Fake(
            [branch("agent/orphan", "6" * 40), branch("agent/contained-old", "1" * 40)],
            [],
            contained=["1" * 40],
            orphans=["6" * 40],
        )
        code, out = run(fake)
        self.assertEqual(code, 0)
        self.assertEqual(fake.deleted, ["agent/contained-old"])
        self.assertIn("| `agent/orphan` | keep | unmerged_work |", out)

    def test_a_recent_merge_waits_a_day(self):
        fake = Fake([branch("claude/just-merged", "a" * 40)], [pull("claude/just-merged", "a" * 40, merged=at(0.2))])
        run(fake)
        self.assertEqual(fake.deleted, [])

    def test_lists_only_without_apply(self):
        fake = Fake([branch("claude/merged", "a" * 40)], [pull("claude/merged", "a" * 40, merged=at(5))])
        code, out = run(fake, apply=False)
        self.assertEqual((code, fake.deleted), (0, []))
        self.assertIn("(list only)", out)
        self.assertIn("| `claude/merged` | delete | merged_pull_request |", out)
        self.assertFalse(any(method == "DELETE" for method, _ in fake.calls))

    def test_a_refused_delete_is_kept_and_fails_the_run(self):
        fake = Fake(
            [branch("claude/one", "a" * 40), branch("claude/two", "b" * 40)],
            [pull("claude/one", "a" * 40, merged=at(5)), pull("claude/two", "b" * 40, merged=at(5))],
            refuse=["claude/one"],
        )
        code, out = run(fake)
        self.assertEqual(code, 1)
        self.assertEqual(fake.deleted, ["claude/two"])
        self.assertIn("| `claude/one` | keep | delete_refused |", out)

    def test_an_unreadable_answer_deletes_nothing(self):
        fake = Fake([branch("agent/x", "1" * 40)], [], contained=["1" * 40])

        def broken(method, path):
            if "/compare/" in path:
                return {"ahead_by": "zero"}
            return Fake.__call__(fake, method, path)

        code, out = run(broken)
        self.assertEqual(code, 1)
        self.assertIn("BRANCH_CLEANUP_FAILED code=github_invalid", out)
        self.assertEqual(fake.deleted, [])

    def test_needs_its_inputs(self):
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(cleanup.main({}, send=None, now=NOW), 2)
        self.assertIn("BRANCH_CLEANUP_INPUT_MISSING", out.getvalue())

    def test_writes_the_step_summary(self):
        with tempfile.TemporaryDirectory() as folder:
            summary = Path(folder) / "summary.md"
            fake = Fake([branch("claude/merged", "a" * 40)], [pull("claude/merged", "a" * 40, merged=at(5))])
            environ = {"GITHUB_REPOSITORY": REPO, "BRANCH_CLEANUP_APPLY": "true", "GITHUB_STEP_SUMMARY": str(summary)}
            with redirect_stdout(io.StringIO()):
                cleanup.main(environ, send=fake, now=NOW)
            self.assertIn("| `claude/merged` | deleted | merged_pull_request |", summary.read_text())

    def test_reads_every_page(self):
        many = [branch(f"agent/b{index:03d}", f"{index:040d}") for index in range(cleanup.PAGE + 5)]

        def send(method, path):
            if "/branches?" in path:
                return many[: cleanup.PAGE] if path.endswith("page=1") else many[cleanup.PAGE :]
            raise AssertionError(path)

        self.assertEqual(len(cleanup.read_branches(send, REPO)), cleanup.PAGE + 5)


if __name__ == "__main__":
    unittest.main()
