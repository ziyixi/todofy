"""Converge v2, as the host agent runs it (contracts/host-converge-v1 "Converge"): its arguments, the inherited host
lock, the arm marker and intent in place of the install bundle and ledger, and the confirmation pipe."""

import contextlib
import fcntl
import hashlib
import io
import json
import os
import re
import signal
import tempfile
import threading
import unittest
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import converge
import converge_agent
import converge_confirm
import converge_inputs
import host
import recover
import test_converge
from test_converge import LEGACY, NEW_CONNECTOR, NEW_K3S, OLD_CONNECTOR, OLD_K3S, ROOT, SEQUENCE, SHA, pinned_bundle

import config

CONTRACT = ROOT / "contracts/host-converge-v1/fixtures"
CODE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
LOCK = ("CONVERGE_HOST_BUSY", "CONVERGE_LOCK_FD_INVALID")
SOURCES = ("converge.py", "converge_agent.py", "converge_confirm.py", "converge_inputs.py")


def canonical(value: dict) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def close(descriptor: int) -> None:
    with contextlib.suppress(OSError):
        os.close(descriptor)


class Arguments(unittest.TestCase):
    def test_the_three_forms_parse(self):
        for argv in (
            ["--installed-bundle", "/i", "--bundle", "/b"],
            ["--installed-bundle", "/i", "--bundle", "/b", "--lock-fd", "3", "--echo-fd", "4"],
            ["--arm", "/a", "--intent", "/n", "--bundle", "/b", "--lock-fd", "3", "--echo-fd", "4"],
            ["--rollback"],
            ["--rollback", "--arm", "/a", "--lock-fd", "3"],
        ):
            with self.subTest(argv=argv):
                converge.arguments(argv)

    def test_anything_else_is_refused_on_the_result_line_never_with_exit_status_2(self):
        for argv in (
            [],
            ["--bundle", "/b"],
            ["--arm", "/a", "--intent", "/n", "--bundle", "/b", "--lock-fd", "3"],
            ["--arm", "/a", "--intent", "/n", "--bundle", "/b", "--lock-fd", "3", "--echo-fd", "4", "--rollback"],
            [
                "--arm",
                "/a",
                "--installed-bundle",
                "/i",
                "--intent",
                "/n",
                "--bundle",
                "/b",
                "--lock-fd",
                "3",
                "--echo-fd",
                "4",
            ],
            ["--installed-bundle", "/i", "--bundle", "/b", "--intent", "/n"],
            ["--rollback", "--bundle", "/b"],
            ["--rollback", "--arm", "/a"],
            ["--rollback", "--echo-fd", "4"],
            ["--installed-bundle", "/i", "--bundle", "/b", "--lock-fd", "2"],
            ["--installed-bundle", "/i", "--bundle", "/b", "--lock-fd", "0"],
            ["--installed-bundle", "/i", "--bundle", "/b", "--lock-fd", "3", "--echo-fd", "3"],
            ["--installed-bundle", "/i", "--bundle", "/b", "--lock-fd", "three"],
            ["--installed-bundle", "/i", "--bundle", "/b", "--unknown"],
            ["--installed-bundle"],
        ):
            with self.subTest(argv=argv):
                output = io.StringIO()
                with (
                    patch.dict(os.environ),
                    contextlib.redirect_stdout(output),
                    contextlib.redirect_stderr(io.StringIO()),
                    patch.object(converge, "outcome", side_effect=AssertionError),
                ):
                    status = converge.main(argv)
                self.assertEqual(status, 1)
                self.assertEqual(
                    json.loads(output.getvalue()),
                    {"event": "vps_host_converge", "status": "refused", "error_code": "CONVERGE_ARGUMENTS_INVALID"},
                )


