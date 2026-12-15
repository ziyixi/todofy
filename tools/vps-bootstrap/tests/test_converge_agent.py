"""Converge putting the host agent in place (contracts/host-converge-v1 "Files"), on test_converge's synthetic host."""

import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import binaries
import bundle_agent
import cluster
import converge
import converge_agent
import observer_policy
import recover
import test_converge
from test_converge import NEW_CONNECTOR, NEW_K3S, ROOT, SEQUENCE, SHA, pinned_bundle

import config

CONTRACT = ROOT / "contracts/host-converge-v1"
AGENT_UNITS = ("host-converge.path", "host-converge.service", "host-converge-recover.service")
OTHER_AGENT = b"synthetic host agent, another build\n"


def digest(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


class AgentPaths(unittest.TestCase):
    """The paths and owners converge writes, as the contract and the agent's own Paths name them."""

    def test_the_agent_files_and_directories_are_the_contracts(self):
        self.assertEqual(
            [str(path) for path in converge_agent.AGENT_FILES],
            [
                "/usr/local/libexec/personal-cloud/host-agent",
                "/usr/local/libexec/personal-cloud/host-agent-policy.json",
                "/etc/systemd/system/host-converge.path",
                "/etc/systemd/system/host-converge.service",
                "/etc/systemd/system/host-converge-recover.service",
                "/var/lib/personal-cloud/host-converge/state/installed.json",
            ],
        )
        self.assertEqual(
            [(str(path), uid, gid, oct(mode)) for path, uid, gid, mode in converge_agent.LAYOUT],
            [
                ("/var/lib/personal-cloud/host-converge", 0, 0, "0o755"),
                ("/var/lib/personal-cloud/host-converge/state", 0, 0, "0o700"),
                ("/var/lib/personal-cloud/host-converge/request", 10001, 10001, "0o700"),
                ("/var/lib/personal-cloud/host-converge/status", 0, 10001, "0o750"),
            ],
        )
        self.assertEqual(str(converge_agent.armed_path()), "/var/lib/personal-cloud/host-converge/state/armed.json")
        self.assertEqual(str(converge_agent.marker_path()), "/var/lib/personal-cloud/host-converge/status/protocol")

    def test_every_path_converge_writes_is_writable_in_the_agents_sandbox(self):
        unit = (ROOT / "tools/vps-bootstrap/host-agent/units/host-converge.service").read_text()
        writable = [
            Path(item.removeprefix("-"))
            for line in unit.splitlines()
            if line.startswith("ReadWritePaths=")
            for item in line.removeprefix("ReadWritePaths=").split()
        ]
        written = [
            *converge_agent.AGENT_FILES,
            *(path for path, *_ in converge_agent.LAYOUT),
            converge.STATE,
            recover.CONVERGE_MARKER,
            binaries.CONNECTOR,
            cluster.BINARY,
            cluster.UPGRADE_CONTROL,
            observer_policy.DESTINATION,
            *(cluster.SYSTEMD / name for name in cluster.SLOT_UNITS),
            converge.single_unit_path(),
        ]
        for path in written:
            with self.subTest(path=str(path)):
                self.assertTrue(any(path == root or root in path.parents for root in writable), path)

    def test_the_bundled_policy_and_sequence_are_read_as_the_agent_reads_them(self):
        with tempfile.TemporaryDirectory() as temporary:
            bundle = pinned_bundle(Path(temporary).resolve() / "bundle", NEW_K3S, NEW_CONNECTOR)
            agent = converge_agent.bundled(bundle, config.load_bundle(bundle))
        self.assertEqual((agent.epoch, agent.sequence, agent.source_sha), (1, SEQUENCE, SHA))
        self.assertEqual((agent.kind, agent.policy_epoch, agent.repository_id), ("production", 1, "123456789"))
        self.assertEqual(set(agent.digests), set(converge_agent.COMPONENTS))
        # installed.json as the arm writes it: the contract's keys, in its canonical bytes.
        contract = json.loads((CONTRACT / "fixtures/installed.json").read_text())
        self.assertEqual(set(agent.record()), set(contract))
        self.assertEqual(set(agent.record()["files"]), set(contract["files"]))
        self.assertEqual(agent.marker(), {"epoch": 1, "sequence": SEQUENCE, "source_sha": SHA})


class Selftest(unittest.TestCase):
    """The selftest gate, run for real: a script stands in for the agent."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.policy = self.base / "policy.json"
        self.policy.write_bytes(b"{}")

    def script(self, line: bytes, status: int = 0) -> Path:
        path = self.base / "host-agent"
        path.write_bytes(b"#!/bin/sh\nprintf '%s\\n' '" + line + b"'\nexit " + str(status).encode() + b"\n")
        path.chmod(0o755)
        return path

    def test_only_selftest_ok_for_this_protocol_with_status_zero_passes(self):
        ok = b'{"code":"SELFTEST_OK","protocol":"host-converge-v1","revision":1}'
        converge_agent.selftest(self.script(ok), self.policy)
        for line, status in (
            (ok, 1),
            (b'{"code":"SELFTEST_POLICY_INVALID","protocol":"host-converge-v1","revision":1}', 0),
            (b'{"code":"SELFTEST_OK","protocol":"host-converge-v2","revision":1}', 0),
            (b"SELFTEST_OK", 0),
            (b"[]", 0),
        ):
            with (
                self.subTest(line=line, status=status),
                self.assertRaisesRegex(config.BootstrapError, "CONVERGE_AGENT_SELFTEST_FAILED"),
            ):
                converge_agent.selftest(self.script(line, status), self.policy)
        with self.assertRaisesRegex(config.BootstrapError, "CONVERGE_AGENT_SELFTEST_FAILED"):
            converge_agent.selftest(self.base / "missing", self.policy)


class AgentConverge(test_converge.Harness):
    def setUp(self):
        super().setUp()
        self.agent_installed = False

    def agent_calls(self) -> list[tuple[str, ...]]:
        return [call for call in self.fake.calls if any(unit in call for unit in AGENT_UNITS)]

    def converged_ab_host(self) -> None:
        """A host a fresh install laid out on the bundle's pins: only the agent may differ."""
        self.ab_host()

    def reset(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)
        self.bundle = pinned_bundle(self.base / ("bundle-" + os.urandom(4).hex()), NEW_K3S, NEW_CONNECTOR)

    def rolled_back(self, original: tuple[dict, dict]) -> tuple[dict, dict]:
        """What a run that rolled back leaves: the host as it was, but for the host-converge parent if the run made it,
        which stays empty and root's 0755 as kubelet would make it (converge.restore: the release daemon's pod may have
        mounted it meanwhile), with the directory above it."""
        files = dict(original[0])
        for path in (converge_agent.CONTROL.parent, converge_agent.CONTROL):
            files.setdefault(str(path.relative_to(self.root)), (None, 0o755))
        return files, original[1]

    def refused(self, code: str) -> None:
        self.fake.calls.clear()
        original = self.fingerprint()
        with self.environment(), self.assertRaisesRegex(converge.BootstrapError, code):
            converge.converge(self.installed, self.bundle)
        self.assertEqual(self.fingerprint(), original)
        self.assertEqual(self.fake.mutations(), [])

    def assert_agent(self, bundle: Path) -> None:
        """The host has `bundle`'s agent: each file with its mode, the directories with theirs and the record."""
        for name, (source, _, mode) in converge_agent.COMPONENTS.items():
            path = converge_agent.destination(name)
            self.assertEqual(path.read_bytes(), (bundle / source).read_bytes(), name)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode, name)
        for path, _, _, mode in converge_agent.layout():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode, path)
        agent = converge_agent.bundled(bundle, converge.load_bundle(bundle))
        record = converge_agent.installed_path()
        self.assertEqual(record.read_bytes(), bundle_agent.encode(agent.record()))
        self.assertEqual(stat.S_IMODE(record.stat().st_mode), 0o600)

    # Installing -------------------------------------------------------------------------------------------------------

    def test_a_host_without_the_agent_gets_it_and_no_unit_is_enabled_or_started(self):
        self.converged_ab_host()
        with self.environment():
            self.assertFalse(converge.survey(converge.prepared(self.installed, self.bundle, 1)).converged())
        result = self.run_converge()
        self.assertEqual(
            {key: result[key] for key in ("status", "slot", "connector", "k3s", "agent")},
            {"status": "converged", "slot": "a", "connector": "current", "k3s": "current", "agent": "replaced"},
        )
        self.assert_agent(self.bundle)
        # Only the arm enables the agent's units: converge reloads systemd for their files and nothing more.
        self.assertEqual(self.agent_calls(), [])
        self.assertIn("daemon-reload", [call[0] for call in self.fake.calls])
        # The new build answered selftest beside its path before it replaced it, then again where it is.
        agent = converge_agent.destination("agent")
        (staged, build), (installed, again) = self.selftests
        self.assertEqual((build, again), (test_converge.AGENT, test_converge.AGENT))
        self.assertEqual((Path(staged).parent, installed), (agent.parent, str(agent)))
        self.assertNotEqual(staged, str(agent))
        self.assertFalse(Path(staged).exists())
        # The converge marker names the bundle's point; the next run has nothing to do.
        marker = json.loads(recover.CONVERGE_MARKER.read_text())
        self.assertEqual((marker["epoch"], marker["sequence"], marker["source_sha"]), (1, SEQUENCE, SHA))
        self.assertEqual(self.run_converge()["status"], "already_converged")

    def test_a_failing_run_takes_the_agent_and_its_directories_away_again(self):
        self.pre_ab_host()
        original = self.fingerprint()
        self.health = {"a": [False]}
        with self.environment(), self.assertRaises(converge.Undone) as raised:
            converge.converge(self.installed, self.bundle)
        self.assertEqual((str(raised.exception), raised.exception.remaining), ("CONVERGE_SLOT_READY_NOT_200", []))
        # Only the host-converge parent stays: the release daemon's pod may have mounted it during the run, and a
        # removed one would leave that pod a detached directory.
        self.assertEqual(self.fingerprint(), self.rolled_back(original))
        self.assertEqual(sorted(converge_agent.CONTROL.iterdir()), [])

    def test_a_run_cut_off_and_rolled_back_keeps_the_parent_it_made(self):
        self.pre_ab_host()
        original = self.fingerprint()
        self.health = {"a": [False]}
        with (
            self.environment(),
            patch.object(converge, "restore", side_effect=KeyboardInterrupt),
            self.assertRaises(KeyboardInterrupt),
        ):
            converge.converge(self.installed, self.bundle)
        self.assertTrue(converge.STATE.exists())
        with self.environment():
            self.assertEqual(converge.rollback()["status"], "rolled_back")
        self.assertEqual(self.fingerprint(), self.rolled_back(original))

    # A release daemon that started first ----------------------------------------------------------------------------

    def kubelet_parent(self) -> None:
        """The directory kubelet creates for the release daemon's hostPath on a host the converge has not reached:
        the parent alone, root's 0755 (platform/k3s/newsletter/platform-runtime.yaml)."""
        converge_agent.CONTROL.mkdir(parents=True)
        converge_agent.CONTROL.chmod(0o755)

    def test_a_parent_kubelet_created_is_the_layout_s_and_the_converge_adds_the_rest(self):
        self.converged_ab_host()
        self.kubelet_parent()
        result = self.run_converge()
        self.assertEqual((result["status"], result["agent"]), ("converged", "replaced"))
        self.assert_agent(self.bundle)

    def test_a_failing_run_keeps_the_parent_kubelet_created_and_takes_the_rest_away(self):
        self.pre_ab_host()
        self.kubelet_parent()
        original = self.fingerprint()
        self.health = {"a": [False]}
        with self.environment(), self.assertRaises(converge.Undone):
            converge.converge(self.installed, self.bundle)
        self.assertEqual(self.fingerprint(), original)
        self.assertEqual(sorted(converge_agent.CONTROL.iterdir()), [])
        self.assertEqual(stat.S_IMODE(converge_agent.CONTROL.stat().st_mode), 0o755)

    def test_a_child_kubelet_created_stops_for_review(self):
        self.converged_ab_host()
        self.kubelet_parent()
        (converge_agent.CONTROL / "request").mkdir()
        (converge_agent.CONTROL / "request").chmod(0o755)
        self.refused("CONVERGE_HOST_CONVERGE_LAYOUT_INVALID")

    def test_a_new_build_that_fails_its_selftest_never_replaces_the_agent(self):
        self.pre_ab_host()
        original = self.fingerprint()
        self.failing_agents.add(test_converge.AGENT)
        with self.environment(), self.assertRaises(converge.Undone) as raised:
            converge.converge(self.installed, self.bundle)
        self.assertEqual((str(raised.exception), raised.exception.remaining), ("CONVERGE_AGENT_SELFTEST_FAILED", []))
        self.assertEqual(self.fingerprint(), self.rolled_back(original))
        # It failed beside its path, before the connector or K3s moved.
        self.assertEqual(len(self.selftests), 1)
        self.assertNotIn(("restart", "k3s.service"), [call[:2] for call in self.fake.calls])

    def test_an_installed_agent_that_fails_its_selftest_after_the_change_rolls_back(self):
        self.converged_ab_host()
        original = self.fingerprint()
        self.failing_paths.add(str(converge_agent.destination("agent")))
        with self.environment(), self.assertRaises(converge.Undone) as raised:
            converge.converge(self.installed, self.bundle)
        self.assertEqual((str(raised.exception), raised.exception.remaining), ("CONVERGE_AGENT_SELFTEST_FAILED", []))
        self.assertEqual(self.fingerprint(), self.rolled_back(original))

    def test_an_armed_host_needs_the_agents_units_enabled_and_watching(self):
        self.agent_installed = True
        self.converged_ab_host()
        converge_agent.marker_path().write_bytes(b"host-converge-v1\n")
        self.bundle = pinned_bundle(
            self.base / "later", NEW_K3S, NEW_CONNECTOR, agent=OTHER_AGENT, sequence=SEQUENCE + 1
        )
        original = self.fingerprint()
        # Armed, but the path unit does not run: the run rolls back.
        self.fake.units.update(
            {
                "host-converge.path": {"enabled": True, "active": False},
                "host-converge-recover.service": {"enabled": True, "active": False},
            }
        )
        with self.environment(), self.assertRaises(converge.Undone) as raised:
            converge.converge(self.installed, self.bundle)
        self.assertEqual((str(raised.exception), raised.exception.remaining), ("CONVERGE_AGENT_INACTIVE", []))
        self.assertEqual(self.fingerprint(), original)
        # Enabled and watching: the later build goes in place, its units' states untouched.
        self.fake.units["host-converge.path"]["active"] = True
        result = self.run_converge()
        self.assertEqual((result["status"], result["agent"]), ("converged", "replaced"))
        self.assert_agent(self.bundle)
        self.assertEqual(self.agent_calls(), [])
        self.assertEqual(self.fake.units["host-converge.path"], {"enabled": True, "active": True})

    # Which build stays -----------------------------------------------------------------------------------------------

    def install_from(self, bundle: Path) -> None:
        with self.privileged():
            self.agent_host(bundle)

    def test_a_higher_bundle_replaces_the_recorded_agent_and_a_lower_one_keeps_it(self):
        self.converged_ab_host()
        earlier = pinned_bundle(self.base / "earlier", NEW_K3S, NEW_CONNECTOR, agent=OTHER_AGENT, sequence=SEQUENCE - 1)
        self.install_from(earlier)
        result = self.run_converge()
        self.assertEqual((result["status"], result["agent"]), ("converged", "replaced"))
        self.assert_agent(self.bundle)
        # A lower bundle keeps the recorded build: nothing changes.
        current = self.bundle
        self.bundle = earlier
        self.assertEqual(self.run_converge()["status"], "already_converged")
        self.assert_agent(current)
        # A file the lower bundle has as the recorded build comes back; any other stops for review.
        converge_agent.destination("path_unit").unlink()
        self.assertEqual(self.run_converge()["agent"], "replaced")
        self.assert_agent(current)
        converge_agent.destination("agent").unlink()
        self.refused("CONVERGE_AGENT_REVIEW_REQUIRED")

    def test_a_higher_bundle_with_the_same_files_keeps_the_record(self):
        self.converged_ab_host()
        earlier = pinned_bundle(self.base / "earlier", NEW_K3S, NEW_CONNECTOR, sequence=SEQUENCE - 1)
        self.install_from(earlier)
        record = converge_agent.installed_path().read_bytes()
        self.assertEqual(self.run_converge()["status"], "already_converged")
        self.assertEqual(converge_agent.installed_path().read_bytes(), record)

    def test_the_same_point_with_other_files_is_a_conflict(self):
        self.converged_ab_host()
        self.install_from(self.bundle)
        record = json.loads(converge_agent.installed_path().read_text())
        record["files"]["agent"] = digest(OTHER_AGENT)
        converge_agent.installed_path().write_bytes(bundle_agent.encode(record))
        self.refused("CONVERGE_AGENT_POINT_CONFLICT")

    def test_files_neither_recorded_nor_the_bundles_stop_for_review(self):
        cases = {
            "an agent with no record": lambda: self.write(converge_agent.destination("agent"), OTHER_AGENT, 0o755),
            "a unit with no record": lambda: self.write(converge_agent.destination("service_unit"), b"[Unit]\n"),
            "a policy with no record": lambda: self.write(
                converge_agent.destination("policy"), (self.bundle / "trust-policy.json").read_bytes() + b" "
            ),
            # The bundle's own bytes, but anyone in the group may change them.
            "a writable agent": lambda: self.write(
                converge_agent.destination("agent"), (self.bundle / "installer/host-agent").read_bytes(), 0o775
            ),
            "an agent that is a directory": lambda: converge_agent.destination("agent").mkdir(),
        }
        for name, change in cases.items():
            with self.subTest(name):
                self.reset()
                self.converged_ab_host()
                change()
                self.refused("CONVERGE_AGENT_REVIEW_REQUIRED")

    def test_a_policy_never_changes_kind_or_goes_to_a_lower_epoch(self):
        self.converged_ab_host()
        drill = pinned_bundle(self.base / "drill", NEW_K3S, NEW_CONNECTOR, kind="drill", sequence=SEQUENCE - 1)
        self.install_from(drill)
        self.refused("CONVERGE_POLICY_KIND_CHANGED")
        # A production policy of a later epoch on the host: this bundle's epoch 1 is lower.
        self.install_from(self.bundle)
        manifest = json.loads((self.bundle / "manifest.json").read_text())
        policy = bundle_agent.render_policy(
            "production", repository=manifest["profile"]["repository"], repository_id="123456789", epoch=2
        )
        self.write(converge_agent.destination("policy"), bundle_agent.encode(policy))
        self.refused("CONVERGE_POLICY_EPOCH_LOWER")

    def test_records_and_directories_that_are_not_the_arms_stop_for_review(self):
        def record_mode() -> None:
            converge_agent.installed_path().chmod(0o644)

        def record_form() -> None:
            converge_agent.installed_path().write_bytes(b'{"protocol":"host-converge-v1"}\n')

        def request_mode() -> None:
            (converge_agent.CONTROL / "request").chmod(0o755)

        def status_file() -> None:
            (converge_agent.CONTROL / "status").rmdir()
            (converge_agent.CONTROL / "status").write_bytes(b"")

        for change, code in (
            (record_mode, "CONVERGE_AGENT_RECORD_INVALID"),
            (record_form, "CONVERGE_AGENT_RECORD_INVALID"),
            (request_mode, "CONVERGE_HOST_CONVERGE_LAYOUT_INVALID"),
            (status_file, "CONVERGE_HOST_CONVERGE_LAYOUT_INVALID"),
        ):
            with self.subTest(code=code, change=change.__name__):
                self.reset()
                self.agent_installed = True
                self.converged_ab_host()
                change()
                self.refused(code)

    # The bundle -------------------------------------------------------------------------------------------------------

    def test_a_bundle_without_a_sequenced_agent_is_refused(self):
        self.pre_ab_host()
        self.bundle = pinned_bundle(self.base / "unsequenced", NEW_K3S, NEW_CONNECTOR, sequence=0)
        self.refused("CONVERGE_BUNDLE_UNSEQUENCED")
        for name in (
            "installer/host-agent",
            "sequence.json",
            "trust-policy.json",
            "units/host-converge-recover.service",
        ):
            with self.subTest(name=name):
                self.bundle = pinned_bundle(self.base / ("bundle-" + os.urandom(4).hex()), NEW_K3S, NEW_CONNECTOR)
                manifest = json.loads((self.bundle / "manifest.json").read_text())
                del manifest["files"][name]
                (self.bundle / "manifest.json").write_text(json.dumps(manifest))
                self.refused("CONVERGE_BUNDLE_INCOMPLETE")

    def test_a_bundle_whose_sequence_or_policy_disagrees_is_refused(self):
        self.pre_ab_host()

        def rewritten(name: str, content: bytes) -> None:
            test_converge.manifested(self.bundle, {name: content})

        sequence = json.loads((self.bundle / "sequence.json").read_text())
        manifest = json.loads((self.bundle / "manifest.json").read_text())
        other = bundle_agent.render_policy("production", repository="someone/else", repository_id="1", epoch=1)
        later = bundle_agent.render_policy(
            "production", repository=manifest["profile"]["repository"], repository_id="1", epoch=2
        )
        for name, content, code in (
            ("sequence.json", bundle_agent.encode({**sequence, "source_sha": "b" * 40}), "SEQUENCE_INVALID"),
            ("sequence.json", bundle_agent.encode({**sequence, "sequence": True}), "SEQUENCE_INVALID"),
            ("sequence.json", bundle_agent.encode({**sequence, "extra": 1}), "SEQUENCE_INVALID"),
            ("trust-policy.json", bundle_agent.encode(other), "POLICY_INVALID"),
            ("trust-policy.json", bundle_agent.encode(later), "POLICY_INVALID"),
            ("trust-policy.json", b"[]", "POLICY_INVALID"),
        ):
            with self.subTest(name=name, code=code):
                self.bundle = pinned_bundle(self.base / ("bundle-" + os.urandom(4).hex()), NEW_K3S, NEW_CONNECTOR)
                rewritten(name, content)
                self.refused("CONVERGE_BUNDLE_" + code)

    def test_installed_json_is_the_canonical_record_and_the_bundles_file_count_fits(self):
        self.assertLessEqual(len(config.load_bundle(self.bundle)["files"]), 64)
        record = converge_agent.bundled(self.bundle, config.load_bundle(self.bundle)).record()
        self.assertTrue(re.fullmatch(rb"\{[^ \n]*\}\n", bundle_agent.encode(record)))


if __name__ == "__main__":
    unittest.main()
