"""The shared release (release.py) on every application of this repository, with a stand-in for each program it starts:
what runs, in which order and directory, and which credentials each command holds."""

import contextlib
import functools
import io
import json
import os
import sys
import tempfile
import tomllib
import unittest
from dataclasses import dataclass, replace
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import release
import release_unit
import worker_release
import worker_rollback
from api import ReleaseError

ROOT = Path(__file__).absolute().parents[3]
SHA = "a" * 40
PREVIOUS = "11111111-aaaa-4bbb-8ccc-000000000001"
TOKEN = "CLOUDFLARE_API_TOKEN"
APPS = sorted(
    path.parent.name
    for path in ROOT.glob("*/app.toml")
    if "workers" in tomllib.loads(path.read_text()) and path.parent.name != "website"
)
# What each command is, by words that only it has; the first match counts.
KINDS = {
    "secrets": ("deploy-vars.mjs secrets",),
    "dry-run": ("deploy", "--dry-run"),
    "guard": ("tools/cf-guard/cf-guard.mjs",),
    "migrate": ("d1", "migrations", "apply"),
    "pending": ("d1", "migrations", "list"),
    "status": ("deployments", "status"),
    "version": ("versions", "view"),
    "retire": ("wrangler secret bulk",),
    "deploy": ("wrangler", "deploy"),
    "access": ("tools/deploy-probes/access.sh",),
    "check": ("deploy/check",),
}


@dataclass
class Call:
    kind: str
    command: list[str]
    directory: str
    environment: dict[str, str]


class Production:
    """Stands in for `subprocess.run`: records each command and answers as production would after a good release."""

    def __init__(self, fail="", build=SHA, migrations="No migrations to apply!\n", pending="No migrations to apply!\n"):
        self.fail, self.build, self.migrations, self.pending = fail, build, migrations, pending
        self.calls = []

    def __call__(self, command, *, cwd, env=None, **_):
        line = " ".join(command)
        kind = next(kind for kind, words in KINDS.items() if all(word in line for word in words))
        self.calls.append(Call(kind, list(command), Path(cwd).relative_to(ROOT).as_posix(), dict(env or os.environ)))
        answers = {
            "migrate": self.migrations,
            "pending": self.pending,
            "status": json.dumps({"versions": [{"version_id": PREVIOUS, "percentage": 100}]}),
            "version": json.dumps(
                {"resources": {"bindings": [{"name": "BUILD_SHA", "type": "plain_text", "text": self.build}]}}
            ),
        }
        return Finished(1 if kind == self.fail else 0, answers.get(kind, ""))

    def kinds(self):
        return [call.kind for call in self.calls]

    def of(self, *kinds):
        return [call for call in self.calls if call.kind in kinds]