class ResultLine(unittest.TestCase):
    def test_a_rollback_that_left_much_still_fits_the_contracts_4_kib(self):
        remaining = ["/etc/systemd/system/" + "x" * 200 + str(number) for number in range(100)]
        args = test_converge.owner_args(rollback=True, installed_bundle=None, bundle=None)
        with (
            patch.object(converge, "held", lambda lock_fd: contextlib.nullcontext()),
            patch.object(converge, "rollback", side_effect=converge.Undone("CONVERGE_ROLLBACK_INCOMPLETE", remaining)),
        ):
            result = converge.outcome(args)
        line = json.dumps(result).encode()
        self.assertLessEqual(len(line), 4096)
        self.assertEqual((result["remaining"], result["remaining_more"]), (remaining[:16], 84))
        self.assertNotIn("phase", result)

    def test_every_code_converge_answers_is_one_the_agent_parses(self):
        for name in SOURCES:
            source = (ROOT / "tools/vps-bootstrap" / name).read_text()
            for code in set(re.findall(r'"(CONVERGE_[A-Z0-9_]*)"', source)):
                with self.subTest(code=code):
                    self.assertTrue(CODE.fullmatch(code), code)

    def test_the_contracts_mapping_names_the_codes_converge_answers_with(self):
        # converge-results.json is the one mapping both sides read: the lines converge prints for an unconfirmed,
        # interrupted, busy or failed-selftest run are the ones whose answers the agent maps there.
        mapped = {}
        for case in json.loads((CONTRACT / "converge-results.json").read_text())["cases"]:
            if case["mode"] != "run" or case["state_after"] or case["rollback"] is not None:
                continue
            with contextlib.suppress(ValueError):
                last = json.loads(case["lines"][-1])
                mapped[(last.get("status"), last.get("error_code"))] = case["want"]["code"]
        sources = "".join((ROOT / "tools/vps-bootstrap" / name).read_text() for name in SOURCES)
        for status, code, want in (
            ("rolled_back", "CONVERGE_UNCONFIRMED", "ROLLED_BACK_UNCONFIRMED"),
            ("rolled_back", "CONVERGE_INTERRUPTED", "ROLLED_BACK_INTERRUPTED"),
            ("rolled_back", "CONVERGE_AGENT_SELFTEST_FAILED", "ROLLED_BACK_HEALTH"),
            ("refused", "CONVERGE_HOST_BUSY", "HOST_BUSY"),
            # A stop before any change: the host is as it was, so the agent's answer is retryable, never final.
            ("refused", "CONVERGE_INTERRUPTED", "TRANSPORT_UNCONFIRMED"),
        ):
            with self.subTest(code=code):
                self.assertIn('"' + code + '"', sources)
                self.assertEqual(mapped[(status, code)], want)


class DecidedOutcome(unittest.TestCase):
    """main's result line: a signal before the outcome is decided interrupts the run; one after it (here while the host
    lock is let go) changes nothing on the line."""

    ARGV = ("--installed-bundle", "/i", "--bundle", "/b")

    def setUp(self):
        for number in converge.SIGNALS:
            self.addCleanup(signal.signal, number, signal.getsignal(number))

    def printed(self, chosen: object, *, signals: tuple[int, ...] = ()) -> tuple[int, dict]:
        @contextlib.contextmanager
        def held(lock_fd: int | None) -> Iterator[None]:
            try:
                yield
            finally:
                for number in signals:
                    signal.raise_signal(number)

        output = io.StringIO()
        with (
            patch.dict(os.environ),
            patch.object(converge, "held", held),
            patch.object(converge, "chosen", chosen),
            contextlib.redirect_stdout(output),
        ):
            status = converge.main(list(self.ARGV))
        return status, json.loads(output.getvalue())

    def test_a_signal_after_the_outcome_is_decided_leaves_its_line(self):
        refusal = config.BootstrapError("CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED")
        rolled_back = converge.Undone("CONVERGE_SLOT_READY_NOT_200", [])
        for name, decided, line in (
            ("already_converged", None, {"status": "already_converged", "slot": "a"}),
            ("refused", refusal, {"status": "refused", "error_code": str(refusal)}),
            ("rolled_back", rolled_back, {"status": "rolled_back", "error_code": "CONVERGE_SLOT_READY_NOT_200"}),
        ):
            with self.subTest(outcome=name):

                def chosen(args: object, decided: BaseException | None = decided) -> dict:
                    if decided is not None:
                        raise decided
                    return {"event": converge.EVENT, "status": "already_converged", "slot": "a"}

                status, printed = self.printed(chosen, signals=converge.SIGNALS)
                self.assertEqual(printed, {"event": converge.EVENT, **line})
                self.assertEqual(status, 0 if decided is None else 1)

    def test_a_signal_before_the_outcome_is_decided_interrupts_the_run(self):
        def chosen(args: object) -> dict:
            # A stop during the checks, before any change: the host is as it was.
            signal.raise_signal(signal.SIGTERM)
            raise AssertionError("the signal did not interrupt the run")

        status, printed = self.printed(chosen)
        self.assertEqual(
            (status, printed), (1, {"event": converge.EVENT, "status": "refused", "error_code": "CONVERGE_INTERRUPTED"})
        )


