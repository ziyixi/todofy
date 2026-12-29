"""The code backup on synthetic repositories (tools/code-backup/README.md): bundles, the manifest, the drill, restore.

Every repository here is made in a temporary folder with synthetic commits; Storage is a folder (LocalStore) and
GitHub's API a fake transport. python3 -m unittest discover -s tools/code-backup/tests
"""

from __future__ import annotations

import contextlib
import datetime as dt
import hashlib
import http.client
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

import backup  # noqa: E402 - found through the paths above
import github_export  # noqa: E402 - as above
import restore  # noqa: E402 - as above
from jobkit import JobError, Response, StorageObjects  # noqa: E402 - as above

# Two days before a month and a year end: the runs of the next days look for the newest manifest across it.
NOW = dt.datetime(2026, 12, 30, 10, 47, tzinfo=dt.UTC)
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
        # A bundle of several parts each.
        self.enterContext(unittest.mock.patch.object(backup, "PART_BYTES", 300))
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
        self.assertGreater(len(public["bundles"][0]["parts"]), 1)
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
        self.assertEqual(git("symbolic-ref", "HEAD", cwd=target / "private.git"), "refs/heads/main")

        # Nothing moved: no new bundle at all.
        _, output = self.run_backup(later + dt.timedelta(days=1))
        self.assertEqual(self.modes(output), {"todofy": "unchanged", "private": "unchanged"})

        # Only a new tag, then a new commit: each day's increment lies over the week's full bundle alone.
        git("tag", "-a", "v2", "-m", "synthetic tag", cwd=self.private.work)
        self.private.push("v2")
        commit(self.public.work, "d.txt", "four\n")
        self.public.push("main")
        _, output = self.run_backup(later + dt.timedelta(days=2))
        self.assertEqual(self.modes(output), {"todofy": "incremental", "private": "incremental"})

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

    def test_a_damaged_earlier_manifest_is_answered_with_a_new_full_backup(self) -> None:
        self.run_backup(NOW)
        (self.store.root / f"backups/{NOW:%Y-%m}/{backup.stamp(NOW)}/manifest.json").write_bytes(b"{")
        _, output = self.run_backup(NOW + dt.timedelta(days=1))
        self.assertEqual(self.modes(output), {"todofy": "full", "private": "full"})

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
        # A clone GitHub answers with no ref at all is no more a backup than one it refuses.
        git("init", "-q", "--bare", str(self.root / "empty.git"), cwd=self.root)
        for days, name, expected in (
            (1, "missing.git", ("mirror_failed", [10, 20])),
            (2, "empty.git", ("refs_empty", [])),
        ):
            later = NOW + dt.timedelta(days=days)
            self.sources[1] = backup.Repository("private", str(self.root / name))
            waits: list[float] = []
            output = io.StringIO()
            with (
                self.subTest(name),
                self.assertRaises(JobError) as caught,
                contextlib.redirect_stdout(output),
                # mirror's sleep is a default bound when it was defined, so patching time.sleep would wait for real.
                unittest.mock.patch.dict(backup.mirror.__kwdefaults__, sleep=waits.append),
            ):
                backup.back_up({}, self.store, self.root / "work", later, sources=self.sources)
            self.assertEqual((caught.exception.code, waits), expected)
            self.assertNotIn(name, output.getvalue())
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

    def test_a_run_whose_parts_come_back_changed_fails_and_leaves_no_drill_marker(self) -> None:
        class Changed(backup.LocalStore):
            def read(self, key: str, limit: int) -> bytes:
                data = super().read(key, limit)
                return data[:-1] + bytes([data[-1] ^ 0xFF]) if key.endswith(".part") else data

        self.store = Changed(self.root / "store")
        with self.assertRaises(JobError) as caught:
            self.run_backup(NOW)
        self.assertEqual(caught.exception.code, "drill_part_mismatch")
        self.assertEqual(self.store.keys("drills/"), [])

    def test_a_manifest_that_lost_something_is_refused(self) -> None:
        with unittest.mock.patch.object(backup, "PART_BYTES", 300):
            self.run_backup(NOW)
        key = f"backups/{NOW:%Y-%m}/{backup.stamp(NOW)}/manifest.json"
        whole = self.store.read(key, restore.MAX_MANIFEST_BYTES)
        lost = "0" * 40

        def change(name: str, manifest: dict) -> None:
            entry = manifest["repositories"][0]
            (bundle,) = entry["bundles"]
            {
                "another format": lambda: manifest.update(format="code-backup-v2"),
                "no repository": lambda: manifest["repositories"].clear(),
                "one repository twice": lambda: manifest["repositories"].append(entry),
                "no ref": lambda: entry["refs"].clear(),
                "a part": lambda: bundle["parts"].pop(),
                "the full bundle": lambda: bundle.update(kind="incremental"),
                "a key outside the folder": lambda: bundle["parts"][0].update(key="backups/../../outside"),
                "the parts' order": lambda: bundle["parts"].reverse(),
                "a ref's object": lambda: entry["refs"].update({"refs/heads/main": lost}),
            }[name]()

        for name, code in (
            ("another format", "manifest_invalid"),
            ("no repository", "manifest_invalid"),
            ("one repository twice", "manifest_invalid"),
            ("no ref", "manifest_invalid"),
            ("a part", "manifest_invalid"),
            ("the full bundle", "manifest_invalid"),
            ("a key outside the folder", "manifest_invalid"),
            ("the parts' order", "bundle_mismatch"),
            ("a ref's object", "ref_object_missing"),
        ):
            manifest = json.loads(whole)
            change(name, manifest)
            (self.store.root / key).write_text(json.dumps(manifest))
            with self.subTest(name), self.assertRaises(restore.RestoreError) as caught:
                restore.restore(self.store.read, key, self.root / ("without " + name))
            self.assertEqual(caught.exception.code, code)

    def test_the_restore_in_a_backup_folder_needs_nothing_else_and_brings_records_and_assets_back(self) -> None:
        self.sources[0] = backup.Repository("todofy", str(self.public.bare), "synthetic/todofy")
        releases = [
            {"tag_name": tag, "assets": [{"name": "app.zip", "digest": "sha256:" + hashlib.sha256(data).hexdigest()}]}
            for tag, data in (("app/v1", b"first"), ("app/v2", b"second"))
        ]
        data = iter((b"first", b"second"))

        def export(store: Any, repository: backup.Repository, _: object, *, now: dt.datetime, prefix: str) -> Any:
            return backup.put_file(store, f"{prefix}{repository.name}/github.json.gz", b"records"), releases

        def download(asset: Mapping[str, Any]) -> tuple[bytes, str]:
            return next(data), str(github_export.asset_digest(asset))

        with (
            unittest.mock.patch.object(backup, "export_records", export),
            unittest.mock.patch.dict(backup.sync_assets.__kwdefaults__, download=download),
        ):
            self.run_backup(NOW)
        folder = f"backups/{NOW:%Y-%m}/{backup.stamp(NOW)}"

        def run_copy(target: str) -> subprocess.CompletedProcess:
            # -I: neither this repository's modules nor PYTHONPATH.
            command = [sys.executable, "-I", str(self.store.root / folder / "restore.py"), str(self.store.root)]
            return subprocess.run(
                [*command, folder + "/manifest.json", self.root / target], capture_output=True, text=True, check=False
            )

        done = run_copy("restored")
        self.assertEqual((done.returncode, json.loads(done.stdout)["event"]), (0, "restored"), done.stderr)
        self.assertEqual(restore.restored_refs(self.root / "restored/todofy.git"), self.public.refs())
        self.assertEqual((self.root / "restored/todofy.github.json.gz").read_bytes(), b"records")
        assets = self.root / "restored/releases/todofy"
        self.assertEqual(
            {path.relative_to(assets).as_posix(): path.read_bytes() for path in assets.rglob("*.zip")},
            {
                "app_v1/app.zip": b"first",
                "app_v2/app.zip": b"second",
            },
        )
        # Bytes that changed in Dropbox, of the same length, fail the restore with a code and no name.
        for key in (f"{folder}/todofy/github.json.gz", f"assets/{hashlib.sha256(b'first').hexdigest()}"):
            path = self.store.root / key
            kept = path.read_bytes()
            path.write_bytes(kept[::-1])
            with self.subTest(key.rsplit("/", 1)[-1][:12]):
                failed = run_copy("from-" + path.name)
                self.assertEqual((failed.returncode, failed.stdout), (1, ""))
                self.assertEqual(json.loads(failed.stderr), {"event": "failed", "code": "part_mismatch"})
            path.write_bytes(kept)

    def test_restore_never_writes_into_an_existing_target(self) -> None:
        self.run_backup(NOW)
        target = self.root / "taken"
        target.mkdir()
        key = f"backups/{NOW:%Y-%m}/{backup.stamp(NOW)}/manifest.json"
        with self.assertRaises(restore.RestoreError) as caught:
            restore.restore(restore.folder_reader(self.store.root), key, target)
        self.assertEqual(caught.exception.code, "target_exists")


