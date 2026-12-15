"""The converge's slot health gate and the bridge's committed history against contracts/connector-upgrade-v1: the same
cases and bytes the Go upgrade helper replays (tools/vps-bootstrap/connector-upgrade)."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[3] / "tools/vps-bootstrap"))
import cluster
import connector_health

CONTRACT = Path(__file__).absolute().parents[3] / "contracts/connector-upgrade-v1/fixtures"


def fixture(name: str) -> bytes:
    return (CONTRACT / name).read_bytes()


class HealthGate(unittest.TestCase):
    def setUp(self) -> None:
        self.cases = json.loads(fixture("health-cases.json"))
        self.assertEqual(self.cases["protocol"], cluster.PROTOCOL)

    def test_connections_add_up_as_the_contract_counts_them(self) -> None:
        for case in self.cases["connections"]:
            with self.subTest(case["name"]):
                self.assertEqual(connector_health.parse_ha_connections(case["metrics"]), case["count"])

    def test_one_look_answers_as_the_contract_says(self) -> None:
        for case in self.cases["gate"]:

            def get(url: str, case: dict = case) -> tuple[int, str]:
                if url.endswith("/ready"):
                    return case["ready_status"], ""
                return case["metrics_status"], case["metrics"]

            with self.subTest(case["name"]):
                ok, reason = connector_health.wait_slot_healthy(
                    "a",
                    timeout=0,
                    is_active_fn=lambda unit, case=case: case["unit_active"],
                    http_get_fn=get,
                    sleep_fn=lambda seconds: None,
                )
                self.assertEqual((ok, reason), (case["expect"] == "OK", case["expect"]))

    def test_the_slots_and_their_ports_are_the_helpers(self) -> None:
        self.assertEqual(dict(cluster.SLOT_PORTS), connector_health.SLOT_PORTS)


class CommittedHistory(unittest.TestCase):
    def test_the_installers_history_is_the_contracts_bytes(self) -> None:
        expected = json.loads(fixture("committed.json"))["committed"]
        history = cluster.history_with([], expected[0])
        history = cluster.history_with(history, expected[1])
        self.assertEqual(cluster.history_bytes(history), fixture("committed.json"))
        # The same build again changes nothing; an earlier one drops the newer (History.With's rule too; the converge
        # refuses such a pin before it changes anything, test_converge).
        self.assertEqual(cluster.history_with(history, expected[1]), expected)
        self.assertEqual(cluster.history_with(history, expected[0]), expected[:1])

    def test_bridge_writes_the_history_then_the_marker(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            bundle = root / "bundle"
            (bundle / "installer").mkdir(parents=True)
            (bundle / "installer" / cluster.HELPER).write_bytes(b"synthetic helper")
            build = json.loads(fixture("committed.json"))["committed"][1]
            versions = {"cloudflared": {"version": build["version"], "linux_amd64_sha256": build["sha256"]}}
            (bundle / "versions.json").write_text(json.dumps(versions))
            control = root / "connector-upgrade"
            for name, *_ in cluster.UPGRADE_DIRECTORIES:
                (control / name).mkdir(parents=True)
            (control / "state/committed.json").write_bytes(
                cluster.history_bytes(json.loads(fixture("committed.json"))["committed"][:1])
            )
            writes: list[str] = []

            def write_file(path: Path, content: bytes, **options: object) -> None:
                writes.append(Path(path).name)
                Path(path).write_bytes(content)

            with patch.object(cluster, "UPGRADE_CONTROL", control), patch.object(cluster, "write_file", write_file):
                self.assertFalse(cluster.bridge_current(bundle))
                cluster.bridge(bundle)
                self.assertTrue(cluster.bridge_current(bundle))
            self.assertEqual(writes, ["committed.json", "protocol"])
            self.assertEqual((control / "state/committed.json").read_bytes(), fixture("committed.json"))
            self.assertEqual((control / "status/protocol").read_bytes(), fixture("protocol"))

    def test_the_contract_s_history_cases_answer_as_the_helper_does(self) -> None:
        # The Go helper replays the same file (TestHistoryCasesAnswerAsTheContractSays): its ParseHistory, then its
        # monotonic check on the case's build.
        cases = json.loads(fixture("history-cases.json"))
        self.assertEqual(cases["protocol"], cluster.PROTOCOL)
        self.assertEqual(
            {case["code"] for case in cases["cases"]}, {"", "DOWNGRADE", "SHA_CONFLICT", "HISTORY_INVALID"}
        )
        for case in cases["cases"]:
            with self.subTest(case["name"]):
                build = {"sha256": case["sha256"], "version": case["version"]}
                committed = [] if case["history"] is None else cluster.parse_history(case["history"].encode())
                found = "HISTORY_INVALID" if committed is None else cluster.history_order(committed, build)
                self.assertEqual(found, case["code"])

    def test_no_history_on_the_host_is_no_constraint(self) -> None:
        build = json.loads(fixture("committed.json"))["committed"][-1]
        with tempfile.TemporaryDirectory() as temporary:
            control = Path(temporary) / "connector-upgrade"
            with patch.object(cluster, "UPGRADE_CONTROL", control), patch.object(cluster, "HISTORY_UID", os.getuid()):
                # No control directory, no state directory, no file: missing, as the helper's loadHistory has it.
                self.assertEqual(cluster.committed_order(build), "")
                control.mkdir()
                self.assertEqual(cluster.committed_order(build), "")
                (control / "state").mkdir()
                self.assertEqual(cluster.committed_order(build), "")
                (control / "state/committed.json").write_bytes(fixture("committed.json"))
                (control / "state/committed.json").chmod(0o600)
                self.assertEqual(cluster.committed_order(build), "")

    def test_a_history_path_the_helper_cannot_read_is_invalid_not_absent(self) -> None:
        # The helper opens state/ and then committed.json without following a link: only a missing one is no history.
        build = json.loads(fixture("committed.json"))["committed"][0]
        cases = {
            "state is a file": lambda control: (control / "state").write_bytes(b""),
            "state is a dangling link": lambda control: (control / "state").symlink_to(control / "elsewhere"),
            "state is a link to a directory": lambda control: (control / "state").symlink_to(control / "real"),
            "the history is a dangling link": lambda control: history(control).symlink_to(control / "elsewhere"),
            "the history is a directory": lambda control: history(control).mkdir(),
            "the history is a FIFO": lambda control: os.mkfifo(history(control), 0o600),
            "the history is not 0600": lambda control: written(control, 0o644),
            "the history is too large": lambda control: written(control, 0o600, b" " * (cluster.HISTORY_LIMIT + 1)),
        }

        def history(control: Path) -> Path:
            (control / "state").mkdir(exist_ok=True)
            return control / "state/committed.json"

        def written(control: Path, mode: int, content: bytes = fixture("committed.json")) -> None:
            history(control).write_bytes(content)
            history(control).chmod(mode)

        for name, spoil in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as temporary:
                control = Path(temporary).resolve()
                (control / "real").mkdir()
                with (
                    patch.object(cluster, "UPGRADE_CONTROL", control),
                    patch.object(cluster, "HISTORY_UID", os.getuid()),
                ):
                    spoil(control)
                    self.assertEqual(cluster.committed_order(build), "HISTORY_INVALID")
        # Another owner's file: root alone writes the history.
        with tempfile.TemporaryDirectory() as temporary:
            control = Path(temporary).resolve()
            written(control, 0o600)
            with (
                patch.object(cluster, "UPGRADE_CONTROL", control),
                patch.object(cluster, "HISTORY_UID", os.getuid() + 1),
            ):
                self.assertEqual(cluster.committed_order(build), "HISTORY_INVALID")

    def test_a_history_nested_past_the_parser_s_depth_is_invalid(self) -> None:
        # Python 3.12 (the host's) raises RecursionError where Go's decoder stops at its depth limit: HISTORY_INVALID.
        with patch.object(cluster.json, "loads", side_effect=RecursionError):
            self.assertIsNone(cluster.parse_history(fixture("committed.json")))
        deep = b'{"committed":' + b"[" * 10001 + b"]" * 10001 + b',"protocol":"connector-upgrade-v1"}\n'
        self.assertIsNone(cluster.parse_history(deep))

    def test_an_unreadable_history_is_replaced_not_trusted(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            control = Path(temporary).resolve()
            (control / "state").mkdir()
            with patch.object(cluster, "UPGRADE_CONTROL", control):
                for content in (b"{", b'{"committed":[],"protocol":"other"}', b'{"committed":[{"version":"x"}]}'):
                    (control / "state/committed.json").write_bytes(content)
                    self.assertEqual(cluster.read_history(), [])


if __name__ == "__main__":
    unittest.main()
