"""worker_rollback.py: the ledger a release notes before each Worker deploy, and the rollback after a failed check."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import worker_rollback
from worker_rollback import Released, RollbackError, main, note, read_ledger, roll_back_all, serving_version

OLD = "11111111-aaaa-4bbb-8ccc-000000000001"
NEW = "22222222-aaaa-4bbb-8ccc-000000000002"


def status(*versions: tuple[str, int]) -> str:
    """A `wrangler deployments status --json` answer, with the account fields a real one has around the versions."""
    return json.dumps(
        {
            "id": "deployment",
            "author_email": "someone@example.com",
            "versions": [{"version_id": version, "percentage": share} for version, share in versions],
        }
    )


class Cloudflare:
    """A fake `npx wrangler`: each Worker directory serves one version; `rollback` moves it unless refused."""

    def __init__(
        self,
        serving: dict[str, str],
        refuse: Sequence[str] = (),
        stuck: Sequence[str] = (),
        *,
        anywhere: str = "",
        variables: Mapping[str, str] | None = None,
    ) -> None:
        self.serving = dict(serving)
        self.lagging: dict[str, list[str]] = {}  # what a Worker's next status reads answer instead
        self.unreadable = 0  # how many `versions view` calls fail first
        self.variables = {"BUILD_SHA": "a" * 40, **(variables or {})}  # the previous version's
        self.anywhere = anywhere  # the version any other directory serves (`note` reads the current one)
        self.refuse = set(refuse)
        self.stuck = set(stuck)
        self.calls: list[tuple[str, tuple[str, ...]]] = []

    def __call__(self, arguments: Sequence[str], cwd: Path) -> str | None:
        name = cwd.name if cwd.name not in {"worker", "cloudflare", "gateway"} else cwd.parent.name
        self.calls.append((name, tuple(arguments)))
        if arguments[:2] == ["deployments", "status"]:
            if self.lagging.get(name):
                return status((self.lagging[name].pop(0), 100))
            return status((self.serving.get(name, self.anywhere), 100))
        if arguments[:2] == ["versions", "view"]:
            self.unreadable -= 1
            bindings = [{"name": key, "type": "plain_text", "text": value} for key, value in self.variables.items()]
            bindings.append({"name": "KEY", "type": "secret_text"})
            return None if self.unreadable >= 0 else json.dumps({"resources": {"bindings": bindings}})
        if arguments[0] == "rollback":
            if name in self.refuse:
                return None
            if name not in self.stuck:
                self.serving[name] = arguments[1]
            return "Worker Version deployed"
        raise AssertionError(arguments)


class RollbackTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.ledger = Path(self.directory.name) / "released-workers.tsv"
        self.root = Path(self.directory.name) / "source"
        self.waits: list[float] = []

    def noted(self, *released: Released) -> None:
        for entry in released:
            note(self.ledger, entry)

    def roll(self, cloud: Cloudflare, variables: Mapping[str, str] | None = None) -> tuple[list[str], bool]:
        return roll_back_all(self.ledger, self.root, cloud, self.waits.append, variables or {})

    def test_the_serving_version_is_the_one_version_at_full_traffic(self) -> None:
        self.assertEqual(serving_version(status((OLD, 100))), OLD)
        self.assertEqual(serving_version(status((OLD, 90), (NEW, 10))), "")
        self.assertEqual(serving_version(status((OLD, 50))), "")
        self.assertEqual(serving_version(status(("not a version!", 100))), "")
        self.assertEqual(serving_version(None), "")
        self.assertEqual(serving_version("not json"), "")
        self.assertEqual(serving_version("[]"), "")

    def test_a_failed_check_puts_each_noted_worker_back_and_waits_until_it_serves(self) -> None:
        self.noted(Released("watch", "watch/worker", "../wrangler.toml", OLD, migrated=False))
        cloud = Cloudflare({"watch": NEW})
        lines, settled = self.roll(cloud)
        self.assertEqual(lines, [f"WORKER_ROLLED_BACK watch version={OLD}"])
        self.assertTrue(settled)
        rollback = [arguments for _, arguments in cloud.calls if arguments[0] == "rollback"]
        self.assertEqual(
            rollback, [("rollback", OLD, "--message", worker_rollback.MESSAGE, "--config", "../wrangler.toml")]
        )
        self.assertEqual(cloud.serving["watch"], OLD)

    def test_a_rollback_that_never_serves_fails_after_the_waits(self) -> None:
        self.noted(Released("watch", "watch/worker", "../wrangler.toml", OLD, migrated=False))
        lines, settled = self.roll(Cloudflare({"watch": NEW}, stuck=["watch"]))
        self.assertEqual(lines, ["WORKER_ROLLBACK_FAILED watch reason=previous_not_serving"])
        self.assertFalse(settled)
        self.assertEqual(self.waits, list(worker_rollback.WAITS))

    def test_workers_go_back_last_deployed_first_and_stop_at_one_that_stays(self) -> None:
        """Todofy deploys its core, then the gateway that calls it: a gateway that stays new keeps the core new."""
        self.noted(
            Released("todofy-core", "todofy", "wrangler.toml", OLD, migrated=False),
            Released("todofy", "todofy", "gateway/wrangler.toml", OLD, migrated=False),
        )
        cloud = Cloudflare({"todofy": NEW}, refuse=["todofy"])
        lines, settled = self.roll(cloud)
        self.assertEqual(
            lines,
            [
                "WORKER_ROLLBACK_FAILED todofy reason=rollback_refused",
                "WORKER_ROLLBACK_SKIPPED todofy-core reason=later_worker_kept",
            ],
        )
        self.assertFalse(settled)
        self.assertEqual([name for name, arguments in cloud.calls if arguments[0] == "rollback"], ["todofy"])

    def test_a_migrated_database_keeps_its_worker_and_those_before_it_on_the_new_version(self) -> None:
        self.noted(
            Released("links", "links/worker", "../wrangler.toml", OLD, migrated=False),
            Released("tasks", "tasks/worker", "../wrangler.toml", OLD, migrated=True),
        )
        lines, settled = self.roll(Cloudflare({"links": NEW, "tasks": NEW}))
        self.assertEqual(
            lines,
            [
                "WORKER_ROLLBACK_SKIPPED tasks reason=d1_migrated",
                "WORKER_ROLLBACK_SKIPPED links reason=later_worker_kept",
            ],
        )
        self.assertTrue(settled)

    def test_a_worker_whose_deploy_never_went_through_needs_nothing(self) -> None:
        self.noted(
            Released("fleet", "fleet/worker", "../wrangler.toml", OLD, migrated=False),
            Released("tasks", "tasks/worker", "../wrangler.toml", OLD, migrated=True),
        )
        cloud = Cloudflare({"fleet": NEW, "tasks": OLD})
        lines, settled = self.roll(cloud)
        self.assertEqual(
            lines,
            [
                "WORKER_ROLLBACK_SKIPPED tasks reason=already_previous",
                f"WORKER_ROLLED_BACK fleet version={OLD}",
            ],
        )
        self.assertTrue(settled)
        # Only the same answer after every wait says that the deploy never went through.
        self.assertEqual(self.waits, list(worker_rollback.WAITS))

    def test_a_status_read_that_lags_does_not_pass_for_a_deploy_that_never_went_through(self) -> None:
        """Right after a deploy Cloudflare can still answer with the version it served before."""
        for lag in ([OLD], [OLD, OLD, OLD]):
            with self.subTest(lag=lag):
                self.ledger.unlink(missing_ok=True)
                self.waits.clear()
                self.noted(
                    Released("todofy-core", "todofy", "wrangler.toml", OLD, migrated=False),
                    Released("watch", "watch/worker", "../wrangler.toml", OLD, migrated=False),
                )
                cloud = Cloudflare({"todofy": NEW, "watch": NEW})
                cloud.lagging["watch"] = list(lag)
                lines, settled = self.roll(cloud)
                self.assertEqual(
                    lines, [f"WORKER_ROLLED_BACK watch version={OLD}", f"WORKER_ROLLED_BACK todofy-core version={OLD}"]
                )
                self.assertTrue(settled)
                self.assertEqual(cloud.serving, {"todofy": OLD, "watch": OLD})
                self.assertEqual(self.waits, list(worker_rollback.WAITS[: len(lag)]))
        # A lagging answer for a migrated Worker does not let the Workers before it go back.
        self.ledger.unlink()
        self.noted(
            Released("links", "links/worker", "../wrangler.toml", OLD, migrated=False),
            Released("tasks", "tasks/worker", "../wrangler.toml", OLD, migrated=True),
        )
        cloud = Cloudflare({"links": NEW, "tasks": NEW})
        cloud.lagging["tasks"] = [OLD]
        lines, _ = self.roll(cloud)
        self.assertEqual(lines[0], "WORKER_ROLLBACK_SKIPPED tasks reason=d1_migrated")
        self.assertEqual(cloud.serving, {"links": NEW, "tasks": NEW})

    def test_a_rollback_never_ends_a_stop_the_owner_has_set(self) -> None:
        """A version keeps the variables it was deployed with: the one before a pause would run again."""
        soon = (datetime.now(UTC) + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        closed = {"DASHBOARD_PASSKEY_REGISTRATION_UNTIL": "closed", "DASHBOARD_PASSKEY_RECOVERY": ""}
        shut = {"PASSKEY_REGISTRATION_UNTIL": "closed", "PASSKEY_RECOVERY": "off"}
        for directory, now, before, kept in (
            ("todofy", {"TODOFY_PROCESSING_PAUSED": "true"}, {"PROCESSING_PAUSED": "false"}, True),
            ("todofy", {"TODOFY_PROCESSING_PAUSED": "true"}, {"PROCESSING_PAUSED": "true"}, False),
            ("todofy", {"TODOFY_PROCESSING_PAUSED": "false"}, {"PROCESSING_PAUSED": "true"}, False),
            # The gateway has no such switch, and another application's variable is not this Worker's.
            ("todofy", {"TODOFY_PROCESSING_PAUSED": "true"}, {}, False),
            ("mail-hero/cloudflare", {"TODOFY_MAINTENANCE_MODE": "true"}, {"MAINTENANCE_MODE": "false"}, False),
            ("mail-hero/cloudflare", {"MAIL_HERO_MAINTENANCE_MODE": "true"}, {"MAINTENANCE_MODE": "false"}, True),
            ("mailsort/worker", {"MAILSORT_MODE": "shadow"}, {"MODE": "live"}, True),
            ("mailsort/worker", {"MAILSORT_MODE": "shadow"}, {"MODE": "off"}, False),
            ("dashboard/worker", closed, shut, False),
            ("dashboard/worker", closed, {**shut, "PASSKEY_REGISTRATION_UNTIL": "2026-12-01T10:00:00Z"}, False),
            ("dashboard/worker", closed, {**shut, "PASSKEY_REGISTRATION_UNTIL": soon}, True),
            ("dashboard/worker", closed, {**shut, "PASSKEY_RECOVERY": "reset"}, True),
            ("dashboard/worker", {"DASHBOARD_PASSKEY_REGISTRATION_UNTIL": soon}, shut, False),
        ):
            with self.subTest(directory=directory, now=now, before=before):
                self.ledger.unlink(missing_ok=True)
                self.noted(Released("app", directory, "wrangler.toml", OLD, migrated=False))
                name = directory.split("/")[0]
                cloud = Cloudflare({name: NEW}, variables=before)
                lines, settled = self.roll(cloud, now)
                result = (
                    "WORKER_ROLLBACK_SKIPPED app reason=owner_stop" if kept else f"WORKER_ROLLED_BACK app version={OLD}"
                )
                self.assertEqual(lines, [result])
                self.assertTrue(settled)
                self.assertEqual(cloud.serving[name], NEW if kept else OLD)

    def test_a_previous_version_that_cannot_be_read_is_not_put_back_while_a_stop_is_set(self) -> None:
        self.noted(Released("todofy-core", "todofy", "wrangler.toml", OLD, migrated=False))
        paused = {"TODOFY_PROCESSING_PAUSED": "true"}
        cloud = Cloudflare({"todofy": NEW}, variables={"PROCESSING_PAUSED": "true"})
        cloud.unreadable = len(worker_rollback.WAITS) + 1
        lines, settled = self.roll(cloud, paused)
        self.assertEqual(lines, ["WORKER_ROLLBACK_FAILED todofy-core reason=previous_not_readable"])
        self.assertFalse(settled)
        cloud.unreadable = 1
        lines, settled = self.roll(cloud, paused)
        self.assertEqual(lines, [f"WORKER_ROLLED_BACK todofy-core version={OLD}"])
        self.assertTrue(settled)
        # Without a stop nothing is read, so nothing new can hold a rollback.
        cloud = Cloudflare({"todofy": NEW})
        cloud.unreadable = len(worker_rollback.WAITS) + 1
        self.assertTrue(self.roll(cloud, {"TODOFY_PROCESSING_PAUSED": "false"})[1])
        self.assertFalse([arguments for _, arguments in cloud.calls if arguments[0] == "versions"])

    def test_a_first_deploy_or_a_split_deployment_has_nothing_to_go_back_to(self) -> None:
        self.noted(Released("ui", "ui/worker", "../wrangler.toml", "", migrated=False))
        cloud = Cloudflare({"ui": NEW})
        lines, settled = self.roll(cloud)
        self.assertEqual(lines, ["WORKER_ROLLBACK_SKIPPED ui reason=no_previous_version"])
        self.assertTrue(settled)
        self.assertFalse(cloud.calls)

    def test_no_ledger_means_the_release_deployed_nothing(self) -> None:
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = main(["rollback", "--ledger", str(self.ledger), "--root", str(self.root)], Cloudflare({}))
        self.assertEqual(code, 0)
        self.assertIn("WORKER_ROLLBACK_NONE", output.getvalue())

    def test_note_reads_the_serving_version_and_prints_only_codes_and_ids(self) -> None:
        output = io.StringIO()
        cloud = Cloudflare({}, anywhere=OLD)
        arguments = ["note", "--ledger", str(self.ledger), "--worker", "home", "--directory", "dashboard/worker"]
        with contextlib.redirect_stdout(output):
            code = main([*arguments, "--config", "../wrangler.toml", "--migrated", "0"], cloud)
        self.assertEqual(code, 0)
        self.assertEqual(output.getvalue(), f"WORKER_PREVIOUS home version={OLD} migrated=no\n")
        self.assertNotIn("example.com", output.getvalue())
        self.assertEqual(
            read_ledger(self.ledger), [Released("home", "dashboard/worker", "../wrangler.toml", OLD, False)]
        )

    def test_the_command_line_exits_one_when_a_rollback_failed(self) -> None:
        self.noted(Released("watch", "watch/worker", "../wrangler.toml", OLD, migrated=False))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = main(
                ["rollback", "--ledger", str(self.ledger), "--root", str(self.root)],
                Cloudflare({"watch": NEW}, refuse=["watch"]),
            )
        self.assertEqual(code, 1)
        self.assertEqual(output.getvalue(), "WORKER_ROLLBACK_FAILED watch reason=rollback_refused\n")

    def test_malformed_notes_and_ledgers_are_refused(self) -> None:
        for released in (
            Released("Bad Name", "watch/worker", "../wrangler.toml", OLD, migrated=False),
            Released("watch", "../escape", "../wrangler.toml", OLD, migrated=False),
            Released("watch", "watch/worker", "/etc/wrangler.toml", OLD, migrated=False),
            Released("watch", "watch/worker", "../wrangler.toml", "a b", migrated=False),
        ):
            with self.subTest(released=released), self.assertRaises(RollbackError):
                note(self.ledger, released)
        self.assertFalse(self.ledger.exists())
        for text in ("watch\twatch/worker\t../wrangler.toml\t\t2\n", "watch\twatch/worker\n"):
            with self.subTest(text=text):
                self.ledger.write_text(text)
                with self.assertRaises(RollbackError):
                    read_ledger(self.ledger)
        error = io.StringIO()
        with contextlib.redirect_stderr(error):
            code = main(["rollback", "--ledger", str(self.ledger), "--root", str(self.root)], Cloudflare({}))
        self.assertEqual(code, 2)
        self.assertIn("ROLLBACK_LEDGER_INVALID", error.getvalue())


if __name__ == "__main__":
    unittest.main()
