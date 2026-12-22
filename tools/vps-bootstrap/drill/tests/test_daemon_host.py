"""The clean-host drill's release daemon phases (daemon_host.py), offline: a stand-in daemon on a loopback port and a
synthetic host-converge directory owned by the test's user."""

import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))

import daemon_host

TOKEN = "synthetic-release-token"


class DaemonServer(ThreadingHTTPServer):
    """The loopback server with the state its test sets."""

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Daemon)
        self.state: dict = {"armed": False, "code": "UNARMED", "posts": []}


class Daemon(BaseHTTPRequestHandler):
    """The daemon's answers the drill reads, from the server's `state`."""

    server: DaemonServer

    def log_message(self, *_args: object) -> None:
        pass

    def answer(self, status: int, value: dict) -> None:
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        state = self.server.state
        if self.path == "/api/v1/nodeStatus":
            self.answer(200, {"name": "nodeStatus", **state.get("plain", {})})
        elif self.path == "/api/v1/nodeStatus?view=host":
            if self.headers.get("Authorization") != "Bearer " + TOKEN or state.get("down"):
                self.answer(401, {"error": {"code": 401}})
                return
            host = {"armed": state["armed"]}
            if "intent" in state:
                host["intent"] = state["intent"]
            if state["armed"]:
                host["agent"] = {"state": "already_converged"}
            self.answer(200, {"name": "nodeStatus", "host": host})
        else:
            self.answer(404, {})

    def do_POST(self) -> None:
        state = self.server.state
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        state["posts"].append((self.path, body))
        if self.path == "/api/v1/hostIntent:set":
            state["intent"] = {"intent": body["intent"], "etag": "synthetic-etag"}
            self.answer(200, state["intent"])
        elif self.path == "/api/v1/hostConverge:start":
            self.answer(200, {"phase": state.get("phase", "refused"), "code": state["code"], **state.get("extra", {})})
            for name, data in state.get("writes", {}).items():
                (daemon_host.CONTROL / "request" / name).write_bytes(data)


