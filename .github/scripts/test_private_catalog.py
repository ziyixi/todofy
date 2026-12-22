"""Private catalogue materialization uses the selected private revision and keeps private output on the runner."""

import contextlib
import http.server
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import private_catalog
import private_source
from workflow_sources import ROOT, workflow_data

SHA = "a" * 40
RELEASED = "b" * 40
SOURCE = "d" * 40
REPOSITORY = "synthetic-owner/synthetic-repository"


class PrivateCatalogue(unittest.TestCase):
    def test_revision_accepts_only_a_pinned_private_gitlink_without_echoing_invalid_data(
        self,
    ):
        for value, valid in (
            (f"160000 commit {SHA}\tprivate", True),
            ("", False),
            (f"040000 tree {SHA}\tprivate", False),
            ("synthetic-private-value", False),
        ):
            with patch.object(private_catalog, "git", return_value=value) as git:
                if valid:
                    self.assertEqual(private_catalog.revision("selected-source"), SHA)
                else:
                    with self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_SOURCE_INVALID$"):
                        private_catalog.revision("selected-source")
                git.assert_called_once_with("selected-source", "ls-tree", "HEAD", "private")

    def test_git_failures_do_not_expose_provider_or_checkout_output(self):
        with (
            patch.object(
                private_catalog.subprocess,
                "run",
                return_value=subprocess.CompletedProcess([], 1, "synthetic-private-value", "synthetic-path"),
            ),
            self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_SOURCE_INVALID$"),
        ):
            private_catalog.git("selected-source", "rev-parse", "HEAD")

    def source(self, directory, script):
        root = Path(directory).resolve() / ".release-source"
        entry = root / "private/ci/release.py"
        entry.parent.mkdir(parents=True)
        entry.write_text(script)
        return root

    def pinned(self, root):
        def git(path, *arguments):
            if path == root / "private" and arguments == ("rev-parse", "HEAD"):
                return SHA
            if path == root and arguments == ("ls-tree", "HEAD", "private"):
                return f"160000 commit {SHA}\tprivate"
            self.fail("The catalogue did not use its selected source root")

        return patch.object(private_catalog, "git", side_effect=git)

    def test_selected_source_entry_writes_an_owner_only_file_without_public_output(
        self,
    ):
        script = (
            "import json, os, sys\n"
            "assert sys.argv[1:4] == ['--operation', 'catalog', '--output']\n"
            "print('synthetic-private-stdout')\n"
            "print('synthetic-private-stderr', file=sys.stderr)\n"
            "fd = os.open(sys.argv[4], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)\n"
            "with os.fdopen(fd, 'w') as handle: json.dump({'synthetic': True}, handle)\n"
        )
        with tempfile.TemporaryDirectory() as directory:
            root = self.source(directory, script)
            output = Path(directory) / "catalogue.json"
            stdout, stderr = io.StringIO(), io.StringIO()
            with (
                self.pinned(root),
                contextlib.redirect_stdout(stdout),
                contextlib.redirect_stderr(stderr),
            ):
                private_catalog.generate(root, output)
                self.assertEqual(json.loads(output.read_text()), {"synthetic": True})
                self.assertEqual(output.stat().st_mode & 0o777, 0o600)
                with self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_GENERATION_FAILED$"):
                    private_catalog.generate(root, output)
            self.assertEqual(stdout.getvalue() + stderr.getvalue(), "")

    def test_the_private_apps_capability_reports_join_the_written_catalogue(self):
        status = {"type": "public_http", "enabled": True, "url": "https://synthetic.example/healthz", "expect": [200]}
        catalogue = {
            "registry": {
                "entries": [
                    {
                        "id": "synthetic",
                        "group": "apps",
                        "url": "https://synthetic.example/",
                        "status": {"type": "link_only"},
                    },
                    {"id": "synthetic-ops", "group": "services", "status": {**status, "body": "ops_v1"}},
                ]
            },
            "desired": {},
        }
        script = (
            "import json, os, sys\n"
            "fd = os.open(sys.argv[4], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)\n"
            f"with os.fdopen(fd, 'w') as handle: json.dump({catalogue!r}, handle)\n"
        )
        manifest = (
            'domain = "money"\ntarget = "cloudflare"\n[platform]\nprofile = "owner-app"\nstate = "stateful"\n'
            '[platform.backup]\njob = "synthetic-snapshot"\n[platform.restore_drill]\nby = "self"\n'
            '[platform.switcher]\ngroup = "research"\norder = 1\n'
        )
        with tempfile.TemporaryDirectory() as directory:
            root = self.source(directory, script)
            (root / "private/synthetic").mkdir()
            (root / "private/synthetic/app.toml").write_text(manifest)
            (root / "private/synthetic/wrangler.toml").write_text(
                '[[services]]\nservice = "model-router"\nprops = { app = "synthetic-caller" }\n'
            )
            output = Path(directory) / "catalogue.json"
            stdout, stderr = io.StringIO(), io.StringIO()
            with self.pinned(root), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                private_catalog.generate(root, output)
            self.assertEqual(
                json.loads(output.read_text())["capabilities"],
                [
                    {"source": "synthetic-ops", "capability": "backup", "from": "synthetic-ops", "counter": None},
                    {
                        "source": "synthetic-ops",
                        "capability": "restore_drill",
                        "from": "synthetic-ops",
                        "counter": "restore_drill_age_hours",
                    },
                ],
            )
            # Each entry takes its app's domain.
            written = json.loads(output.read_text())["registry"]["entries"]
            self.assertEqual([entry["domain"] for entry in written], ["money", "money"])
            # Both entries' code lives in the app's directory, as the parent sees it.
            self.assertEqual(
                json.loads(output.read_text())["fix_roots"],
                [
                    {"entry": "synthetic", "root": "private/synthetic"},
                    {"entry": "synthetic-ops", "root": "private/synthetic"},
                ],
            )
            # The Model Router's page may name its private caller by the app's own page.
            self.assertEqual(
                json.loads(output.read_text())["callers"], [{"caller": "synthetic-caller", "entry": "synthetic"}]
            )
            # Without the private ops policy no directory is split (tools/service-catalog/fix_splits.py), so Home
            # approves nothing in one a guarded path touches.
            self.assertNotIn("fix_splits", json.loads(output.read_text()))
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            self.assertEqual(
                sorted(path.name for path in output.parent.iterdir() if path.is_file()), ["catalogue.json"]
            )
            self.assertEqual(stdout.getvalue() + stderr.getvalue(), "")
            # A status entry no application owns fails the generation and leaves no file.
            output.unlink()
            (root / "private/synthetic").rename(root / "private/other")
            with self.pinned(root), self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_GENERATION_FAILED$"):
                private_catalog.generate(root, output)
            self.assertFalse(output.exists())

    def test_salted_obfuscation_maps_join_the_catalogue_when_present(self):
        import hashlib
        import hmac

        health_url = "https://synthetic-private.example.invalid/healthz"
        catalogue = {
            "registry": {
                "entries": [
                    {
                        "id": "synthetic",
                        "status": {"type": "public_http", "enabled": True, "url": health_url + "/ops"},
                    },
                    {"id": "synthetic-link", "status": {"type": "link_only"}},
                ]
            },
            "desired": {},
        }
        script = (
            "import json, os, sys\n"
            "fd = os.open(sys.argv[4], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)\n"
            f"with os.fdopen(fd, 'w') as handle: json.dump({catalogue!r}, handle)\n"
        )
        obfuscation = (
            "import json, sys\n"
            "assert sys.argv[1] == 'catalog' and sys.argv[2] == '--parent'\n"
            "print(json.dumps({'release_units': ["
            "{'id': '0123456789abcdef', 'entry': 'synthetic'}, "
            "{'id': 'fedcba9876543210', 'entry': 'unregistered'}], "
            "'workflows': [{'id': 'abcdef0123456789', 'name': 'private_demo', 'overdue_hours': 24}]}))\n"
        )
        salt_hex = "ab" * 32
        expected_key = hmac.new(
            bytes.fromhex(salt_hex),
            f"endpoint:{health_url}".encode(),
            hashlib.sha256,
        ).hexdigest()
        with tempfile.TemporaryDirectory() as directory:
            root = self.source(directory, script)
            (root / "private/synthetic").mkdir()
            (root / "private/synthetic/app.toml").write_text(
                'domain = "info"\ntarget = "cloudflare"\n[platform]\nprofile = "service"\nstate = "stateless"\n',
                encoding="utf-8",
            )
            (root / "private/ci/obfuscation.py").write_text(obfuscation, encoding="utf-8")
            (root / "private/ci/obfuscation_salt.hex").write_text(salt_hex + "\n", encoding="utf-8")
            output = Path(directory) / "catalogue.json"
            with self.pinned(root):
                private_catalog.generate(root, output)
            written = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(written["release_units"], [{"id": "0123456789abcdef", "entry": "synthetic"}])
            self.assertEqual(
                written["workflows"],
                [{"id": "abcdef0123456789", "name": "private_demo", "overdue_hours": 24}],
            )
            self.assertEqual(written["endpoint_keys"], {health_url: expected_key})

    def test_a_mismatched_private_checkout_is_refused_before_the_entry_runs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.source(directory, "raise Exception('synthetic-private-value')")
            output = Path(directory) / "catalogue.json"
            with (
                patch.object(
                    private_catalog,
                    "git",
                    side_effect=["b" * 40, f"160000 commit {SHA}\tprivate"],
                ),
                self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_SOURCE_INVALID$"),
            ):
                private_catalog.generate(root, output)
            self.assertFalse(output.exists())

    def test_an_older_or_failed_entry_has_no_fallback_and_removes_partial_output(self):
        scripts = [
            "import sys\nprint('synthetic-private-error', file=sys.stderr)\nsys.exit(2)\n",
            (
                "import os, sys\nfd = os.open(sys.argv[4], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)\n"
                "os.write(fd, b'synthetic-private-value')\nos.close(fd)\nsys.exit(1)\n"
            ),
        ]
        for script in scripts:
            with (
                self.subTest(script=script),
                tempfile.TemporaryDirectory() as directory,
            ):
                root = self.source(directory, script)
                output = Path(directory) / "catalogue.json"
                stdout, stderr = io.StringIO(), io.StringIO()
                with (
                    self.pinned(root),
                    contextlib.redirect_stdout(stdout),
                    contextlib.redirect_stderr(stderr),
                    self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_GENERATION_FAILED$"),
                ):
                    private_catalog.generate(root, output)
                self.assertFalse(output.exists())
                self.assertEqual(stdout.getvalue() + stderr.getvalue(), "")

    def test_checkout_action_uses_only_the_existing_read_key_and_pinned_source(self):
        action = workflow_data(ROOT / ".github/actions/private-catalog/action.yml")
        sequence = action["runs"]["steps"]
        checkout = next(step for step in sequence if step.get("uses") == "./.github/actions/private-checkout")
        self.assertEqual(
            checkout["with"],
            {
                "revision": "${{ steps.private_catalog_source.outputs.revision }}",
                "path": "${{ inputs.source-root }}/private",
                "ssh-key": "${{ inputs.private-ssh-key }}",
                "history": "commit",
                "branch": "main",
            },
        )
        self.assertFalse(any(step.get("uses", "").startswith("actions/checkout@") for step in sequence))
        self.assertEqual(
            sequence[0]["run"],
            'python3 .github/scripts/private_catalog.py revision --source-root "$PRIVATE_CATALOG_SOURCE" \\\n'
            '  --source "$PRIVATE_CATALOG_SELECTION" --source-sha "$PRIVATE_CATALOG_SOURCE_SHA" \\\n'
            '  --revision "$PRIVATE_CATALOG_REVISION" >> "$GITHUB_OUTPUT"\n',
        )
        # The generator is generator-root's, and runs only from the revision the first step selected.
        self.assertEqual(
            sequence[-2]["run"],
            'python3 "$PRIVATE_CATALOG_GENERATOR/.github/scripts/private_catalog.py" generate \\\n'
            '  --source-root "$PRIVATE_CATALOG_SOURCE" --output "$PRIVATE_CATALOG_OUTPUT" '
            '--revision "$PRIVATE_CATALOG_REVISION"\n',
        )
        self.assertEqual(
            sequence[-2]["env"],
            {
                "PRIVATE_CATALOG_GENERATOR": "${{ inputs.generator-root }}",
                "PRIVATE_CATALOG_SOURCE": "${{ inputs.source-root }}",
                "PRIVATE_CATALOG_OUTPUT": "${{ inputs.output-file }}",
                "PRIVATE_CATALOG_REVISION": "${{ steps.private_catalog_source.outputs.revision }}",
            },
        )
        self.assertEqual(action["inputs"]["generator-root"]["required"], "true")
        self.assertNotIn("default", action["inputs"]["generator-root"])
        # The compiled ops policy, only when asked, from the revision the catalogue step just compared with the gitlink.
        policy = sequence[-1]
        self.assertNotIn("if", policy)
        self.assertEqual(
            policy["run"],
            'if [ -n "$OPS_POLICY_OUTPUT" ]; then\n'
            '  python3 "$OPS_POLICY_SOURCE/private/ops/generate.py" generate --output "$OPS_POLICY_OUTPUT"\n'
            "fi\n",
        )
        self.assertEqual(
            policy["env"],
            {
                "OPS_POLICY_SOURCE": "${{ inputs.source-root }}",
                "OPS_POLICY_OUTPUT": "${{ inputs.ops-policy-file }}",
            },
        )
        self.assertEqual(action["inputs"]["ops-policy-file"]["default"], "")
        text = str(action)
        for forbidden in (
            "upload-artifact",
            "actions/cache",
            "secret set",
            "PRIVATE_CATALOG:",
            "OPS_POLICY:",
            "GITHUB_TOKEN",
        ):
            self.assertNotIn(forbidden, text)

    def test_the_generate_step_runs_the_generator_roots_own_generator(self):
        """An older parent's generator, not the checkout the action runs in, writes the catalogue that parent's Home
        reads; it gets the same command line."""
        step = workflow_data(ROOT / ".github/actions/private-catalog/action.yml")["runs"]["steps"][-2]
        with tempfile.TemporaryDirectory() as directory:
            older, calls = Path(directory) / "older-parent", Path(directory) / "calls.json"
            generator = older / ".github/scripts/private_catalog.py"
            generator.parent.mkdir(parents=True)
            generator.write_text(
                "import json, pathlib, sys\n"
                f"pathlib.Path({str(calls)!r}).write_text(json.dumps([__file__, sys.argv[1:]]))\n"
            )
            tools = Path(directory) / "bin"
            tools.mkdir()
            (tools / "python3").write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
            (tools / "python3").chmod(0o755)
            result = subprocess.run(
                ["bash", "-e", "-c", step["run"]],
                cwd=ROOT,
                env={
                    "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
                    "PYTHONDONTWRITEBYTECODE": "1",
                    "PRIVATE_CATALOG_GENERATOR": str(older),
                    "PRIVATE_CATALOG_SOURCE": str(older),
                    "PRIVATE_CATALOG_OUTPUT": str(Path(directory) / "catalog.json"),
                    "PRIVATE_CATALOG_REVISION": SHA,
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))
            ran, arguments = json.loads(calls.read_text())
        self.assertEqual(Path(ran), generator)
        self.assertEqual(
            arguments,
            [
                "generate",
                "--source-root",
                str(older),
                "--output",
                str(Path(directory) / "catalog.json"),
                "--revision",
                SHA,
            ],
        )

    def test_only_the_revision_step_receives_the_record_reading_token(self):
        """The token reads deployment records in the first step; the private generators never see it."""
        action = workflow_data(ROOT / ".github/actions/private-catalog/action.yml")
        sequence = action["runs"]["steps"]
        self.assertEqual(
            sequence[0]["env"],
            {
                "PRIVATE_CATALOG_SOURCE": "${{ inputs.source-root }}",
                "PRIVATE_CATALOG_SELECTION": "${{ inputs.source }}",
                "PRIVATE_CATALOG_SOURCE_SHA": "${{ inputs.source-sha }}",
                "PRIVATE_CATALOG_REVISION": "${{ inputs.revision }}",
                "GH_TOKEN": "${{ inputs.github-token }}",
            },
        )
        for step in sequence[1:]:
            with self.subTest(step=step.get("name") or step.get("uses")):
                self.assertNotIn("github-token", str(step))
                self.assertNotIn("GH_TOKEN", str(step))
        inputs = action["inputs"]
        self.assertEqual(
            {
                name: (inputs[name]["required"], inputs[name]["default"])
                for name in ("source", "github-token", "source-sha", "revision")
            },
            {
                "source": ("false", "gitlink"),
                "github-token": ("false", ""),
                "source-sha": ("false", ""),
                "revision": ("false", ""),
            },
        )
        self.assertEqual(
            action["outputs"],
            {
                "revision": {
                    "description": action["outputs"]["revision"]["description"],
                    "value": "${{ steps.private_catalog_source.outputs.revision }}",
                }
            },
        )


