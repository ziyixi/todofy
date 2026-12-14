"""Promotion keeps compiled bytes, extra modules and the selected source configuration."""

import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import artifact
from artifact import digest, source_tree, stage

GIT = {
    **os.environ,
    "GIT_AUTHOR_NAME": "Synthetic",
    "GIT_AUTHOR_EMAIL": "synthetic@example.com",
    "GIT_COMMITTER_NAME": "Synthetic",
    "GIT_COMMITTER_EMAIL": "synthetic@example.com",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull,
}


def commit(source, message="synthetic"):
    """Commit the synthetic source checkout as it stands and return the new commit's code tree."""
    source.mkdir(parents=True, exist_ok=True)
    for command in (
        ["init", "--quiet"],
        ["add", "--all"],
        ["commit", "--quiet", "--allow-empty", "--message", message],
    ):
        subprocess.run(["git", "-C", str(source), *command], check=True, env=GIT)
    return source_tree(source)


class WorkerArtifactTests(unittest.TestCase):
    def bundle(self, root, app, files, identity=None):
        """The CI producer's archive and manifest; `identity` replaces the tree/source_sha manifest fields."""
        source, artifact = root / "source", root / "artifact"
        artifact.mkdir()
        archive = artifact / "worker.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            for name, content in files.items():
                member = tarfile.TarInfo(name)
                member.size = len(content)
                tar.addfile(member, io.BytesIO(content))
        self.manifest(artifact, identity or {"app": app, "tree": "f" * 40, "source_sha": "a" * 40})
        return source, artifact

    @staticmethod
    def manifest(artifact, identity):
        archive = artifact / "worker.tar.gz"
        (artifact / "manifest.json").write_text(json.dumps({**identity, "archive_sha256": digest(archive)}))

    def test_build_names_the_code_tree_and_keeps_the_commit_as_provenance(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            built = root / "bazel-bin/tasks/tasks.tar.gz"
            built.parent.mkdir(parents=True)
            built.write_bytes(b"compiled archive")

            queries = []

            def check_output(command, **kwargs):
                if command == ["git", "rev-parse", "HEAD"]:
                    return "a" * 40 + "\n"
                if command == ["git", "-C", str(root), "rev-parse", "HEAD^{tree}"]:
                    return "e" * 40 + "\n"
                self.assertEqual(command[:3], ["bazel", "cquery", "//tasks"])
                queries.append(command)
                return str(built) + "\n"

            with (
                patch.object(artifact, "ROOT", root),
                patch.object(artifact.subprocess, "check_output", side_effect=check_output),
                patch.object(artifact.subprocess, "run") as bazel,
            ):
                artifact.build("tasks", "a" * 40, root / "out", "//tasks")
                with self.assertRaisesRegex(ValueError, "checked-out source"):
                    artifact.build("tasks", "b" * 40, root / "other", "//tasks")
            self.assertEqual(
                json.loads((root / "out/manifest.json").read_text()),
                {
                    "app": "tasks",
                    "tree": "e" * 40,
                    "source_sha": "a" * 40,
                    "archive_sha256": digest(root / "out/worker.tar.gz"),
                },
            )
            command = bazel.call_args.args[0]
            self.assertEqual(command[:3], ["bazel", "build", "//tasks"])
            self.assertIn("--stamp", command)
            # The stamp is the code tree, so another commit of the same tree builds the same archive.
            self.assertIn("--embed_label=" + "e" * 40, command)
            self.assertNotIn("--embed_label=" + "a" * 40, command)
            # The archive is looked up under the same stamp it was built with.
            self.assertEqual(queries[0][3:-1], command[3:])

    def test_build_all_builds_every_selected_worker_in_one_invocation(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            outputs = {}
            for app in ("tasks", "mail-hero"):
                outputs["//" + app] = root / f"bazel-bin/{app}/{app}.tar.gz"
                outputs["//" + app].parent.mkdir(parents=True)
                outputs["//" + app].write_bytes(app.encode())

            def check_output(command, **kwargs):
                if command == ["git", "rev-parse", "HEAD"]:
                    return "a" * 40 + "\n"
                if command == ["git", "-C", str(root), "rev-parse", "HEAD^{tree}"]:
                    return "e" * 40 + "\n"
                self.assertEqual(command[:2], ["bazel", "cquery"])
                return str(outputs[command[2]]) + "\n"

            builds = [{"app": "tasks", "target": "//tasks"}, {"app": "mail-hero", "target": "//mail-hero"}]
            with (
                patch.object(artifact, "ROOT", root),
                patch.object(artifact.subprocess, "check_output", side_effect=check_output),
                patch.object(artifact.subprocess, "run") as bazel,
            ):
                artifact.build_all(builds, "a" * 40, root / "out")
                for wrong in ([], [builds[0], builds[0]], [{"app": "tasks"}], [{"app": "nope", "target": "//nope"}]):
                    with self.subTest(builds=wrong), self.assertRaises(ValueError):
                        artifact.build_all(wrong, "a" * 40, root / "wrong")
            # One Bazel build for both targets, under the same stamp a single build uses.
            bazel.assert_called_once()
            command = bazel.call_args.args[0]
            self.assertEqual(command[:4], ["bazel", "build", "//tasks", "//mail-hero"])
            self.assertIn("--embed_label=" + "e" * 40, command)
            for app in ("tasks", "mail-hero"):
                with self.subTest(app=app):
                    directory = root / "out" / app
                    self.assertEqual((directory / "worker.tar.gz").read_bytes(), app.encode())
                    self.assertEqual(
                        json.loads((directory / "manifest.json").read_text()),
                        {
                            "app": app,
                            "tree": "e" * 40,
                            "source_sha": "a" * 40,
                            "archive_sha256": digest(directory / "worker.tar.gz"),
                        },
                    )
            self.assertFalse((root / "wrong").exists())

    def test_compiled_worker_and_text_modules_keep_exact_bytes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = b'main="worker/src/index.ts"\n[assets]\ndirectory="web/dist"\n'
            source, artifact = self.bundle(
                root,
                "mailsort",
                {
                    "wrangler.toml": config,
                    "worker/index.js": b'import rules from "./rules.txt";\n',
                    "worker/rules.txt": b"original prompt",
                    "web/dist/index.html": b"compiled assets",
                },
            )
            (source / "mailsort").mkdir(parents=True)
            (source / "mailsort/wrangler.toml").write_bytes(config)
            tree = commit(source)
            self.manifest(artifact, {"app": "mailsort", "tree": tree, "source_sha": "a" * 40})
            stage("mailsort", "a" * 40, artifact, source)
            self.assertEqual(
                (source / "mailsort/.compiled/worker/rules.txt").read_bytes(),
                b"original prompt",
            )
            self.assertEqual(
                (source / "mailsort/.compiled/worker/index.js").read_bytes(),
                b'import rules from "./rules.txt";\n',
            )
            self.assertEqual(
                (source / "mailsort/web/dist/index.html").read_bytes(),
                b"compiled assets",
            )
            self.assertEqual((source / "mailsort/wrangler.toml").read_bytes(), config)

    def test_an_archive_of_the_same_tree_from_another_commit_is_the_same_release(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = b'name = "tasks"\n'
            source, artifact = self.bundle(root, "tasks", {"wrangler.toml": config})
            (source / "tasks").mkdir(parents=True)
            (source / "tasks/wrangler.toml").write_bytes(config)
            tree = commit(source, "branch")
            # A squash merge: a new commit, message and SHA over the identical tree.
            self.assertEqual(commit(source, "squashed on main"), tree)
            self.manifest(artifact, {"app": "tasks", "tree": tree, "source_sha": "b" * 40})
            stage("tasks", "c" * 40, artifact, source)
            self.assertEqual((source / "tasks/.compiled/wrangler.toml").read_bytes(), config)

    def test_mismatched_source_and_changed_archive_are_refused(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source, artifact = self.bundle(root, "tasks", {"wrangler.toml": b"old"})
            (source / "tasks").mkdir(parents=True)
            (source / "tasks/wrangler.toml").write_bytes(b"new")
            tree = commit(source)
            refused = {
                "another tree": {"tree": "f" * 40},
                "another app": {"app": "links"},
                "a short source SHA": {"source_sha": "a" * 7},
                "no source SHA": {"source_sha": None},
                "an extra field": {"sha": "a" * 40},
            }
            for case, change in refused.items():
                with self.subTest(case=case):
                    identity = {"app": "tasks", "tree": tree, "source_sha": "a" * 40}
                    self.manifest(
                        artifact,
                        {key: value for key, value in {**identity, **change}.items() if value is not None},
                    )
                    with self.assertRaisesRegex(ValueError, "identity"):
                        stage("tasks", "a" * 40, artifact, source)
            self.manifest(artifact, {"app": "tasks", "tree": tree, "source_sha": "a" * 40})
            with self.assertRaisesRegex(ValueError, "configuration"):
                stage("tasks", "a" * 40, artifact, source)
            with (artifact / "worker.tar.gz").open("ab") as stream:
                stream.write(b"modified")
            with self.assertRaisesRegex(ValueError, "checksum"):
                stage("tasks", "a" * 40, artifact, source)

    def test_a_repair_of_a_pre_tree_source_keeps_the_exact_sha_manifest(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = b'name = "tasks"\n'
            source, artifact = self.bundle(
                root,
                "tasks",
                {"wrangler.toml": config},
                {"app": "tasks", "sha": "a" * 40},
            )
            (source / "tasks").mkdir(parents=True)
            (source / "tasks/wrangler.toml").write_bytes(config)
            commit(source)
            with self.assertRaisesRegex(ValueError, "identity"):
                stage("tasks", "b" * 40, artifact, source)
            stage("tasks", "a" * 40, artifact, source)
            self.assertEqual((source / "tasks/.compiled/wrangler.toml").read_bytes(), config)

    def test_python_upload_uses_packaged_vendor_and_keeps_configuration(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            core = b'main="worker/todofy/runtime/entry.py"\nbase_dir="worker"\n'
            gateway = b'main="src/index.ts"\n[assets]\ndirectory="../uiassets/dist"\n'
            source, artifact = self.bundle(
                root,
                "todofy",
                {
                    "config/wrangler.toml": core,
                    "config/gateway/wrangler.toml": gateway,
                    "core/entry.py": b"compiled entry",
                    "core/python_modules/sdk.py": b"pinned runtime",
                    "gateway/index.js": b"compiled gateway",
                    "assets/index.html": b"compiled assets",
                },
            )
            for name, data in {
                "wrangler.toml": core,
                "gateway/wrangler.toml": gateway,
                "worker/source.py": b"old source",
            }.items():
                file = source / "todofy" / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(data)
            tree = commit(source)
            self.manifest(artifact, {"app": "todofy", "tree": tree, "source_sha": "a" * 40})
            stage("todofy", "a" * 40, artifact, source)
            self.assertFalse((source / "todofy/worker/source.py").exists())
            self.assertEqual(
                (source / "todofy/python_modules/sdk.py").read_bytes(),
                b"pinned runtime",
            )
            self.assertEqual(
                (source / "todofy/uiassets/dist/index.html").read_bytes(),
                b"compiled assets",
            )
            self.assertEqual((source / "todofy/wrangler.toml").read_bytes(), core)

    def test_compiled_todofy_core_upload_keeps_compiled_js_and_assets(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            core = b'main="worker/src/index.ts"\n'
            gateway = b'main="src/index.ts"\n[assets]\ndirectory="../uiassets/dist"\n'
            source, artifact = self.bundle(
                root,
                "todofy",
                {
                    "config/wrangler.toml": core,
                    "config/gateway/wrangler.toml": gateway,
                    "core/index.js": b"compiled ts core",
                    "gateway/index.js": b"compiled gateway",
                    "assets/index.html": b"compiled assets",
                },
            )
            for name, data in {
                "wrangler.toml": core,
                "gateway/wrangler.toml": gateway,
                "worker/src/index.ts": b"source ts core",
            }.items():
                file = source / "todofy" / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(data)
            tree = commit(source)
            self.manifest(artifact, {"app": "todofy", "tree": tree, "source_sha": "a" * 40})
            stage("todofy", "a" * 40, artifact, source)
            self.assertEqual((source / "todofy/.compiled/core/index.js").read_bytes(), b"compiled ts core")
            self.assertEqual((source / "todofy/.compiled/gateway/index.js").read_bytes(), b"compiled gateway")
            self.assertEqual((source / "todofy/uiassets/dist/index.html").read_bytes(), b"compiled assets")
            self.assertEqual((source / "todofy/wrangler.toml").read_bytes(), core)


if __name__ == "__main__":
    unittest.main()