class InheritedLock(unittest.TestCase):
    """--lock-fd: the agent's descriptor of the host lock, already held."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.lock = self.base / "host.lock"
        self.lock.write_bytes(b"")
        for name, value in (("HOST_LOCK", self.lock), ("LOCK_UID", os.getuid())):
            patcher = patch.object(host, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def opened(self, path: Path) -> int:
        descriptor = os.open(path, os.O_RDONLY)
        self.addCleanup(close, descriptor)
        return descriptor

    def takable(self) -> bool:
        descriptor = os.open(self.lock, os.O_RDONLY)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        finally:
            os.close(descriptor)
        return True

    def test_the_agents_held_descriptor_is_taken_as_is_and_never_closed(self):
        descriptor = self.opened(self.lock)
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with (
            patch.object(converge.os, "geteuid", lambda: 0),
            patch.object(host, "ensure_host_lock", side_effect=AssertionError),
            patch.object(host, "host_lock", side_effect=AssertionError),
            converge.held(descriptor),
        ):
            self.assertFalse(self.takable())
        os.fstat(descriptor)
        self.assertFalse(self.takable())

    def test_another_file_or_a_lock_held_elsewhere_is_refused(self):
        other = self.base / "other.lock"
        other.write_bytes(b"")
        read, write = os.pipe()
        self.addCleanup(close, read)
        self.addCleanup(close, write)
        closed = os.open(self.lock, os.O_RDONLY)
        os.close(closed)
        for descriptor, code in ((self.opened(other), LOCK[1]), (read, LOCK[1]), (closed, LOCK[1])):
            with (
                self.subTest(code=code),
                self.assertRaisesRegex(config.BootstrapError, code),
                host.inherited_lock(descriptor, *LOCK),
            ):
                pass
        # Root's file only: another owner is refused.
        with (
            patch.object(host, "LOCK_UID", os.getuid() + 1),
            self.assertRaisesRegex(config.BootstrapError, LOCK[1]),
            host.inherited_lock(self.opened(self.lock), *LOCK),
        ):
            pass
        # The path replaced since the agent opened it: another inode.
        descriptor = self.opened(self.lock)
        self.lock.unlink()
        self.lock.write_bytes(b"")
        with self.assertRaisesRegex(config.BootstrapError, LOCK[1]), host.inherited_lock(descriptor, *LOCK):
            pass
        # The same file through another open while someone else holds it: busy.
        holder = self.opened(self.lock)
        fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with self.assertRaisesRegex(config.BootstrapError, LOCK[0]), host.inherited_lock(self.opened(self.lock), *LOCK):
            pass


class Confirmation(unittest.TestCase):
    """--echo-fd: exactly `confirmed\\n` on the pipe, in time."""

    def pipe(self) -> tuple[int, int]:
        read, write = os.pipe()
        for descriptor in (read, write):
            self.addCleanup(close, descriptor)
        return read, write

    def test_only_the_confirmation_line_lets_the_run_go_on(self):
        read, write = self.pipe()
        os.write(write, b"confirm")
        threading.Timer(0.05, lambda: os.write(write, b"ed\n")).start()
        converge_confirm.confirmed(converge_confirm.channel(read), 5)
        for sent, ends in ((b"", True), (b"nope\n", False), (b"confirmed\r\n", False), (b"CONFIRMED\n", False)):
            with self.subTest(sent=sent), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_UNCONFIRMED"):
                read, write = self.pipe()
                os.write(write, sent)
                if ends:
                    os.close(write)
                converge_confirm.confirmed(read, 5)
        read, _ = self.pipe()
        with self.assertRaisesRegex(config.BootstrapError, "CONVERGE_UNCONFIRMED"):
            converge_confirm.confirmed(read, 0.05)

    def test_the_descriptor_must_be_a_pipes_read_end(self):
        read, write = self.pipe()
        with tempfile.TemporaryFile() as regular:
            for descriptor in (write, regular.fileno(), 1000):
                with (
                    self.subTest(descriptor=descriptor),
                    self.assertRaisesRegex(config.BootstrapError, "CONVERGE_ECHO_FD_INVALID"),
                ):
                    converge_confirm.channel(descriptor)
        self.assertEqual(converge_confirm.channel(read), read)
        self.assertEqual(converge_confirm.WAIT_SECONDS, 600.0)


class Intent(unittest.TestCase):
    def test_the_contracts_intent_cases(self):
        cases = json.loads((CONTRACT / "intent-cases.json").read_text())["cases"]
        with tempfile.TemporaryDirectory() as temporary, patch.object(converge_agent, "ROOT_UID", os.getuid()):
            path = Path(temporary).resolve() / "intent.json"
            for case in cases:
                with self.subTest(case["name"]):
                    path.unlink(missing_ok=True)
                    path.write_bytes(case["intent"].encode())
                    path.chmod(0o600)
                    if case["want"]:
                        with self.assertRaisesRegex(config.BootstrapError, "CONVERGE_INTENT_INVALID"):
                            converge_inputs.intent(path)
                    else:
                        self.assertEqual(canonical(converge_inputs.intent(path)), case["intent"].encode())
            # Root's private file of at most 1 KiB only.
            path.write_bytes((CONTRACT / "intent.json").read_bytes())
            path.chmod(0o644)
            with self.assertRaisesRegex(config.BootstrapError, "CONVERGE_INTENT_INVALID"):
                converge_inputs.intent(path)
            path.chmod(0o600)
            converge_inputs.intent(path)
            with (
                patch.object(converge_agent, "ROOT_UID", os.getuid() + 1),
                self.assertRaisesRegex(config.BootstrapError, "CONVERGE_INTENT_INVALID"),
            ):
                converge_inputs.intent(path)


class ArmedConverge(test_converge.Harness):
    """The agent's path on the synthetic host: an armed host, its marker, the intent and the pipe."""

    def setUp(self):
        super().setUp()
        self.events: list[tuple[str, str]] = []
        self.confirm: bytes | None = b"confirmed\n"
        self.stack.enter_context(patch.object(host, "COMPLETION_MARKER", self.root / "etc/rancher/k3s/bootstrap.json"))

    def armed_host(self, baseline: dict[str, str], *, before_slots: bool = False) -> None:
        """A host a first arm armed (an A/B host on an older connector, or one from before the slots): the agent's
        files, its marker and units, and the arm marker with `baseline`."""
        if before_slots:
            self.pre_ab_host()
        else:
            self.ab_host(connector=OLD_CONNECTOR)
        self.write(host.COMPLETION_MARKER, b'{"bundle_sha256":"' + b"f" * 64 + b'","schema_version":1}', 0o600)
        converge_agent.marker_path().write_bytes(b"host-converge-v1\n")
        self.fake.units.update(
            {
                "host-converge.path": {"enabled": True, "active": True},
                "host-converge-recover.service": {"enabled": True, "active": False},
            }
        )
        profile = converge.load_bundle(self.bundle)["profile"]
        self.arm = {
            "baseline": baseline,
            "completion_marker_sha256": hashlib.sha256(host.COMPLETION_MARKER.read_bytes()).hexdigest(),
            "config": {
                "namespace": profile["namespace"],
                "node_key": profile["observer_node_key"],
                "state_root": profile["state_root"],
            },
            "epoch": 1,
            "floor_epoch": 1,
            "floor_sequence": SEQUENCE,
            "install_source_sha": "9" * 40,
            "mode": "first",
            "protocol": "host-converge-v1",
            "sequence": SEQUENCE,
            "source_sha": SHA,
            "unverified": ["fleet_host", "repository", "runtime_host"],
        }
        self.write(converge_agent.armed_path(), canonical(self.arm) + b"\n", 0o600)
        self.intent = {
            "bundle_bytes": 1048576,
            "bundle_sha256": "1" * 64,
            "epoch": 1,
            "repository_id": test_converge.REPOSITORY_ID,
            "schema_version": 1,
            "sequence": SEQUENCE,
            "source_sha": SHA,
        }
        self.intent_path = self.base / "stage/intent.json"
        self.write(self.intent_path, canonical(self.intent), 0o600)

    def event(self, phase: str, status: str) -> None:
        self.events.append((phase, status))
        if (phase, status) == ("confirming", "waiting") and self.confirm is not None:
            os.write(self.echo_write, self.confirm)
            os.close(self.echo_write)

    def run_armed(self) -> dict[str, object]:
        read, self.echo_write = os.pipe()
        self.addCleanup(close, self.echo_write)
        try:
            with (
                self.environment(),
                patch.object(converge, "event", self.event),
                patch.object(converge.recover, "accepted_release", side_effect=AssertionError("ledger opened")),
            ):
                return converge.converge_armed(converge_agent.armed_path(), self.intent_path, self.bundle, echo=read)
        finally:
            os.close(read)

    def refused(self, code: str) -> None:
        self.fake.calls.clear()
        original = self.fingerprint()
        with self.assertRaisesRegex(converge.BootstrapError, code):
            self.run_armed()
        self.assertEqual((self.fingerprint(), self.fake.mutations()), (original, []))

    def baseline(self) -> dict[str, str]:
        return {"connector_copy": test_converge.sha(OLD_CONNECTOR), "k3s_binary": test_converge.sha(OLD_K3S)}

    def test_a_change_waits_for_the_confirmation_and_never_opens_the_ledger(self):
        self.armed_host(self.baseline())
        result = self.run_armed()
        self.assertEqual((result["status"], result["connector"], result["agent"]), ("converged", "replaced", "current"))
        self.assertEqual(self.events.count(("confirming", "waiting")), 1)
        # The confirmation came after every change and gate, before the run recorded it converged.
        self.assertLess(self.events.index(("connector", "slot_b")), self.events.index(("confirming", "waiting")))
        marker = json.loads(recover.CONVERGE_MARKER.read_text())
        self.assertEqual((marker["epoch"], marker["sequence"], marker["source_sha"]), (1, SEQUENCE, SHA))
        # Nothing left to change: no confirmation is asked for.
        self.events.clear()
        self.assertEqual(self.run_armed()["status"], "already_converged")
        self.assertEqual(self.events, [])

    def test_no_confirmation_rolls_the_run_back(self):
        for confirm in (None, b"nope\n"):
            with self.subTest(confirm=confirm):
                self.reset_host()
                self.armed_host(self.baseline())
                original = self.fingerprint()
                self.confirm = confirm
                with patch.object(converge_confirm, "WAIT_SECONDS", 0.2), self.assertRaises(converge.Undone) as raised:
                    self.run_armed()
                self.assertEqual((str(raised.exception), raised.exception.remaining), ("CONVERGE_UNCONFIRMED", []))
                self.assertEqual(self.fingerprint(), original)

    def test_a_signal_while_it_waits_rolls_the_run_back(self):
        self.armed_host(self.baseline())
        original = self.fingerprint()
        self.confirm = None

        def interrupted(*args: object) -> object:
            converge.interrupted(signal.SIGTERM, None)
            raise AssertionError("unreachable")

        with (
            patch.object(converge_confirm, "select", SimpleNamespace(select=interrupted)),
            self.assertRaises(converge.Undone) as raised,
        ):
            self.run_armed()
        self.assertEqual((str(raised.exception), raised.exception.remaining), ("CONVERGE_INTERRUPTED", []))
        self.assertEqual(self.fingerprint(), original)

    def test_the_arm_baseline_names_what_the_run_may_replace(self):
        # A host from before the slots runs the compatibility copy: without the build the first arm saw there, or the
        # K3s build, the run stops for review.
        for baseline, code in (
            ({"k3s_binary": test_converge.sha(OLD_K3S)}, "FOREIGN_PLATFORM_CONNECTOR"),
            ({"connector_copy": test_converge.sha(OLD_CONNECTOR)}, "CONVERGE_K3S_BINARY_REVIEW_REQUIRED"),
        ):
            with self.subTest(code=code):
                self.reset_host()
                self.armed_host(baseline, before_slots=True)
                self.refused(code)
        # A single unit file the arm saw is accepted and retired; one it did not see stops for review.
        edited = b"[Unit]\nDescription=edited\n"
        for baseline, code in (
            ({**self.baseline(), "legacy_unit": test_converge.sha(edited)}, None),
            (self.baseline(), "CONVERGE_CONNECTOR_UNIT_REVIEW_REQUIRED"),
        ):
            with self.subTest(code=code):
                self.reset_host()
                self.armed_host(baseline)
                self.write(test_converge.cluster.SYSTEMD / LEGACY, edited)
                if code is not None:
                    self.refused(code)
                    continue
                self.assertEqual(self.run_armed()["status"], "converged")
                self.assertFalse((test_converge.cluster.SYSTEMD / LEGACY).exists())

    def test_an_intent_that_does_not_name_the_bundle_is_refused(self):
        for key, value in (
            ("sequence", SEQUENCE + 1),
            ("epoch", 2),
            ("source_sha", "b" * 40),
            ("repository_id", "987654321"),
        ):
            with self.subTest(key=key):
                self.reset_host()
                self.armed_host(self.baseline())
                self.write(self.intent_path, canonical({**self.intent, key: value}), 0o600)
                self.refused("CONVERGE_INTENT_MISMATCH")
        self.write(self.intent_path, canonical(self.intent) + b"\n", 0o600)
        self.refused("CONVERGE_INTENT_INVALID")

    def test_an_arm_marker_that_does_not_read_or_name_this_host_is_refused(self):
        def rewrite(value: dict, mode: int = 0o600) -> None:
            self.write(converge_agent.armed_path(), canonical(value), mode)

        cases = (
            (lambda: rewrite(self.arm, 0o644), "CONVERGE_ARM_INVALID"),
            (lambda: rewrite({**self.arm, "extra": 1}), "CONVERGE_ARM_INVALID"),
            (lambda: rewrite({key: v for key, v in self.arm.items() if key != "mode"}), "CONVERGE_ARM_INVALID"),
            (lambda: rewrite({**self.arm, "protocol": "host-converge-v2"}), "CONVERGE_ARM_INVALID"),
            (lambda: rewrite({**self.arm, "baseline": {"elsewhere": "0" * 64}}), "CONVERGE_ARM_INVALID"),
            (lambda: rewrite({**self.arm, "config": {**self.arm["config"], "namespace": "x"}}), "PROFILE_CHANGED"),
            (
                lambda: host.COMPLETION_MARKER.write_bytes(
                    b'{"bundle_sha256":"' + b"e" * 64 + b'","schema_version":1}'
                ),
                "BOOTSTRAP_MARKER_CHANGED",
            ),
            (lambda: host.COMPLETION_MARKER.unlink(), "CONVERGE_BOOTSTRAP_MARKER_CHANGED"),
        )
        for change, code in cases:
            with self.subTest(code=code):
                self.reset_host()
                self.armed_host(self.baseline())
                change()
                self.refused(code)
        # Only the contract's path is the arm marker.
        self.reset_host()
        self.armed_host(self.baseline())
        elsewhere = self.base / "armed.json"
        self.write(elsewhere, canonical(self.arm), 0o600)
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_ARM_INVALID"):
            converge_inputs.armed(elsewhere)
        # The contract's own example reads.
        self.write(converge_agent.armed_path(), (CONTRACT / "armed.json").read_bytes(), 0o600)
        with self.environment():
            self.assertEqual(converge_inputs.armed(converge_agent.armed_path())["mode"], "first")

    def test_the_agents_rollback_needs_its_arm_marker(self):
        self.armed_host(self.baseline())
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_NOTHING_TO_ROLL_BACK"):
            converge.rollback(converge_agent.armed_path())
        converge_agent.armed_path().chmod(0o644)
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_ARM_INVALID"):
            converge.rollback(converge_agent.armed_path())

    def test_an_owner_run_without_the_pipe_asks_for_no_confirmation(self):
        self.ab_host(connector=OLD_CONNECTOR)
        with (
            self.environment(),
            patch.object(converge, "event", lambda phase, status: self.events.append((phase, status))),
        ):
            self.assertEqual(converge.converge(self.installed, self.bundle)["status"], "converged")
        self.assertNotIn(("confirming", "waiting"), self.events)


class ConvergePoint(test_converge.Harness):
    def test_a_kept_k3s_build_keeps_the_last_converged_point(self):
        self.pre_ab_host()
        point = {"epoch": 1, "sequence": SEQUENCE - 10, "source_sha": "c" * 40}
        builds = {"schema_version": 1, "bundle_sha256": "d" * 64, "k3s": test_converge.sha(OLD_K3S)}
        self.write(recover.CONVERGE_MARKER, json.dumps({**builds, **point}).encode(), 0o600)
        self.node_ready = False
        with self.environment(), self.assertRaises(converge.Undone) as raised:
            converge.converge(self.installed, self.bundle)
        self.assertTrue(raised.exception.k3s_kept)
        with self.environment():
            self.assertEqual(recover.converge_point(), point)
            self.assertEqual(recover.converge_record()["k3s"], test_converge.sha(NEW_K3S))

    def test_an_unsequenced_bundle_is_refused_on_the_owners_path_too(self):
        self.pre_ab_host()
        self.bundle = pinned_bundle(self.base / "unsequenced", NEW_K3S, NEW_CONNECTOR, sequence=0)
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_BUNDLE_UNSEQUENCED"):
            converge.converge(self.installed, self.bundle)


if __name__ == "__main__":
    unittest.main()
