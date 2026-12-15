"""Current-version owner recovery with synthetic ledgers and no system operations."""

import fcntl
import json
import os
import sys
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

from personal_cloud.deployment.store import Store

sys.path.insert(0, str(Path(__file__).absolute().parents[3] / "tools/vps-bootstrap"))
import cluster
import prepare
import recover

import config

ROOT = Path(__file__).absolute().parents[3]

SHA = "a" * 40
IDENTITY = "46969b07-65a4-49a7-b62f-66f4234160ac"
IMAGES = {
    "newsletter": "ghcr.io/ziyixi/todofy-newsletter@sha256:" + "b" * 64,
    "platform": "ghcr.io/ziyixi/todofy-platform@sha256:" + "c" * 64,
}


class CurrentRecovery(unittest.TestCase):
    def test_later_gateway_release_does_not_replace_the_daemon_recovery_identity(self):
        gateway_id = "70fffa4a-129a-4747-bca2-e671831ab30e"
        self.store.create(
            gateway_id,
            {
                "request_id": gateway_id,
                "targets": [
                    {
                        "workload_key": "codex-gateway",
                        "source_sha": "d" * 40,
                        "image_digest": "sha256:" + "e" * 64,
                        "request_id": gateway_id,
                    }
                ],
            },
        )
        self.store.checkpoint(gateway_id, "ready", "done")
        with self.ledger_path():
            accepted = recover.accepted_release(self.public["profile"], self.public)
        self.assertEqual(accepted["identity"], IDENTITY)
        self.assertEqual(self.store.latest().identity, gateway_id)

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.bundle = self.base / "bundle"
        prepare.prepare(ROOT, SHA, IMAGES, self.bundle)
        self.public = config.load_bundle(self.bundle)
        self.ledger = self.base / "releases.sqlite3"
        self.store = Store(self.ledger)
        self.body = {
            "request_id": IDENTITY,
            "targets": [
                {
                    "workload_key": "platform-runtime" if key == "platform" else key,
                    "source_sha": SHA,
                    "image_digest": value.split("@")[1],
                    "request_id": IDENTITY,
                }
                for key, value in IMAGES.items()
            ],
        }
        self.store.create(IDENTITY, self.body)
        self.store.checkpoint(IDENTITY, "ready", "done")
        # The shared host lock in this test's directory, this test's user standing in for root.
        self.lock = self.base.resolve() / "host.lock"
        for name, value in (("HOST_LOCK", self.lock), ("LOCK_UID", os.getuid())):
            self.enterContext(patch.object(recover.host, name, value))
        self.enterContext(patch.object(recover.host.os, "fchown"))
        self.locked: list[bool] = []

    def ledger_path(self):
        """The host's release ledger in this test's directory; every other host path as host.real_path takes it."""
        real = recover.host.real_path

        def path(value: str | Path) -> Path:
            return self.ledger if Path(value).name == "releases.sqlite3" else real(value)

        return patch.object(recover.host, "real_path", side_effect=path)

    def lock_takable(self) -> bool:
        descriptor = os.open(self.lock, os.O_RDONLY)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        finally:
            os.close(descriptor)
        return True

    def test_host_changes_hold_the_host_lock_and_a_busy_host_stops_recovery_first(self):
        commands = []
        with (
            patch.object(recover.os, "geteuid", return_value=0),
            patch.object(recover, "__file__", str(self.bundle / "installer/recover.py")),
            patch.object(recover.host, "bootstrap_completed", return_value=True),
            patch.object(recover, "accepted_release", return_value={"identity": IDENTITY}),
            patch.object(recover, "host_services", side_effect=lambda *_: self.locked.append(self.lock_takable())),
            patch.object(recover.cluster, "kubectl", side_effect=config.BootstrapError("SYNTHETIC_STOP")),
            self.assertRaisesRegex(config.BootstrapError, "SYNTHETIC_STOP"),
        ):
            recover.recover(self.bundle, self.bundle)
        # The lock was created and held while recovery changed the host, and let go after.
        self.assertEqual((self.locked, self.lock.read_bytes(), self.lock.stat().st_mode & 0o777), ([False], b"", 0o644))
        self.assertTrue(self.lock_takable())
        descriptor = os.open(self.lock, os.O_RDONLY)
        self.addCleanup(os.close, descriptor)
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        commands.clear()
        with (
            patch.object(recover.os, "geteuid", return_value=0),
            patch.object(recover, "__file__", str(self.bundle / "installer/recover.py")),
            patch.object(recover.host, "bootstrap_completed", return_value=True),
            patch.object(recover, "accepted_release", return_value={"identity": IDENTITY}),
            patch.object(recover, "host_services") as services,
            patch.object(recover.cluster, "kubectl", side_effect=lambda argv, **_: commands.append(argv)),
            self.assertRaisesRegex(config.BootstrapError, "RECOVERY_HOST_BUSY"),
        ):
            recover.recover(self.bundle, self.bundle)
        services.assert_not_called()
        self.assertEqual(commands, [])

    def test_restore_only_current_daemon_and_control_fields_preserving_private_state(
        self,
    ):
        applied, commands = [], []
        sentinel = self.base / "newsletter-private-state"
        sentinel.write_bytes(b"never inspect or rewrite this")
        before = self.store.latest()

        def kubectl(argv, **options):
            commands.append((argv, options))
            output = b"deployment.apps/platform-runtime\n" if "--ignore-not-found" in argv else b""
            return CompletedProcess(argv, 0, stdout=output, stderr=b"")

        with (
            patch.object(recover.os, "geteuid", return_value=0),
            patch.object(recover, "__file__", str(self.bundle / "installer/recover.py")),
            patch.object(recover.host, "bootstrap_completed", return_value=True),
            self.ledger_path(),
            patch.object(recover, "host_services") as services,
            patch.object(recover.cluster, "kubectl", side_effect=kubectl),
            patch.object(
                recover.cluster,
                "apply",
                side_effect=lambda item: applied.append(deepcopy(item)),
            ),
        ):
            result = recover.recover(self.bundle, self.bundle)
        services.assert_called_once_with(self.bundle, self.bundle)
        self.assertEqual(
            (result["status"], result["release"]),
            ("runtime_restored", "releases/" + IDENTITY),
        )
        self.assertEqual(self.store.latest(), before)
        self.assertEqual(sentinel.read_bytes(), b"never inspect or rewrite this")
        self.assertEqual(
            {(item["kind"], item["metadata"]["name"]) for item in applied},
            {
                ("Deployment", "platform-runtime"),
                ("Service", "platform-runtime"),
                ("ConfigMap", "platform-runtime-config"),
                ("ConfigMap", "platform-release"),
            },
        )
        release = next(x for x in applied if x["metadata"]["name"] == "platform-release")
        self.assertEqual(release["data"]["request_id"], IDENTITY)
        self.assertNotIn("phase", release["data"])
        writes = [(argv, options) for argv, options in commands if "apply" in argv or "patch" in argv]
        self.assertEqual(len(writes), 2)
        self.assertIn("--field-manager=personal-cloud", writes[0][0])
        self.assertNotIn("scale", writes[0][0])
        self.assertEqual(json.loads(writes[1][1]["data"])["data"], {"phase": "activated"})
        self.assertFalse(any("secret" in argv and "apply" in argv for argv, _ in commands))
        # The restored daemon's own Pod reads the API and resolves a public name through CoreDNS.
        probes = [argv[-2:] for argv, _ in commands if "exec" in argv]
        self.assertEqual(
            probes,
            [
                [recover.node_address.PROBE, self.public["profile"]["namespace"]],
                [
                    recover.node_address.LOOKUP,
                    self.public["profile"]["fleet_host"] + ".",
                ],
            ],
        )

    def test_current_bundle_identity_is_checked_before_host_changes(self):
        foreign = {**self.public, "source_sha": "e" * 40}
        with (
            patch.object(recover.os, "geteuid", return_value=0),
            patch.object(recover, "__file__", str(self.bundle / "installer/recover.py")),
            patch.object(recover.host, "bootstrap_completed", return_value=True),
            self.ledger_path(),
            patch.object(recover, "load_bundle", side_effect=[self.public, foreign]),
            patch.object(recover, "host_services") as services,
            patch.object(recover.cluster, "kubectl") as kubectl,
            self.assertRaisesRegex(config.BootstrapError, "RECOVERY_BUNDLE_NOT_CURRENT_ACCEPTED"),
        ):
            recover.recover(self.bundle, self.bundle)
        services.assert_not_called()
        kubectl.assert_not_called()

    def test_empty_ledger_never_becomes_a_fresh_install(self):
        with self.store.transaction() as database:
            database.execute("DELETE FROM releases")
        with (
            self.ledger_path(),
            self.assertRaisesRegex(config.BootstrapError, "RECOVERY_RELEASE_MISSING"),
        ):
            recover.accepted_release(self.public["profile"], self.public)

    def test_ready_and_inflight_activation_are_derived_from_the_ledger(self):
        with self.ledger_path():
            self.assertEqual(
                recover.accepted_release(self.public["profile"], self.public)["activation"],
                "activated",
            )
            self.store.checkpoint(IDENTITY, "verifying", "verify")
            self.assertEqual(
                recover.accepted_release(self.public["profile"], self.public)["activation"],
                "applying",
            )
            self.store.checkpoint(IDENTITY, "held", "resume")
            self.assertEqual(
                recover.accepted_release(self.public["profile"], self.public)["activation"],
                "activated",
            )
            # The host connector's upgrade runs after the release activated (contracts/connector-upgrade-v1).
            self.store.checkpoint(IDENTITY, "verifying", "connector")
            self.assertEqual(
                recover.accepted_release(self.public["profile"], self.public)["activation"],
                "activated",
            )

    def test_missing_runtime_is_recreated_without_scale_or_secret_mutation(self):
        commands = []

        def kubectl(argv, **options):
            commands.append(argv)
            return CompletedProcess(argv, 0, stdout=b"", stderr=b"")

        with (
            patch.object(recover.os, "geteuid", return_value=0),
            patch.object(recover, "__file__", str(self.bundle / "installer/recover.py")),
            patch.object(recover.host, "bootstrap_completed", return_value=True),
            self.ledger_path(),
            patch.object(recover, "host_services"),
            patch.object(recover.cluster, "kubectl", side_effect=kubectl),
            patch.object(recover.cluster, "apply") as apply,
        ):
            recover.recover(self.bundle, self.bundle)
        self.assertEqual(apply.call_count, 4)
        self.assertFalse(any("patch" in argv or "scale" in argv for argv in commands))

    def test_ab_host_is_the_one_with_the_install_s_active_slot_marker(self):
        # Resolved: host.real_path refuses a temporary directory reached through a symlink.
        base = self.base.resolve()
        marker = base / "active-slot"
        with patch.object(recover.connector_health, "ACTIVE_SLOT_FILE", marker):
            self.assertIsNone(recover.active_slot())
            for value in ("a\n", "b\n"):
                marker.write_text(value)
                self.assertEqual(recover.active_slot(), value.strip())
            for value in ("../etc\n", "", "a" * 64):
                marker.write_text(value)
                with self.assertRaisesRegex(config.BootstrapError, "RECOVERY_CONNECTOR_SLOT_INVALID"):
                    recover.active_slot()
            marker.unlink()
            marker.mkdir()
            with self.assertRaisesRegex(config.BootstrapError, "RECOVERY_CONNECTOR_SLOT_INVALID"):
                recover.active_slot()
            marker.rmdir()
            marker.symlink_to(base / "elsewhere")
            with self.assertRaisesRegex(config.BootstrapError, "HOST_SYMLINK_REFUSED"):
                recover.active_slot()

    def test_pre_ab_host_restarts_its_one_connector_unit_as_before(self):
        with (
            patch.object(recover, "command") as command,
            patch.object(recover.host, "real_path") as real_path,
        ):
            recover.start_connector(None)
        self.assertEqual(
            [entry.args[0] for entry in command.call_args_list],
            [
                ["systemctl", "enable", "cloudflared-platform.service"],
                ["systemctl", "restart", "cloudflared-platform.service"],
            ],
        )
        real_path.assert_not_called()

    def test_ab_host_runs_only_the_active_slot_and_retires_a_legacy_unit(self):
        base = self.base.resolve()
        legacy = base / "cloudflared-platform.service"
        for present in (False, True):
            if present:
                legacy.write_text("[Unit]\n")
            with (
                self.subTest(legacy_unit=present),
                patch.object(recover, "SYSTEMD", base),
                patch.object(recover, "command") as command,
            ):
                recover.start_connector("b")
            calls = [entry.args[0] for entry in command.call_args_list]
            self.assertEqual(
                calls[:3],
                [
                    ["systemctl", "enable", "cloudflared-platform@b.service"],
                    ["systemctl", "restart", "cloudflared-platform@b.service"],
                    ["systemctl", "enable", "--now", "cloudflared-platform-upgrade.path"],
                ],
            )
            # Stopped only after the slot runs, and never enabled, restarted or started.
            self.assertEqual(calls[3:], [["systemctl", "disable", "--now", "cloudflared-platform.service"]] * present)
            self.assertFalse(any("@a" in " ".join(argv) for argv in calls))

    def test_a_slot_unit_is_accepted_only_once_the_host_runs_this_bundle_s_rendering(self):
        systemd = self.base.resolve() / "systemd"
        systemd.mkdir()
        connector = str(recover.binaries.CONNECTOR)
        with patch.object(recover, "SYSTEMD", systemd):
            for name in cluster.SLOT_UNITS:
                with self.subTest(unit=name):
                    self.assertFalse(recover.converged_slot_unit(self.bundle, name))
                    (systemd / name).write_text("# an earlier rendering\n")
                    self.assertFalse(recover.converged_slot_unit(self.bundle, name))
                    (systemd / name).write_bytes(cluster.unit_text(self.bundle, name, connector))
                    self.assertTrue(recover.converged_slot_unit(self.bundle, name))
            # Never a unit outside the slots, whatever the host holds.
            (systemd / "k3s.service").write_bytes(cluster.unit_text(self.bundle, "k3s.service", connector))
            self.assertFalse(recover.converged_slot_unit(self.bundle, "k3s.service"))

    def test_host_version_and_template_changes_require_review(self):
        other = self.base / "other"
        prepare.prepare(ROOT, SHA, IMAGES, other)
        versions = config.read_json(other / "versions.json")
        versions["k3s"]["version"] = "v1.33.1+k3s1"
        (other / "versions.json").write_text(json.dumps(versions))
        with (
            patch.object(recover.host, "write_file") as write,
            patch.object(recover, "command") as command,
            # No converge marker: resolved, since host.real_path refuses a path reached through a symlink.
            patch.object(recover, "CONVERGE_MARKER", self.base.resolve() / "personal-cloud-converge.json"),
            self.assertRaisesRegex(config.BootstrapError, "RECOVERY_HOST_VERSION_REVIEW_REQUIRED"),
        ):
            recover.host_services(self.bundle, other)
        write.assert_not_called()
        command.assert_not_called()