class SelectedRevision(unittest.TestCase):
    """revision: the gitlink by default, the newest released private source, or a repair's exact recorded commit."""

    def git(self, head=SOURCE, gitlink=SHA):
        def answer(path, *arguments):
            if path == "selected-source" and arguments == ("rev-parse", "HEAD"):
                return head
            if path == "selected-source" and arguments == ("ls-tree", "HEAD", "private"):
                return f"160000 commit {gitlink}\tprivate"
            raise AssertionError("unexpected git call")

        return patch.object(private_catalog, "git", side_effect=answer)

    def released(self, value=(RELEASED, "e" * 40)):
        calls = []

        def answer(api, repository, source_sha):
            calls.append((api, repository, source_sha))
            if isinstance(value, Exception):
                raise value
            return value

        return calls, patch.object(private_source, "released", side_effect=answer)

    def test_the_gitlink_stays_the_default_and_reads_no_record(self):
        calls, released = self.released()
        with self.git() as git, released:
            self.assertEqual(private_catalog.selected("selected-source"), SHA)
            self.assertEqual(private_catalog.selected("selected-source", "gitlink", SOURCE), SHA)
        self.assertEqual(calls, [])
        self.assertEqual(git.call_count, 3)

    def test_released_reads_the_newest_released_source_at_the_checked_source(self):
        calls, released = self.released()
        with self.git(), released:
            self.assertEqual(
                private_catalog.selected(
                    "selected-source", "released", SOURCE, api="synthetic-api", repository=REPOSITORY
                ),
                RELEASED,
            )
        self.assertEqual(calls, [("synthetic-api", REPOSITORY, SOURCE)])
        # Without an explicit client the job token and repository come from the environment.
        calls, released = self.released()
        with (
            self.git(),
            released,
            patch.dict(os.environ, {"GH_TOKEN": "synthetic-token", "GITHUB_REPOSITORY": REPOSITORY}),
        ):
            self.assertEqual(private_catalog.selected("selected-source", "released", SOURCE), RELEASED)
        self.assertIsInstance(calls[0][0], private_source.GitHub)
        self.assertEqual(calls[0][1:], (REPOSITORY, SOURCE))

    def test_a_recorded_revision_wins_over_the_source(self):
        calls, released = self.released()
        with self.git() as git, released:
            for source in ("gitlink", "released"):
                with self.subTest(source=source):
                    self.assertEqual(private_catalog.selected("selected-source", source, SOURCE, RELEASED), RELEASED)
        self.assertEqual(calls, [])
        # Only the checked source's HEAD was read; neither the gitlink nor any record was.
        self.assertEqual(git.call_count, 2)

    def test_invalid_selections_fail_before_any_record_is_read(self):
        calls, released = self.released()
        with self.git() as git, released:
            for arguments in (
                ("synthetic-source", "", ""),
                ("released", "", ""),
                ("released", SOURCE.upper(), ""),
                ("gitlink", "synthetic-private-value", ""),
                ("gitlink", "", RELEASED[:39]),
                ("released", SOURCE, "synthetic-private-value"),
                ("released", "f" * 40, ""),
            ):
                with (
                    self.subTest(arguments=arguments),
                    self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_SOURCE_INVALID$"),
                ):
                    private_catalog.selected("selected-source", *arguments)
        self.assertEqual(calls, [])
        # Only the last case reached git, to find that the checked source is another commit.
        self.assertEqual(git.call_count, 1)

    def test_a_missing_release_fails_with_its_own_fixed_code(self):
        for code in ("PRIVATE_SOURCE_UNRELEASED", "PRIVATE_SOURCE_UNAVAILABLE", "PRIVATE_SOURCE_RECORD_INVALID"):
            _, released = self.released(private_source.Refused(code))
            with self.subTest(code=code), self.git(), released:
                with self.assertRaises(private_source.Refused) as caught:
                    private_catalog.selected(
                        "selected-source", "released", SOURCE, api="synthetic-api", repository=REPOSITORY
                    )
                self.assertEqual(private_catalog.exit_code(caught.exception), code)
        for error, code in (
            (ValueError("PRIVATE_CATALOG_SOURCE_INVALID"), "PRIVATE_CATALOG_SOURCE_INVALID"),
            (ValueError("synthetic-private-value"), "PRIVATE_CATALOG_GENERATION_FAILED"),
            (private_source.Refused("synthetic-private-value"), "PRIVATE_CATALOG_GENERATION_FAILED"),
            (RuntimeError("PRIVATE_SOURCE_UNRELEASED"), "PRIVATE_CATALOG_GENERATION_FAILED"),
        ):
            with self.subTest(error=error):
                self.assertEqual(private_catalog.exit_code(error), code)

    def test_generate_requires_the_checkout_to_be_the_selected_revision(self):
        script = (
            "import os, sys\n"
            "fd = os.open(sys.argv[4], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)\n"
            "os.write(fd, b'{}')\nos.close(fd)\n"
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve() / ".release-source"
            entry = root / "private/ci/release.py"
            entry.parent.mkdir(parents=True)
            entry.write_text(script)

            def git(path, *arguments):
                if path == root / "private" and arguments == ("rev-parse", "HEAD"):
                    return RELEASED
                raise AssertionError("the gitlink is not read when a revision is given")

            with patch.object(private_catalog, "git", side_effect=git):
                for expected in (SHA, "synthetic-private-value", ""):
                    with (
                        self.subTest(expected=expected),
                        self.assertRaisesRegex(ValueError, "^PRIVATE_CATALOG_SOURCE_INVALID$"),
                    ):
                        private_catalog.generate(root, Path(directory) / "catalogue.json", expected)
                self.assertFalse((Path(directory) / "catalogue.json").exists())
                # The released revision differs from the gitlink; the checkout of it generates.
                private_catalog.generate(root, Path(directory) / "catalogue.json", RELEASED)
            self.assertEqual((Path(directory) / "catalogue.json").read_text(), "{}")


class Records:
    """A loopback GitHub API answering the private deployment record reads of one released source."""

    def __init__(self, parent, private):
        base = "/repos/" + REPOSITORY
        self.answers = {
            base + "/deployments?environment=private&per_page=100": [
                {
                    "id": 7,
                    "sha": parent,
                    "creator": {"login": "github-actions[bot]"},
                    "payload": {"private_sha": private, "parent_sha": parent},
                },
            ],
            base + "/deployments/7/statuses?per_page=10": [{"state": "success"}],
            base + f"/compare/{parent}...{parent}?per_page=1&page=2": {"status": "identical"},
            base + f"/contents/private?ref={parent}": {"type": "submodule", "sha": private},
        }
        self.requests = []
        service = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                service.requests.append((self.path, self.headers.get("Authorization")))
                answer = service.answers.get(self.path)
                body = json.dumps(answer).encode()
                self.send_response(200 if answer is not None else 404)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()


class RevisionStep(unittest.TestCase):
    """The action's first step, run as Actions runs it against a real parent commit and loopback deployment records."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.temporary = Path(directory.name)
        self.parent = self.temporary / "parent"
        self.environment = {
            **os.environ,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "synthetic",
            "GIT_AUTHOR_EMAIL": "synthetic@example.org",
            "GIT_COMMITTER_NAME": "synthetic",
            "GIT_COMMITTER_EMAIL": "synthetic@example.org",
        }
        for command in (
            ["git", "init", "-q", str(self.parent)],
            ["git", "-C", str(self.parent), "update-index", "--add", "--cacheinfo", f"160000,{SHA},private"],
            ["git", "-C", str(self.parent), "commit", "-q", "-m", "synthetic"],
        ):
            subprocess.run(command, env=self.environment, check=True, capture_output=True)
        self.head = subprocess.run(
            ["git", "-C", str(self.parent), "rev-parse", "HEAD"],
            env=self.environment,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        # The step's python3 is this interpreter, never another one on PATH.
        self.tools = self.temporary / "bin"
        self.tools.mkdir()
        (self.tools / "python3").write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
        (self.tools / "python3").chmod(0o755)

    def run_step(self, source, revision="", token="", source_sha=None, api=""):
        step = workflow_data(ROOT / ".github/actions/private-catalog/action.yml")["runs"]["steps"][0]
        output = self.temporary / "output"
        output.unlink(missing_ok=True)
        result = subprocess.run(
            ["bash", "-e", "-c", step["run"]],
            cwd=ROOT,
            env={
                **self.environment,
                "PATH": f"{self.tools}{os.pathsep}{os.environ['PATH']}",
                "GITHUB_OUTPUT": str(output),
                "GITHUB_REPOSITORY": REPOSITORY,
                "GITHUB_API_URL": api,
                "PYTHONDONTWRITEBYTECODE": "1",
                "PRIVATE_CATALOG_SOURCE": str(self.parent),
                "PRIVATE_CATALOG_SELECTION": source,
                "PRIVATE_CATALOG_SOURCE_SHA": self.head if source_sha is None else source_sha,
                "PRIVATE_CATALOG_REVISION": revision,
                "GH_TOKEN": token,
            },
            capture_output=True,
            text=True,
            check=False,
        )
        return result.returncode, result.stdout + result.stderr, output.read_text() if output.exists() else ""

    def test_the_gitlink_or_a_recorded_revision_reaches_the_step_output_without_records(self):
        self.assertEqual(self.run_step("gitlink"), (0, "", f"revision={SHA}\n"))
        self.assertEqual(self.run_step("gitlink", RELEASED), (0, "", f"revision={RELEASED}\n"))
        self.assertEqual(self.run_step("released", RELEASED), (0, "", f"revision={RELEASED}\n"))

    def test_released_reads_the_records_with_the_job_token(self):
        with Records(self.head, RELEASED) as records:
            self.assertEqual(
                self.run_step("released", token="synthetic-token", api=records.url),
                (0, "", f"revision={RELEASED}\n"),
            )
        self.assertEqual(
            records.requests[0],
            (f"/repos/{REPOSITORY}/deployments?environment=private&per_page=100", "Bearer synthetic-token"),
        )
        self.assertTrue(all(authorization == "Bearer synthetic-token" for _, authorization in records.requests))

    def test_failures_print_only_a_fixed_code(self):
        with Records(self.head, RELEASED) as records:
            records.answers[f"/repos/{REPOSITORY}/contents/private?ref={self.head}"]["sha"] = SHA
            for arguments, code in (
                ({"source": "released", "token": "synthetic-token"}, "PRIVATE_SOURCE_RECORD_INVALID"),
                ({"source": "released"}, "PRIVATE_SOURCE_INPUT_INVALID"),
                (
                    {"source": "released", "token": "synthetic-token", "source_sha": ""},
                    "PRIVATE_CATALOG_SOURCE_INVALID",
                ),
                (
                    {"source": "released", "token": "synthetic-token", "source_sha": "f" * 40},
                    "PRIVATE_CATALOG_SOURCE_INVALID",
                ),
                ({"source": "synthetic-private-value"}, "PRIVATE_CATALOG_SOURCE_INVALID"),
                ({"source": "gitlink", "revision": "synthetic-private-value"}, "PRIVATE_CATALOG_SOURCE_INVALID"),
            ):
                with self.subTest(code=code, arguments=sorted(arguments)):
                    self.assertEqual(self.run_step(**arguments, api=records.url), (1, code + "\n", ""))
            records.answers.clear()
            self.assertEqual(
                self.run_step("released", token="synthetic-token", api=records.url),
                (1, "PRIVATE_SOURCE_UNAVAILABLE\n", ""),
            )


if __name__ == "__main__":
    unittest.main()