class DaemonHost(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        control = Path(directory.name) / "host-converge"
        control.mkdir()
        control.chmod(0o755)
        uid, gid = os.getuid(), os.getgid()
        layout = (
            (control, uid, gid, 0o755),
            (control / "request", uid, gid, 0o700),
            (control / "state", uid, gid, 0o700),
            (control / "status", uid, gid, 0o750),
        )
        self.server = DaemonServer()
        self.state = self.server.state
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        for name, value in (
            ("CONTROL", control),
            ("LAYOUT", layout),
            ("ORIGIN", f"http://127.0.0.1:{self.server.server_address[1]}"),
        ):
            patcher = patch.object(daemon_host, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.control, self.layout = control, layout
        self.restarts: list[tuple[str, ...]] = []

    def kubelet_parent(self) -> None:
        """unarmed() reads the parent as root's: the test's user stands in for root."""
        uid, gid = os.getuid(), os.getgid()
        patcher = patch.object(daemon_host, "layout", return_value={str(self.control): (0, 0, 0o755)})
        if (uid, gid) != (0, 0):
            patcher.start()
            self.addCleanup(patcher.stop)

    def arm(self) -> None:
        for path, _, _, mode in self.layout[1:]:
            path.mkdir()
            path.chmod(mode)
        (self.control / "request" / "request.json").write_bytes(b"{}\n")
        self.state.update(armed=True, code="INTENT_NOT_CURRENT")
        self.state["intent"] = {"intent": daemon_host.INTENT, "etag": "synthetic-etag"}

    def kubectl(self, *args: str) -> CompletedProcess:
        self.restarts.append(args)
        if self.state.get("layout_change") and "restart" in args:
            (self.control / "state").chmod(0o755)
        return CompletedProcess(args, 0)

    def test_unarmed_wants_the_bare_parent_and_an_unarmed_daemon(self):
        self.kubelet_parent()
        self.assertEqual(daemon_host.unarmed(TOKEN), {"parent": "kubelet", "view": "unarmed", "start": "UNARMED"})
        (path, body), (start_path, start) = self.state["posts"]
        self.assertEqual(
            (path, body["intent"], body["token"]), ("/api/v1/hostIntent:set", daemon_host.INTENT, daemon_host.TOKEN)
        )
        self.assertEqual((start_path, start["intent_etag"]), ("/api/v1/hostConverge:start", "synthetic-etag"))
        self.assertNotEqual(start["request_id"], "")

    def test_unarmed_fails_on_anything_else(self):
        self.kubelet_parent()
        for change, code in (
            (lambda: (self.control / "request").mkdir(), "DAEMON_HOST_DRILL_PARENT_NOT_EMPTY"),
            (lambda: self.state.update(plain={"host": {"armed": False}}), "DAEMON_HOST_DRILL_DEFAULT_VIEW_CHANGED"),
            (lambda: self.state.update(armed=True), "DAEMON_HOST_DRILL_NOT_UNARMED"),
            (lambda: self.state.update(code="RELEASE_ACTIVE"), "DAEMON_HOST_DRILL_NOT_UNARMED"),
            (lambda: self.state.update(phase="draining"), "DAEMON_HOST_DRILL_START_NOT_REFUSED"),
            (
                lambda: self.state.update(extra={"agent_request_id": "0" * 8 + "-0000-4000-8000-" + "0" * 12}),
                "DAEMON_HOST_DRILL_START_NOT_REFUSED",
            ),
        ):
            with self.subTest(code=code):
                change()
                with self.assertRaisesRegex(daemon_host.DaemonHostDrillError, "^" + code + "$"):
                    daemon_host.unarmed(TOKEN)
                for path in self.control.iterdir():
                    path.rmdir()
                self.state.clear()
                self.state.update(armed=False, code="UNARMED", posts=[])

    def test_armed_reads_root_through_the_daemon_and_keeps_the_layout_across_a_restart(self):
        self.arm()
        answer = daemon_host.armed(TOKEN, self.kubectl, "synthetic", poll=0)
        self.assertEqual(
            answer,
            {"view": "armed", "agent": "already_converged", "start": "INTENT_NOT_CURRENT", "restart": "layout_kept"},
        )
        self.assertEqual(
            self.restarts,
            [
                ("-n", "synthetic", "rollout", "restart", "deployment/platform-runtime"),
                ("-n", "synthetic", "rollout", "status", "deployment/platform-runtime", "--timeout=300s"),
            ],
        )

    def test_armed_fails_when_a_start_writes_or_the_restart_changes_the_layout(self):
        for change, code in (
            (lambda: self.state.update(writes={"request.json": b"other\n"}), "DAEMON_HOST_DRILL_REQUEST_WRITTEN"),
            (lambda: self.state.update(code="UNARMED"), "DAEMON_HOST_DRILL_NOT_REFUSED_BY_RELEASES"),
            (lambda: self.state.update(layout_change=True), "DAEMON_HOST_DRILL_LAYOUT_CHANGED"),
            (lambda: self.state.update(armed=False), "DAEMON_HOST_DRILL_NOT_ARMED"),
            (lambda: (self.control / "status").chmod(0o755), "DAEMON_HOST_DRILL_LAYOUT"),
        ):
            with self.subTest(code=code):
                self.setUp()
                self.arm()
                change()
                with self.assertRaisesRegex(daemon_host.DaemonHostDrillError, "^" + code + "$"):
                    daemon_host.armed(TOKEN, self.kubectl, "synthetic", poll=0)

    def test_a_daemon_that_does_not_come_back_fails_the_restart(self):
        self.arm()

        def down(*args: str) -> CompletedProcess:
            self.state["down"] = True
            return CompletedProcess(args, 0)

        restarted = "^DAEMON_HOST_DRILL_RESTART_FAILED$"
        with patch.object(daemon_host, "RESTART_TIMEOUT", 0), self.assertRaisesRegex(Exception, restarted):
            daemon_host.armed(TOKEN, down, "synthetic", poll=0)

        self.state["down"] = False

        def failed(*args: str) -> CompletedProcess:
            return CompletedProcess(args, 1)

        with self.assertRaisesRegex(daemon_host.DaemonHostDrillError, "^DAEMON_HOST_DRILL_RESTART_FAILED$"):
            daemon_host.armed(TOKEN, failed, "synthetic", poll=0)


if __name__ == "__main__":
    unittest.main()