class ConvergeMarker(unittest.TestCase):
    """The converge marker: its builds (converge_record) and, from a sequenced bundle on, its point (converge_point)."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.marker = Path(temporary.name).resolve() / "personal-cloud-converge.json"
        patcher = patch.object(recover, "CONVERGE_MARKER", self.marker)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.builds = {"schema_version": 1, "bundle_sha256": "d" * 64, "k3s": "e" * 64, "cloudflared": "f" * 64}
        self.point = {"epoch": 1, "sequence": 4242, "source_sha": "9" * 40}

    def written(self, value: object) -> None:
        self.marker.write_text(json.dumps(value))
        self.marker.chmod(0o600)

    def root_owned(self):
        original = Path.stat

        def stat(path, *, follow_symlinks=True):
            values = list(original(path, follow_symlinks=follow_symlinks))
            values[4] = 0
            return os.stat_result(values)

        return patch.object(Path, "stat", stat)

    def test_the_point_is_no_build_and_reads_back_as_written(self):
        with self.root_owned():
            self.assertEqual((recover.converge_record(), recover.converge_point()), ({}, None))
            self.written(self.builds)
            self.assertEqual(recover.converge_point(), None)
            self.written({**self.builds, **self.point})
            self.assertEqual(
                recover.converge_record(), {key: self.builds[key] for key in self.builds if key != "schema_version"}
            )
            self.assertEqual(recover.converge_point(), self.point)

    def test_a_point_that_is_not_all_three_valid_keys_is_refused(self):
        for name, point in (
            ("partial", {"epoch": 1, "sequence": 4242}),
            ("zero_sequence", {**self.point, "sequence": 0}),
            ("boolean_epoch", {**self.point, "epoch": True}),
            ("string_sequence", {**self.point, "sequence": "4242"}),
            ("over_safe_integer", {**self.point, "sequence": 2**53}),
            ("uppercase_commit", {**self.point, "source_sha": "A" * 40}),
            ("short_commit", {**self.point, "source_sha": "9" * 39}),
        ):
            with self.subTest(name), self.root_owned():
                self.written({**self.builds, **point})
                for read in (recover.converge_record, recover.converge_point):
                    with self.assertRaisesRegex(config.BootstrapError, "CONVERGE_MARKER_INVALID"):
                        read()