@dataclass
class Finished:
    returncode: int
    stdout: str


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.scratch = Path(directory.name)
        self.names = release_unit.github_secret_names(ROOT)
        # Every secret of the repository is there, so a command that holds one it does not need is seen.
        self.environment = {
            "RUNNER_TEMP": str(self.scratch),
            "BUILD_SOURCE_SHA": SHA,
            TOKEN: "S:token",
            **{name: f"S:{name}" for name in self.names},
        }

    def step(self, step, app, production, **environment):
        """One step of the workflow on `app`: its exit code and its log."""
        log = io.StringIO()
        arguments = [step, "--app", app, "--source-root", str(ROOT)]
        with (
            patch.dict(os.environ, self.environment | environment, clear=True),
            patch("subprocess.run", production),
            patch.object(release, "verify_build", functools.partial(worker_release.verify_build, waits=())),
            contextlib.redirect_stdout(log),
        ):
            code = release.main(arguments)
        return code, log.getvalue()

    def held(self, call):
        """The secrets a command holds, by name."""
        return {name: value for name, value in call.environment.items() if name in self.names or name == TOKEN}

    def ledger(self):
        return worker_rollback.read_ledger(self.scratch / "released-workers.tsv")

    def test_every_secrets_file_is_written_first_from_only_the_secrets_its_wrapper_names(self):
        for app in APPS:
            production = Production()
            with self.subTest(app=app):
                self.assertEqual(self.step("secrets", app, production)[0], 0)
                units = release_unit.workers(ROOT, app)
                self.assertEqual([call.kind for call in production.calls], ["secrets"] * len(units))
                for worker, call in zip(units, production.calls, strict=True):
                    self.assertEqual(call.directory, f"{worker.directory}/worker")
                    self.assertEqual(call.command[-1], str(self.scratch / f"{worker.name}-secrets.json"))
                    self.assertTrue((ROOT / call.directory / call.command[1]).resolve().is_file())
                    given = {name: f"S:{secret}" for name, secret in worker.inputs.items()}
                    self.assertEqual({name: call.environment[name] for name in given}, given)
                    self.assertLessEqual(set(self.held(call)), set(given))

    def test_nothing_changes_before_every_worker_was_validated_and_each_change_is_noted_and_read_back(self):
        for app in APPS:
            production = Production()
            with self.subTest(app=app):
                (self.scratch / "released-workers.tsv").unlink(missing_ok=True)
                self.assertEqual(self.step("deploy", app, production)[0], 0)
                units = release_unit.workers(ROOT, app)
                expected = ["dry-run", "guard"] * len(units)
                for worker in units:
                    expected += [*(["migrate"] if worker.d1 else []), "status", "deploy"]
                    expected += [*(["retire"] if worker.name in release.RETIRED_SECRETS else []), "status", "version"]
                    expected += ["pending"] if worker.d1 else []
                self.assertEqual(production.kinds(), expected)
                self.assertEqual(
                    self.ledger(),
                    [
                        worker_rollback.Released(
                            worker.name, f"{worker.directory}/worker", release.CONFIG, PREVIOUS, migrated=False
                        )
                        for worker in units
                    ],
                )

    def test_a_deploy_goes_through_the_wrapper_with_the_built_bundle_and_the_secrets_file_it_was_checked_with(self):
        for app in APPS:
            production = Production()
            with self.subTest(app=app):
                self.step("deploy", app, production)
                units = release_unit.workers(ROOT, app)
                pairs = zip(units, production.of("dry-run"), production.of("deploy"), strict=True)
                for worker, dry_run, deploy in pairs:
                    bundle = ROOT / worker.directory / ".compiled/worker/index.js"
                    wrapped = ["node", "../deploy/deploy-vars.mjs", "exec", "--", "npx", "--no-install", "wrangler"]
                    secrets = ["--secrets-file", str(self.scratch / f"{worker.name}-secrets.json")]
                    command = [*wrapped, "deploy", str(bundle), "--no-bundle", "--config", "../wrangler.toml", *secrets]
                    self.assertEqual([part for part in dry_run.command if part != "--dry-run"], command)
                    # An asset upload session that never opened is tried again; only a Worker with assets opens one.
                    helper = ["bash", str(ROOT / "tools/cloud-release/assets-session-retry.sh")]
                    self.assertEqual(deploy.command, [*(helper if worker.assets else []), *command])
                    self.assertEqual(deploy.directory, f"{worker.directory}/worker")

    def test_only_what_reads_or_changes_production_holds_the_deploy_token(self):
        for app in APPS:
            production = Production()
            with self.subTest(app=app):
                self.step("deploy", app, production)
                self.step("check", app, production)
                for call in production.calls:
                    token = {} if call.kind in {"dry-run", "access", "check"} else {TOKEN: "S:token"}
                    # The note's read is worker_rollback's own command, which inherits the step's environment; the
                    # workflow gives the step no other secret (test_worker_release_workflow.py).
                    if call.kind != "status":
                        self.assertEqual(self.held(call), token, call.command)

    def test_a_worker_ships_after_the_one_it_binds(self):
        self.assertEqual([worker.name for worker in release_unit.workers(ROOT, "todofy")], ["todofy-core", "todofy"])

    def test_a_release_deletes_the_retired_secrets_of_its_own_worker_by_name_before_it_reads_back(self):
        retired = {"todofy-core": ("OLD_KEY", "OLDER_KEY"), "links": ("OTHER_KEY",)}
        with patch.dict(release.RETIRED_SECRETS, retired, clear=True):
            for fail, said in (("", "The Worker todofy-core holds none of: OLD_KEY OLDER_KEY\n"), ("retire", "KEPT")):
                production = Production(fail=fail)
                with self.subTest(fail=fail):
                    code, log = self.step("deploy", "todofy", production)
                    # Nothing reads them: a refused call is a warning, and the release goes on.
                    self.assertEqual(code, 0)
                    self.assertIn(said, log)
                    self.assertEqual("::warning::RETIRED_SECRETS_KEPT todofy-core\n" in log, fail == "retire")
                    [call] = production.of("retire")
                    listing = self.scratch / "todofy-core-retired.json"
                    self.assertEqual(json.loads(listing.read_text()), {"OLD_KEY": None, "OLDER_KEY": None})
                    self.assertEqual(call.command[3:], ["secret", "bulk", str(listing), "--config", release.CONFIG])
                    self.assertEqual((call.directory, self.held(call)), ("todofy/worker", {TOKEN: "S:token"}))
                    kinds = production.kinds()
                    self.assertEqual(kinds[kinds.index("retire") - 1 :][:3], ["deploy", "retire", "status"])

    def test_a_refused_bundle_or_hostname_stops_the_release_before_any_change(self):
        for fail in ("dry-run", "guard"):
            production = Production(fail=fail)
            with self.subTest(fail=fail):
                code, log = self.step("deploy", "todofy", production)
                self.assertEqual(code, 1)
                self.assertIn("::error::todofy deploy: exit code 1", log)
                self.assertLessEqual(set(production.kinds()), {"dry-run", "guard"})
                self.assertEqual(self.ledger(), [])

    def test_the_hostname_changes_an_application_declares_reach_its_guard_only(self):
        [links] = release_unit.workers(ROOT, "links")
        moved = replace(links, remove_hosts=("old.example",), take_hosts=("worker:new.example", "dns:x.example"))
        production = Production()
        with patch.object(release, "workers", return_value=[moved]):
            self.step("deploy", "links", production)
        allowed = {
            "CF_GUARD_ALLOW_REMOVE": "old.example",
            "CF_GUARD_ALLOW_CONFLICT": "worker:new.example dns:x.example",
        }
        for call in production.calls:
            given = {name: value for name, value in call.environment.items() if name.startswith("CF_GUARD_")}
            self.assertEqual(given, allowed if call.kind == "guard" else {})

    def test_an_applied_migration_is_noted_so_that_no_rollback_meets_the_new_schema(self):
        production = Production(migrations="Migrations to be applied: 0002_more.sql\n")
        code, log = self.step("deploy", "links", production)
        self.assertEqual(code, 0)
        self.assertIn(f"WORKER_PREVIOUS links version={PREVIOUS} migrated=yes", log)
        self.assertTrue(self.ledger()[0].migrated)

    def test_a_failed_migration_deploys_nothing(self):
        production = Production(fail="migrate")
        self.assertEqual(self.step("deploy", "links", production)[0], 1)
        self.assertEqual(production.of("deploy"), [])
        self.assertEqual(self.ledger(), [])

    def test_a_worker_that_does_not_run_this_source_fails_the_release_and_stops_the_next_one(self):
        for production, reason in (
            (Production(build="c" * 40), "WORKER_NOT_BUILT_FROM_SOURCE"),
            (Production(pending="Migrations to be applied: 0002_more.sql\n"), "D1 migrations are still pending"),
        ):
            (self.scratch / "released-workers.tsv").unlink(missing_ok=True)
            with self.subTest(reason=reason):
                code, log = self.step("deploy", "todofy", production)
                self.assertEqual(code, 1)
                self.assertIn(reason, log)
                self.assertEqual(len(production.of("deploy")), 1)
                # Noted before its deploy, so the workflow's rollback finds it.
                self.assertEqual([released.worker for released in self.ledger()], ["todofy-core"])

    def test_a_release_without_a_token_starts_nothing(self):
        production = Production()
        code, log = self.step("deploy", "links", production, **{TOKEN: ""})
        self.assertEqual((code, production.calls), (1, []))
        self.assertIn(f"{TOKEN} is empty", log)

    def test_the_public_address_is_checked_with_the_workers_own_variables(self):
        for app in APPS:
            production = Production()
            with self.subTest(app=app):
                self.assertEqual(self.step("check", app, production)[0], 0)
                expected = []
                for worker in release_unit.workers(ROOT, app):
                    if worker.access_paths:
                        expected.append(("access", [str(ROOT / release.PROBE), *worker.access_paths], worker))
                    if worker.check:
                        expected.append(("check", [worker.check], worker))
                self.assertEqual(
                    [(call.kind, call.command[1:], call.directory) for call in production.calls],
                    [(kind, arguments, worker.directory) for kind, arguments, worker in expected],
                )
                for call, (_, _, worker) in zip(production.calls, expected, strict=True):
                    self.assertLessEqual(worker.variables.items(), call.environment.items())

    def test_a_failed_check_fails_the_step(self):
        for fail in ("access", "check"):
            with self.subTest(fail=fail):
                self.assertEqual(self.step("check", "links", Production(fail=fail))[0], 1)

    def test_the_plan_names_the_address_and_only_the_workers_packages(self):
        output = self.scratch / "output"
        packages = {"todofy/worker": "@ziyixi/core", "todofy/gateway/worker": "@ziyixi/gateway"}
        real = Path.read_text

        def read(path, *arguments, **keywords):
            package = path.parent.relative_to(ROOT).as_posix() if path.name == "package.json" else ""
            return json.dumps({"name": packages[package]}) if package else real(path, *arguments, **keywords)

        with patch.object(Path, "read_text", read):
            self.assertEqual(self.step("plan", "todofy", Production(), GITHUB_OUTPUT=str(output))[0], 0)
        values = dict(line.split("=", 1) for line in output.read_text().splitlines())
        gateway = release_unit.workers(ROOT, "todofy")[1]
        self.assertEqual(
            values,
            {
                "url": f"https://{gateway.host}",
                "host": gateway.host,
                "account": gateway.config["account_id"],
                "filters": "@ziyixi/core... @ziyixi/gateway...",
            },
        )

    def test_a_failure_never_repeats_what_a_command_printed(self):
        """Wrangler's answers name the token's account; the read-backs drop its diagnostics too."""
        captured = []

        def run(command, *, stderr=None, **_):
            captured.append((command, stderr))
            return Finished(1, "account 0123")

        with patch("subprocess.run", run):
            for quiet in (True, False):
                with self.assertRaisesRegex(ReleaseError, "^exit code 1$"):
                    release.output(["x"], ROOT, {}, quiet=quiet)
        self.assertEqual([stderr for _, stderr in captured], [release.subprocess.DEVNULL, None])


if __name__ == "__main__":
    unittest.main()
