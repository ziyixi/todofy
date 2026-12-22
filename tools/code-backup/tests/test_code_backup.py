"""The code backup on synthetic repositories (tools/code-backup/README.md): bundles, the manifest, the drill, restore.

Every repository here is made in a temporary folder with synthetic commits; Storage is a folder (LocalStore) and
GitHub's API a fake transport. python3 -m unittest discover -s tools/code-backup/tests
"""

from __future__ import annotations

import contextlib
import datetime as dt
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
import urllib.parse
from collections.abc import Mapping
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE.parents[2] / "packages" / "py-jobkit" / "src"))

import backup  # noqa: E402
import github_export  # noqa: E402
import restore  # noqa: E402
from jobkit import JobError, Response, StorageObjects  # noqa: E402

NOW = dt.datetime(2026, 12, 11, 10, 47, tzinfo=dt.UTC)
GIT = {
    **os.environ,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_AUTHOR_NAME": "Synthetic",
    "GIT_AUTHOR_EMAIL": "synthetic@example.test",
    "GIT_COMMITTER_NAME": "Synthetic",
    "GIT_COMMITTER_EMAIL": "synthetic@example.test",
}


def git(*args: str, cwd: Path) -> str:
    return subprocess.run(["git", *args], cwd=cwd, env=GIT, check=True, capture_output=True, text=True).stdout.strip()


def commit(work: Path, name: str, text: str) -> str:
    (work / name).write_text(text)
    git("add", name, cwd=work)
    git("commit", "-q", "-m", "synthetic " + name, cwd=work)
    return git("rev-parse", "HEAD", cwd=work)


class Origin:
    """A bare 'GitHub' repository with branches, an annotated tag, an orphan branch and pull request refs."""

    def __init__(self, root: Path, name: str) -> None:
        self.bare = root / f"{name}-origin.git"
        self.work = root / f"{name}-work"

    def create(self) -> None:
        self.work.mkdir()
        git("init", "-q", "--bare", "-b", "main", str(self.bare), cwd=self.work)
        git("init", "-q", "-b", "main", str(self.work), cwd=self.work)
        git("remote", "add", "origin", f"../{self.bare.name}", cwd=self.work)
        commit(self.work, "a.txt", "one\n")
        feature = commit(self.work, "b.txt", "two\n")
        git("tag", "-a", "v1", "-m", "synthetic tag", cwd=self.work)
        git("checkout", "-q", "--orphan", "published", cwd=self.work)
        commit(self.work, "bundle.json", "{}\n")
        git("checkout", "-q", "main", cwd=self.work)
        git("push", "-q", "origin", "main", "published", "v1", cwd=self.work)
        git("update-ref", "refs/pull/1/head", feature, cwd=self.bare)
        git("update-ref", "refs/pull/1/merge", feature, cwd=self.bare)

    def push(self, *refspecs: str) -> None:
        git("push", "-q", "--force", "origin", *refspecs, cwd=self.work)

    def refs(self) -> dict[str, str]:
        lines = git("for-each-ref", "--format=%(objectname) %(refname)", cwd=self.bare).splitlines()
        return {ref: target for target, ref in (line.split(" ", 1) for line in lines) if not ref.endswith("/merge")}


class Batches:
    """Storage's machine routes over a folder: the `refused`th batch is answered 503 on every attempt."""

    def __init__(self, folder: backup.LocalStore, refused: int | None = None) -> None:
        self.folder = folder
        self.refused = refused
        self.sent: list[str] = []

    def store(self) -> StorageObjects:
        store = StorageObjects("https://storage.example.test", "sto_synthetic", sleep=lambda _: None, transport=self)
        store.BATCH_OBJECTS = 1  # Each object in its own batch, sent when the next one is queued.
        return store

    def __call__(self, request: Any, *, timeout: float, limit: int) -> Response:
        url = urllib.parse.urlsplit(request.full_url)
        if url.path.endswith("/list"):
            found = [{"key": key} for key in self.folder.keys(json.loads(request.data)["prefix"])]
            return Response(200, {}, json.dumps({"objects": found, "next_cursor": ""}).encode())
        if request.get_method() == "GET":
            return Response(200, {}, self.folder.read(urllib.parse.parse_qs(url.query)["key"][0], limit))
        (entry,) = json.loads(request.get_header("X-storage-batch"))["objects"]
        if entry["key"] not in self.sent:
            self.sent.append(entry["key"])
        if self.sent.index(entry["key"]) == self.refused:
            return Response(503)
        self.folder.put(entry["key"], request.data)
        return Response(200)