class RunTest(unittest.TestCase):
    """The program as the workflow starts it: its mode, its two repositories and its credentials."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def run_main(self, **environ: str) -> tuple[int, dict, list[str]]:
        """The exit code, the last line and what the run wrote into: `storage` or nothing."""
        opened: list[str] = []

        def storage(origin: str, _: str) -> backup.LocalStore:
            opened.append(origin)
            return backup.LocalStore(self.root / "storage")

        for name in ("public", "private"):
            if not (self.root / f"{name}-origin.git").exists():
                Origin(self.root, name).create()
        output = io.StringIO()
        records: tuple[dict[str, Any], list[Any]] = (
            {"key": "records", "bytes": 7, "sha256": hashlib.sha256(b"records").hexdigest()},
            [],
        )

        def export(store: Any, *_: object, **__: object) -> Any:
            store.put("records", b"records")
            return records

        (self.root / "work").mkdir(exist_ok=True)
        with (
            contextlib.redirect_stdout(output),
            unittest.mock.patch.object(backup, "export_records", export),
        ):
            code = backup.main(
                {
                    "GITHUB_REPOSITORY": "synthetic/Todofy",
                    "GITHUB_SERVER_URL": f"file://{self.root}/server",
                    "CODE_BACKUP_PRIVATE_URL": str(self.root / "private-origin.git"),
                    "CODE_BACKUP_WORK": str(self.root / "work"),
                    "STORAGE_ORIGIN": "https://storage.example.test",
                    "FLEET_REPORT_HMAC_KEY": "ab" * 32,
                    **environ,
                },
                store=storage,
                now=lambda: NOW,
            )
        return code, json.loads(output.getvalue().splitlines()[-1]), opened

    def test_only_the_upload_mode_opens_storage_and_both_repositories_go_there(self) -> None:
        (self.root / "server/synthetic").mkdir(parents=True)
        (self.root / "server/synthetic/Todofy.git").symlink_to(self.root / "public-origin.git")
        for environ in ({}, {"CODE_BACKUP_MODE": "dry-run"}):
            code, line, opened = self.run_main(**environ)
            self.assertEqual((code, line["mode"], line["repositories"], opened), (0, "dry-run", 2, []))
        code, line, opened = self.run_main(CODE_BACKUP_MODE="upload")
        self.assertEqual((code, line["mode"], line["repositories"]), (0, "upload", 2))
        self.assertEqual(opened, ["https://storage.example.test"])
        stored = backup.LocalStore(self.root / "storage")
        self.assertEqual(len([key for key in stored.keys("backups/") if key.endswith("/manifest.json")]), 1)
        code, line, opened = self.run_main(CODE_BACKUP_MODE="uplaod")
        self.assertEqual((code, line["code"], opened), (1, "mode_invalid", []))

    def test_the_repositories_are_this_one_and_the_submodule_over_ssh(self) -> None:
        (self.root / ".gitmodules").write_text(
            '[submodule "private"]\n\tpath = private\n\turl = https://github.com/synthetic/second.git\n'
        )
        found = backup.repositories({"GITHUB_REPOSITORY": "synthetic/Todofy"}, self.root)
        self.assertEqual(
            found,
            [
                backup.Repository("todofy", "https://github.com/synthetic/Todofy.git", "synthetic/Todofy"),
                backup.Repository("private", "git@github.com:synthetic/second.git"),
            ],
        )

    def test_the_deploy_key_is_a_private_file_that_goes_when_the_run_ends(self) -> None:
        with (
            self.assertRaises(JobError),
            backup.credentials({"CODE_BACKUP_SSH_KEY": "synthetic\r\nkey"}, self.root) as gits,
        ):
            (key,) = self.root.rglob("key")
            self.assertEqual((key.read_text(), key.stat().st_mode & 0o777), ("synthetic\nkey\n", 0o600))
            self.assertIn(str(key), gits["ssh"].environment["GIT_SSH_COMMAND"])
            raise JobError("mirror_failed")
        self.assertEqual(list(self.root.iterdir()), [])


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

    def test_a_download_that_is_not_the_asset_is_refused(self) -> None:
        data = b"synthetic asset"
        asset: dict[str, Any] = {
            "browser_download_url": "https://github.example.test/a.zip",
            "size": len(data),
            "digest": "sha256:" + hashlib.sha256(data).hexdigest(),
        }

        def answers(*found: bytes | OSError | http.client.HTTPException) -> Any:
            left = list(found)

            def fetch(_: object, *, timeout: float) -> Any:
                answer = left.pop(0)
                if isinstance(answer, (OSError, http.client.HTTPException)):
                    raise answer
                return contextlib.closing(io.BytesIO(answer))

            return fetch

        down = OSError("synthetic")
        self.assertEqual(
            github_export.download_asset(asset, opener=answers(down, down, data)), (data, asset["digest"][7:])
        )
        without_digest = {**asset, "digest": None}
        for name, entry, found, code in (
            ("cut off", without_digest, [data[:-1]], "asset_mismatch"),
            ("changed", asset, [data[::-1]], "asset_mismatch"),
            ("never answered", asset, [down] * 3, "asset_unreachable"),
            ("incomplete response", asset, [http.client.IncompleteRead(b"cut")] * 3, "asset_unreachable"),
            (
                "over http",
                {**asset, "browser_download_url": "http://github.example.test/a.zip"},
                [data],
                "github_invalid",
            ),
        ):
            with self.subTest(name), self.assertRaises(JobError) as caught:
                github_export.download_asset(entry, opener=answers(*found))
            self.assertEqual(caught.exception.code, code)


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
            "/repos/o/r/issues?state=all&sort=created&direction=asc&per_page=100": (
                200,
                {},
                [{"number": 1, "title": "t", "pull_request": {}}, {"number": 3, "title": "i", "state": "closed"}],
            ),
            "/repos/o/r/issues/comments?per_page=100": (
                200,
                {},
                [{"id": 7, "issue_url": base + "/repos/o/r/issues/3", "body": "said"}],
            ),
            "/repos/o/r/pulls/comments?per_page=100": (
                200,
                {},
                [{"id": 8, "pull_request_url": base + "/repos/o/r/pulls/2", "body": "reviewed"}],
            ),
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
        self.assertEqual([issue["number"] for issue in document["issues"]], [3])
        self.assertEqual([(said["issue"], said["body"]) for said in document["issue_comments"]], [(3, "said")])
        self.assertEqual([(said["pull"], said["body"]) for said in document["review_comments"]], [(2, "reviewed")])
        self.assertIsNone(document["environments"])
        self.assertNotIn("https://github.com", json.dumps(document))
        self.assertNotIn(base, json.dumps(document))

    def test_a_list_that_cannot_be_read_whole_is_refused(self) -> None:
        base = "https://api.example.test"
        for name, answer, code in (
            (
                "a link to another host",
                Response(200, {"link": '<https://elsewhere.test/x>; rel="next"'}, b"[]"),
                "github_invalid",
            ),
            ("a list without end", Response(200, {"link": f'<{base}/x>; rel="next"'}, b"[]"), "github_too_long"),
            ("a refusal", Response(403, {}, b"[]"), "github_refused"),
        ):
            api = github_export.Api(base, "o/r", "token", transport=lambda *_, _answer=answer, **__: _answer)
            with self.subTest(name), self.assertRaises(JobError) as caught:
                api.pages("/pulls?state=all")
            self.assertEqual(caught.exception.code, code)


class KeyTest(unittest.TestCase):
    def test_the_storage_key_is_storages_derivation(self) -> None:
        # The same synthetic input through storage/deploy/deploy-vars.mjs codeBackupKey.
        self.assertEqual(backup.storage_key("ab" * 32, backup.INFO), EXPECTED_KEY)

    def test_ref_names_git_refuses_are_refused(self) -> None:
        self.assertTrue(restore.valid_ref("refs/heads/claude/thread-1"))
        for bad in ("refs/heads/a..b", "refs/heads/a b", "refs/heads/x.lock", "heads/main", "refs/heads/.hidden"):
            self.assertFalse(restore.valid_ref(bad), bad)

    def test_fsck_failure_classification_is_safe_and_non_sensitive(self) -> None:
        cases = (
            ("", "missing blob 0123456789abcdef refs/heads/secret-branch", 4, "missing_object"),
            ("broken link from commit 1111 to tree 2222", "", 4, "broken_link"),
            ("", "error: inflate: data stream error (incorrect data check)", 2, "corrupt_object"),
            ("", "error: refs/heads/secret: badRefName", 4, "bad_ref"),
            ("", "error in commit deadbeef: badDate: invalid author/committer line", 4, "bad_header"),
            ("", "fatal: unable to read /tmp/secret/path", 128, "fatal"),
            ("", "", -9, "signal"),
            ("", "unexpected output with refs/heads/secret", 1, "unknown"),
        )
        for stdout, stderr, returncode, expected in cases:
            self.assertEqual(restore.classify_fsck(stdout, stderr, returncode), expected)

        real_run = subprocess.run

        def fake_run(cmd: list[str], *args: Any, **kwargs: Any) -> Any:
            if "fsck" in cmd:
                return subprocess.CompletedProcess(
                    cmd,
                    4,
                    stdout=b"broken link from commit deadbeef to blob cafebabe\n",
                    stderr=b"missing blob cafebabe in /secret/path refs/heads/secret-branch\n",
                )
            return real_run(cmd, *args, **kwargs)

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            origin = Origin(root, "public")
            origin.create()
            store = backup.LocalStore(root / "store")
            output = io.StringIO()
            with (
                unittest.mock.patch.object(restore.subprocess, "run", side_effect=fake_run),
                contextlib.redirect_stdout(output),
                self.assertRaises(JobError) as caught,
            ):
                backup.back_up({}, store, root / "work", NOW, sources=[backup.Repository("todofy", str(origin.bare))])
            self.assertEqual(caught.exception.code, "drill_fsck_failed")
            logged = output.getvalue()
            self.assertNotIn("secret-branch", logged)
            self.assertNotIn("/secret/path", logged)
            self.assertNotIn("deadbeef", logged)
            self.assertNotIn("cafebabe", logged)
            lines = [json.loads(line) for line in logged.splitlines()]
            self.assertIn(
                {
                    "event": "drill_detail",
                    "job": "code-backup",
                    "code": "drill_fsck_failed",
                    "detail": "broken_link",
                    "exit_code": 4,
                },
                lines,
            )


EXPECTED_KEY = "sto_Z5izp0ThtYKz5rYL6UHe85LnArGmzFLf4wo6vmBHGFs"

if __name__ == "__main__":
    unittest.main()