class BackupTest(unittest.TestCase):
    origins: Path

    @classmethod
    def setUpClass(cls) -> None:
        # Both origins are made once, each case works on its own copy of them.
        temporary = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        cls.origins = Path(temporary.name)
        for name in ("public", "private"):
            Origin(cls.origins, name).create()

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        shutil.copytree(self.origins, self.root, dirs_exist_ok=True)
        self.public = Origin(self.root, "public")
        self.private = Origin(self.root, "private")
        self.store = backup.LocalStore(self.root / "store")
        self.sources = [
            backup.Repository("todofy", str(self.public.bare)),
            backup.Repository("private", str(self.private.bare)),
        ]

    def run_backup(self, now: dt.datetime, environ: dict[str, str] | None = None) -> tuple[dict, str]:
        work = self.root / ("work-" + backup.stamp(now))
        work.mkdir()
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            counts = backup.back_up(environ or {}, self.store, work, now, sources=self.sources)
        return counts, output.getvalue()

    def manifest(self, now: dt.datetime) -> dict:
        key = f"backups/{now:%Y-%m}/{backup.stamp(now)}/manifest.json"
        return json.loads(self.store.read(key, restore.MAX_MANIFEST_BYTES))

    def modes(self, output: str) -> dict[str, str]:
        lines = [json.loads(line) for line in output.splitlines()]
        return {line["name"]: line["mode"] for line in lines if line["event"] == "repository"}

    def test_full_then_incremental_then_unchanged_each_restored_with_refs_exactly(self) -> None:
        counts, output = self.run_backup(NOW)
        self.assertEqual(self.modes(output), {"todofy": "full", "private": "full"})
        self.assertEqual(counts["repositories"], 2)
        first = self.manifest(NOW)
        self.assertEqual(first["format"], "code-backup-v1")
        public = first["repositories"][0]
        # GitHub's synthetic test merge is not backed up; the orphan branch, the tag and the pull request head are.
        self.assertEqual(public["refs"], self.public.refs())
        self.assertIn("refs/heads/published", public["refs"])
        self.assertIn("refs/pull/1/head", public["refs"])
        self.assertEqual(public["head"], "refs/heads/main")
        self.assertTrue(self.store.keys(f"drills/{NOW:%Y}/"))
        self.assertTrue(self.store.keys(f"backups/{NOW:%Y-%m}/{backup.stamp(NOW)}/restore.py"))

        # A day later: one new commit, a deleted branch, a new branch on an old commit.
        commit(self.private.work, "c.txt", "three\n")
        self.private.push("main")
        git("push", "-q", "origin", "--delete", "published", cwd=self.private.work)
        git(
            "update-ref",
            "refs/heads/old",
            git("rev-parse", "v1^{commit}", cwd=self.private.bare),
            cwd=self.private.bare,
        )
        later = NOW + dt.timedelta(days=1)
        _, output = self.run_backup(later)
        self.assertEqual(self.modes(output), {"todofy": "unchanged", "private": "incremental"})
        second = self.manifest(later)
        private = second["repositories"][1]
        self.assertEqual([bundle["kind"] for bundle in private["bundles"]], ["full", "incremental"])
        self.assertEqual(private["bundles"][0], first["repositories"][1]["bundles"][0])
        self.assertNotIn("refs/heads/published", private["refs"])
        self.assertEqual(second["repositories"][0]["bundles"], public["bundles"])

        # Restored from the folder alone, as a person without GitHub would: refs exactly as the manifest says.
        target = self.root / "restored"
        key = f"backups/{later:%Y-%m}/{backup.stamp(later)}/manifest.json"
        restored = restore.restore(restore.folder_reader(self.store.root), key, target)
        self.assertEqual(restored["repositories"], 2)
        self.assertEqual(restore.restored_refs(target / "private.git"), self.private.refs())
        self.assertEqual(git("show", "main:c.txt", cwd=target / "private.git"), "three")

        # Nothing moved: no new bundle at all.
        _, output = self.run_backup(later + dt.timedelta(days=1))
        self.assertEqual(self.modes(output), {"todofy": "unchanged", "private": "unchanged"})

    def test_a_new_full_bundle_weekly_and_when_asked(self) -> None:
        self.run_backup(NOW)
        commit(self.public.work, "c.txt", "three\n")
        self.public.push("main")
        week = NOW + dt.timedelta(days=7)
        _, output = self.run_backup(week)
        self.assertEqual(self.modes(output)["todofy"], "full")
        self.assertEqual(len(self.manifest(week)["repositories"][0]["bundles"]), 1)
        commit(self.public.work, "d.txt", "four\n")
        self.public.push("main")
        asked = week + dt.timedelta(days=1)
        _, output = self.run_backup(asked, {"CODE_BACKUP_FULL": "1"})
        self.assertEqual(self.modes(output), {"todofy": "full", "private": "full"})

    def test_a_force_push_drops_a_full_bundles_tip_and_the_increment_still_restores(self) -> None:
        self.run_backup(NOW)
        git("reset", "-q", "--hard", "HEAD~1", cwd=self.private.work)
        commit(self.private.work, "rewritten.txt", "rewritten\n")
        self.private.push("main")
        later = NOW + dt.timedelta(days=1)
        _, output = self.run_backup(later)
        self.assertEqual(self.modes(output)["private"], "incremental")
        target = self.root / "restored"
        key = f"backups/{later:%Y-%m}/{backup.stamp(later)}/manifest.json"
        restore.restore(restore.folder_reader(self.store.root), key, target)
        self.assertEqual(restore.restored_refs(target / "private.git"), self.private.refs())

    def test_logs_carry_counts_and_codes_never_ref_names(self) -> None:
        git(
            "update-ref", "refs/heads/secret-branch-name", self.private.refs()["refs/heads/main"], cwd=self.private.bare
        )
        _, output = self.run_backup(NOW)
        self.assertNotIn("secret-branch-name", output)
        self.assertNotIn("main", output)
        self.assertNotIn(str(self.root), output)

    def test_an_unreadable_repository_keeps_its_previous_entry_and_fails_after_the_manifest(self) -> None:
        self.run_backup(NOW)
        commit(self.public.work, "c.txt", "three\n")
        self.public.push("main")
        self.sources[1] = backup.Repository("private", str(self.root / "missing.git"))
        later = NOW + dt.timedelta(days=1)
        waits: list[float] = []
        with (
            self.assertRaises(JobError) as caught,
            contextlib.redirect_stdout(io.StringIO()),
            # mirror's sleep is a default bound when it was defined, so patching time.sleep would wait for real.
            unittest.mock.patch.dict(backup.mirror.__kwdefaults__, sleep=waits.append),
        ):
            backup.back_up({}, self.store, self.root / "work", later, sources=self.sources)
        self.assertEqual((caught.exception.code, waits), ("mirror_failed", [10, 20]))
        manifest = self.manifest(later)
        self.assertEqual(manifest["repositories"][1], self.manifest(NOW)["repositories"][1])
        self.assertNotEqual(manifest["repositories"][0]["refs"], self.manifest(NOW)["repositories"][0]["refs"])

    def test_a_refused_batch_never_leaves_a_manifest_that_names_a_missing_object(self) -> None:
        self.sources[0] = backup.Repository("todofy", str(self.public.bare), "synthetic/todofy")
        week = NOW + dt.timedelta(days=7)  # The weekly full run.

        def export(store: Any, repository: backup.Repository, _: object, *, now: dt.datetime, prefix: str) -> Any:
            records = backup.put_file(store, f"{prefix}{repository.name}/github.json.gz", b"records")
            return records, [{"tag_name": "v1", "assets": [{"name": f"{now:%d}.zip"}]}]

        def download(asset: Mapping[str, Any]) -> tuple[bytes, str]:
            data = asset["name"].encode()
            return data, hashlib.sha256(data).hexdigest()

        def named(manifest: dict) -> set[str]:
            parts = {
                part["key"] for entry in manifest["repositories"] for made in entry["bundles"] for part in made["parts"]
            }
            records = {entry["metadata"]["key"] for entry in manifest["repositories"] if entry.get("metadata")}
            return parts | records | {asset["key"] for asset in manifest["assets"]}

        def attempt(folder: backup.LocalStore, now: dt.datetime, refused: int | None = None) -> tuple[list[str], str]:
            batches, code = Batches(folder, refused), ""
            with contextlib.redirect_stdout(io.StringIO()):
                try:
                    backup.back_up({}, batches.store(), self.root / "work", now, sources=self.sources)
                except JobError as error:
                    code = error.code
            shutil.rmtree(self.root / "work")
            return batches.sent, code

        with (
            unittest.mock.patch.object(backup, "export_records", export),
            unittest.mock.patch.dict(backup.sync_assets.__kwdefaults__, download=download),
        ):
            self.assertEqual(attempt(self.store, NOW)[1], "")
            for origin in (self.public, self.private):
                commit(origin.work, "c.txt", "three\n")
                origin.push("main")
            sent, code = attempt(backup.LocalStore(shutil.copytree(self.store.root, self.root / "whole")), week)
            self.assertEqual(code, "")
            manifest_at = next(at for at, key in enumerate(sent) if key.endswith("/manifest.json"))
            self.assertEqual(manifest_at, 5)  # Two bundles, the records, an asset and restore.py before it.
            for refused, key in enumerate(sent[:manifest_at]):
                folder = backup.LocalStore(shutil.copytree(self.store.root, self.root / f"refused-{refused}"))
                with self.subTest(refused=key.rsplit("/", 1)[-1]):
                    self.assertEqual(attempt(folder, week, refused)[1], "upload_refused")
                    # The newest manifest, this run's or the earlier one, restores; so does the next day's run.
                    manifest = backup.latest_manifest(folder, week)
                    assert manifest is not None
                    self.assertEqual(named(manifest[1]) - set(folder.keys("")), set())
                    backup.drill(folder, manifest[0], self.root / "check")
                    self.assertEqual(attempt(folder, week + dt.timedelta(days=1))[1], "")

    def test_the_drill_refuses_a_changed_part(self) -> None:
        self.run_backup(NOW)
        part = next(key for key in self.store.keys("backups/") if key.endswith(".part"))
        path = self.store.root / part
        data = path.read_bytes()
        path.write_bytes(data[:-1] + bytes([data[-1] ^ 0xFF]))
        key = f"backups/{NOW:%Y-%m}/{backup.stamp(NOW)}/manifest.json"
        with self.assertRaises(JobError) as caught:
            backup.drill(self.store, key, self.root / "drill-work")
        self.assertEqual(caught.exception.code, "drill_part_mismatch")

    def test_restore_never_writes_into_an_existing_target(self) -> None:
        self.run_backup(NOW)
        target = self.root / "taken"
        target.mkdir()
        key = f"backups/{NOW:%Y-%m}/{backup.stamp(NOW)}/manifest.json"
        with self.assertRaises(restore.RestoreError) as caught:
            restore.restore(restore.folder_reader(self.store.root), key, target)
        self.assertEqual(caught.exception.code, "target_exists")


class AssetTest(unittest.TestCase):
    def test_assets_are_stored_by_digest_and_fetched_once(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            store = backup.LocalStore(Path(folder))
            data = b"synthetic asset"
            digest = hashlib.sha256(data).hexdigest()
            fetched: list[str] = []

            def download(asset: Mapping[str, Any]) -> tuple[bytes, str]:
                fetched.append(asset["name"])
                return data, digest

            releases: list[dict] = [
                {"tag_name": "v2", "assets": [{"name": "same.zip", "digest": "sha256:" + digest}]},
                {"tag_name": "v1", "assets": [{"name": "same.zip", "digest": "sha256:" + digest}]},
                {"tag_name": "draft", "draft": True, "assets": [{"name": "draft.zip"}]},
            ]
            found, uploaded = backup.sync_assets(store, "todofy", releases, [], download=download)
            self.assertEqual((uploaded, fetched), (1, ["same.zip"]))
            self.assertEqual(
                [(item["tag"], item["key"]) for item in found], [("v2", f"assets/{digest}"), ("v1", f"assets/{digest}")]
            )
            again, uploaded = backup.sync_assets(store, "todofy", releases, found, download=download)
            self.assertEqual((uploaded, len(fetched)), (0, 1))
            self.assertEqual(again, found)


class ExportTest(unittest.TestCase):
    def test_pages_are_followed_and_records_keep_no_urls(self) -> None:
        base = "https://api.example.test"
        pages = {
            "/repos/o/r?per_page=100": (200, {}, {"description": "d", "default_branch": "main", "url": base + "/x"}),
            "/repos/o/r/pulls?state=all&sort=created&direction=asc&per_page=100": (
                200,
                {"link": f'<{base}/repos/o/r/pulls?page=2>; rel="next"'},
                [{"number": 1, "title": "t", "body": "b", "html_url": "https://github.com/o/r/pull/1"}],
            ),
            "/repos/o/r/pulls?page=2": (200, {}, [{"number": 2, "title": "u", "head": {"ref": "x", "sha": "y"}}]),
            "/repos/o/r/environments?per_page=100": (403, {}, {"message": "no"}),
        }
        seen: list[str] = []

        def transport(request: object, *, timeout: float, limit: int) -> Response:
            url = request.full_url  # type: ignore[attr-defined]
            seen.append(url)
            status, headers, body = pages.get(url.removeprefix(base), (200, {}, []))
            return Response(status, headers, json.dumps(body).encode())

        api = github_export.Api(base, "o/r", "token", transport=transport)
        document, _ = github_export.export(api, exported="2026-12-11T10:47:00Z")
        self.assertEqual([pull["number"] for pull in document["pulls"]], [1, 2])
        self.assertIsNone(document["environments"])
        self.assertNotIn("https://github.com", json.dumps(document))
        self.assertNotIn(base, json.dumps(document))

    def test_a_link_to_another_host_is_refused(self) -> None:
        def transport(request: object, *, timeout: float, limit: int) -> Response:
            return Response(200, {"link": '<https://elsewhere.test/x>; rel="next"'}, b"[]")

        api = github_export.Api("https://api.example.test", "o/r", "token", transport=transport)
        with self.assertRaises(JobError) as caught:
            api.pages("/labels")
        self.assertEqual(caught.exception.code, "github_invalid")


class KeyTest(unittest.TestCase):
    def test_the_storage_key_is_storages_derivation(self) -> None:
        # The same synthetic input through storage/deploy/deploy-vars.mjs codeBackupKey.
        self.assertEqual(backup.storage_key("ab" * 32), EXPECTED_KEY)
        with self.assertRaises(JobError):
            backup.storage_key("not hex")

    def test_ref_names_git_refuses_are_refused(self) -> None:
        self.assertTrue(restore.valid_ref("refs/heads/claude/thread-1"))
        for bad in ("refs/heads/a..b", "refs/heads/a b", "refs/heads/x.lock", "heads/main", "refs/heads/.hidden"):
            self.assertFalse(restore.valid_ref(bad), bad)


EXPECTED_KEY = "sto_Z5izp0ThtYKz5rYL6UHe85LnArGmzFLf4wo6vmBHGFs"

if __name__ == "__main__":
    unittest.main()
