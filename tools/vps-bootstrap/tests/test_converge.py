"""The owner converge on a synthetic host: temporary files, a simulated systemd and K3s, no system operations."""

import argparse
import contextlib
import fcntl
import hashlib
import io
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from collections.abc import Callable, Iterator
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).absolute().parents[3] / "tools/vps-bootstrap"))
import binaries
import bundle_agent
import cluster
import connector_health
import converge
import converge_agent
import host
import node_address
import observer_policy
import prepare
import recover
import runner

import config

# The real unload, for the rollback of a profile whose load failed (the environment otherwise simulates it).
UNLOAD = observer_policy.unload
UNPATCHED_BRIDGE = cluster.bridge
ROOT = Path(__file__).absolute().parents[3]
CONTRACT = ROOT / "contracts/connector-upgrade-v1/fixtures"
SHA = "a" * 40
IMAGES = {
    "newsletter": "ghcr.io/ziyixi/todofy-newsletter@sha256:" + "b" * 64,
    "platform": "ghcr.io/ziyixi/todofy-platform@sha256:" + "c" * 64,
}
LEGACY = "cloudflared-platform.service"
SLOT_A, SLOT_B = "cloudflared-platform@a.service", "cloudflared-platform@b.service"
WATCH = "cloudflared-platform-upgrade.path"
OLD_K3S, NEW_K3S, LATER_K3S = b"synthetic k3s v1.36.2", b"synthetic k3s v1.37.1", b"synthetic k3s v1.38.0"
OLD_CONNECTOR, NEW_CONNECTOR = b"synthetic cloudflared 2026.8.2", b"synthetic cloudflared 2026.9.1"
LATER_CONNECTOR = b"synthetic cloudflared 2026.10.1"
# A build the upgrade bridge committed between the converge's pin and a later release's.
BRIDGED_CONNECTOR = b"synthetic cloudflared 2026.9.4"
KUBELET = {OLD_K3S: "v1.36.2+k3s1", NEW_K3S: "v1.37.1+k3s1", LATER_K3S: "v1.38.0+k3s1"}
CONNECTOR_VERSION = {OLD_CONNECTOR: "2026.8.2", NEW_CONNECTOR: "2026.9.1", LATER_CONNECTOR: "2026.10.1"}
MUTATING = {"start", "stop", "restart", "enable", "disable", "daemon-reload"}


def sha(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


# The host agent a bundle carries here: a synthetic build (converge_agent.command answers its selftest), the real
# units, a production policy of the profile's repository, and the sequence these tests' bundles share.
AGENT = b"synthetic host agent\n"
AGENT_UNITS = ROOT / "tools/vps-bootstrap/host-agent/units"
REPOSITORY_ID = "123456789"
SEQUENCE = 4242
SELFTEST_OK = b'{"code":"SELFTEST_OK","protocol":"host-converge-v1","revision":1}\n'


def with_agent(path: Path, *, agent: bytes = AGENT, sequence: int = SEQUENCE, kind: str = "production") -> Path:
    """The bundle with the host agent's files (bundle_agent.add_agent, as prepare writes them), listed in its
    manifest; files a call before wrote are replaced. A drill bundle is built with the production policy, which the
    drill's own policy then replaces, as the drill does (drill/agent_inputs.py)."""
    manifest = json.loads((path / "manifest.json").read_text())
    inputs = path.parent / (path.name + "-agent-inputs")
    shutil.rmtree(inputs, ignore_errors=True)
    inputs.mkdir()
    (inputs / "host-agent").write_bytes(agent)
    repository = manifest["profile"]["repository"]
    policy = bundle_agent.render_policy("production", repository=repository, repository_id=REPOSITORY_ID, epoch=1)
    (inputs / "trust-policy.json").write_bytes(bundle_agent.encode(policy))
    for name in bundle_agent.FILES:
        (path / name).unlink(missing_ok=True)
    bundle_agent.add_agent(
        path,
        agent=inputs / "host-agent",
        units=AGENT_UNITS,
        policy=inputs / "trust-policy.json",
        sequence=sequence,
        sha=SHA,
        repository=repository,
    )
    if kind == "drill":
        drill = bundle_agent.render_policy(
            kind,
            repository=repository,
            repository_id=REPOSITORY_ID,
            epoch=1,
            ref="refs/heads/drill",
            event_names=("workflow_dispatch",),
        )
        (path / bundle_agent.POLICY).write_bytes(bundle_agent.encode(drill))
    for name in bundle_agent.FILES:
        manifest["files"][name] = sha((path / name).read_bytes())
    (path / "manifest.json").write_text(json.dumps(manifest))
    return path


def pinned_bundle(
    path: Path,
    k3s: bytes,
    connector: bytes,
    *,
    agent: bytes = AGENT,
    sequence: int = SEQUENCE,
    kind: str = "production",
) -> Path:
    """A prepared bundle whose versions.json pins these synthetic builds, with its manifest checksum updated, carrying
    the host agent (with_agent)."""
    prepare.prepare(ROOT, SHA, IMAGES, path)
    versions = json.loads((path / "versions.json").read_text())
    versions["k3s"] = {"version": KUBELET[k3s], "linux_amd64_sha256": sha(k3s)}
    versions["cloudflared"] = {"version": CONNECTOR_VERSION[connector], "linux_amd64_sha256": sha(connector)}
    (path / "versions.json").write_text(json.dumps(versions))
    manifest = json.loads((path / "manifest.json").read_text())
    manifest["files"]["versions.json"] = sha((path / "versions.json").read_bytes())
    (path / "manifest.json").write_text(json.dumps(manifest))
    return with_agent(path, agent=agent, sequence=sequence, kind=kind)


def owner_args(*, rollback: bool, installed_bundle: Path | None, bundle: Path | None) -> argparse.Namespace:
    """The owner's form of converge's arguments, as converge.arguments parses them."""
    return argparse.Namespace(
        rollback=rollback,
        installed_bundle=installed_bundle,
        bundle=bundle,
        arm=None,
        intent=None,
        lock_fd=None,
        echo_fd=None,
    )


def with_units(path: Path, extra: bytes, names: tuple[str, ...]) -> Path:
    """The bundle with these slot units changed (a later release's units), its manifest checksums updated."""
    manifest = json.loads((path / "manifest.json").read_text())
    for name in names:
        unit = path / "units" / name
        unit.write_bytes(unit.read_bytes() + extra)
        manifest["files"]["units/" + name] = sha(unit.read_bytes())
    (path / "manifest.json").write_text(json.dumps(manifest))
    return path


HELPER_UNIT = "cloudflared-platform-upgrade.service"
HELPER = b"synthetic connector-upgrade helper"
# The upgrade units and Python helper a bundle carried before the upgrade bridge (contracts/connector-upgrade-v1).
EARLIER_WATCH = """[Unit]
Description=Watch personal cloud connector A/B upgrade request
[Path]
PathChanged=/var/lib/personal-cloud/connector-upgrade/request.json
Unit=cloudflared-platform-upgrade.service
[Install]
WantedBy=multi-user.target
"""
EARLIER_HELPER_UNIT = """[Unit]
Description=Personal cloud connector A/B slot upgrade
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -E -s /usr/local/libexec/personal-cloud/upgrade-connector.py
"""
EARLIER_HELPER = b"# synthetic Python upgrade helper\n"


def manifested(path: Path, files: dict[str, bytes]) -> Path:
    """The bundle with these files written and its manifest checksums updated."""
    manifest = json.loads((path / "manifest.json").read_text())
    for name, content in files.items():
        (path / name).write_bytes(content)
        manifest["files"][name] = sha(content)
    (path / "manifest.json").write_text(json.dumps(manifest))
    return path


def before_bridge(path: Path) -> Path:
    """A bundle as releases before the upgrade bridge rendered it: the Python helper and its watch."""
    return manifested(
        path,
        {
            "units/" + WATCH: EARLIER_WATCH.encode(),
            "units/" + HELPER_UNIT: EARLIER_HELPER_UNIT.encode(),
            "installer/connector_upgrade.py": EARLIER_HELPER,
        },
    )


def with_helper(path: Path) -> Path:
    """The bundle with the static upgrade helper Bazel builds (installer/connector-upgrade)."""
    return manifested(path, {"installer/" + cluster.HELPER: HELPER})


class Clock:
    """converge's time: each sleep only moves the clock on."""

    def __init__(self) -> None:
        self.now = 0.0
        self.slept: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.now += seconds


class Response(io.BytesIO):
    def geturl(self):
        return "https://release-assets.githubusercontent.com/synthetic-public-asset"


class Systemd:
    """Unit states, the unit files each unit needs, and every call in order (with the host's state at the time)."""

    def __init__(self, units: dict[str, dict[str, bool]]):
        self.units = units
        self.calls: list[tuple[str, ...]] = []
        self.failing: set[tuple[str, str]] = set()
        # Calls that fail every time until cleared, and calls cut off before they do anything (a closed session).
        self.broken: set[tuple[str, str]] = set()
        self.interrupts: set[tuple[str, str]] = set()
        # What else happens right after a call (a helper the watch started just before it stopped).
        self.after: dict[tuple[str, str], Callable[[], None]] = {}
        self.stays_inactive: set[str] = set()
        # Running units that answer `activating` (restarting after they exited), always or for their next answers.
        self.activating: set[str] = set()
        self.blips: dict[str, int] = {}
        # The K3s build that runs, and each build a K3s restart started; units that stop while K3s restarts.
        self.k3s: bytes | None = None
        self.restarted: list[bytes] = []
        self.stopped_by_k3s: set[str] = set()
        # K3s's starts since boot (each start a new systemd invocation), and whether systemd cannot say how it runs.
        self.k3s_starts = 1
        self.invocation_unknown = False

    def unit_file(self, unit: str) -> Path | None:
        if unit == "k3s.service":
            return None
        name = "cloudflared-platform@.service" if "@" in unit else unit
        return cluster.SYSTEMD / name

    def known(self, unit: str) -> bool:
        path = self.unit_file(unit)
        return path is None or path.exists()

    def state(self, unit: str) -> dict[str, bool]:
        return self.units.setdefault(unit, {"enabled": False, "active": False})

    def query(self, verb: str, unit: str) -> CompletedProcess:
        state = self.state(unit)
        if verb == "is-enabled":
            answer = ("enabled" if state["enabled"] else "disabled") if self.known(unit) else ""
        elif not state["active"]:
            answer = "inactive"
        elif unit in self.activating:
            answer = "activating"
        elif self.blips.get(unit, 0) > 0:
            self.blips[unit] -= 1
            answer = "activating"
        else:
            answer = "active"
        return CompletedProcess([], 0 if answer in {"enabled", "active"} else 3, answer.encode() + b"\n", b"")

    def show(self, argv, check):
        """K3s's InvocationID and ActiveState, as `systemctl show` prints them; a systemd that cannot say fails."""
        if self.invocation_unknown:
            if check:
                raise config.BootstrapError("SYSTEM_COMMAND_FAILED")
            return CompletedProcess(argv, 1, b"", b"")
        active = self.state(argv[-1])["active"]
        values = {"ActiveState": "active" if active else "inactive", "InvocationID": format(self.k3s_starts, "032x")}
        properties = [item.removeprefix("--property=") for item in argv if item.startswith("--property=")]
        return CompletedProcess(argv, 0, "".join(f"{name}={values[name]}\n" for name in properties).encode(), b"")

    def change(self, verb: str, now: bool, unit: str) -> None:
        state = self.state(unit)
        if verb in {"enable", "disable"}:
            state["enabled"] = verb == "enable"
            if now:
                state["active"] = verb == "enable"
        else:
            state["active"] = verb != "stop"
        if unit in self.stays_inactive:
            state["active"] = False
        if verb == "restart" and unit == "k3s.service":
            self.k3s = cluster.BINARY.read_bytes()
            self.restarted.append(self.k3s)
            self.k3s_starts += 1
            for stopped in self.stopped_by_k3s:
                self.state(stopped)["active"] = False

    def __call__(self, argv, *, data=None, timeout=60, check=True):
        # converge.py runs systemctl by its absolute path only.
        if argv[0] != "/usr/bin/systemctl":
            raise AssertionError(argv)
        verb, *rest = argv[1:]
        if verb in {"is-active", "is-enabled"}:
            return self.query(verb, rest[-1])
        if verb == "show":
            return self.show(argv, check)
        unit = rest[-1] if rest else ""
        if (verb, unit) in self.interrupts:
            self.interrupts.discard((verb, unit))
            raise KeyboardInterrupt
        self.calls.append((verb, *rest, "legacy-active" if self.state(LEGACY)["active"] else "legacy-inactive"))
        # A listed failure happens once; starting or enabling a unit without its file always fails.
        failed = (verb, unit) in self.failing or (verb, unit) in self.broken
        self.failing.discard((verb, unit))
        if verb in {"start", "restart", "enable"} and not self.known(unit):
            failed = True
        if not failed and verb not in {"daemon-reload", "reset-failed"}:
            self.change(verb, "--now" in rest, unit)
        if (verb, unit) in self.after:
            self.after.pop((verb, unit))()
        if failed and check:
            raise config.BootstrapError("SYSTEM_COMMAND_FAILED")
        return CompletedProcess(argv, 1 if failed else 0, b"", b"")

    def mutations(self) -> list[tuple[str, ...]]:
        return [call for call in self.calls if call[0] in MUTATING]


class Harness(unittest.TestCase):
    """A synthetic host, its simulated systemd and K3s, and converge's environment; test_converge_agent and
    test_converge_v2 build on it too."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        # Resolved: host.real_path refuses a temporary directory reached through a symlink.
        self.base = Path(temporary.name).resolve()
        self.root = self.base / "host"
        self.installed = pinned_bundle(self.base / "installed", OLD_K3S, OLD_CONNECTOR)
        self.bundle = pinned_bundle(self.base / "bundle", NEW_K3S, NEW_CONNECTOR)
        self.downloads = {"cloudflared": NEW_CONNECTOR, "k3s": NEW_K3S}
        self.opened: list[str] = []
        self.health: dict[str, list[object]] = {}
        self.checks: list[tuple[str, bool, str]] = []
        self.node_ready = True
        self.profile = (self.bundle / "units" / observer_policy.PROFILE).read_bytes()
        self.policy_loads: list[bytes] = []
        # The profile loads that fail, counted from the first.
        self.policy_failing: set[int] = set()
        self.policy_calls = 0
        self.clock = Clock()
        # Whether the host already runs the bundle's agent (common_host), and each selftest the run asked for.
        self.agent_installed = True
        self.selftests: list[tuple[str, bytes]] = []
        self.failing_agents: set[bytes] = set()
        self.failing_paths: set[str] = set()
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.paths()

    def paths(self) -> None:
        self.connector = self.root / "usr/local/libexec/personal-cloud/cloudflared"
        self.var = self.root / "var/lib"
        for target, name, value in (
            (binaries, "CONNECTOR", self.connector),
            (connector_health, "ACTIVE_SLOT_FILE", self.connector.parent / "active-slot"),
            (cluster, "SYSTEMD", self.root / "etc/systemd/system"),
            (recover, "SYSTEMD", self.root / "etc/systemd/system"),
            (cluster, "BINARY", self.root / "usr/local/bin/k3s"),
            (cluster, "UPGRADE_CONTROL", self.root / "var/lib/personal-cloud/connector-upgrade"),
            (observer_policy, "DESTINATION", self.root / "etc/apparmor.d" / observer_policy.PROFILE),
            (converge, "STATE", self.root / "var/lib/personal-cloud/converge"),
            (recover, "TOKEN", self.root / "etc/cloudflared/platform-token"),
            (recover, "CONVERGE_MARKER", self.root / "etc/rancher/k3s/personal-cloud-converge.json"),
            (node_address, "SYSTEMD", self.root / "etc/systemd/system"),
            (node_address, "K3S", self.root / "etc/rancher/k3s"),
            (host, "HOST_LOCK", self.root / "var/lib/personal-cloud/host.lock"),
            # The lock file's owner as the run's fstat reads it: this test's user stands in for root.
            (host, "LOCK_UID", os.getuid()),
            (converge_agent, "CONTROL", self.root / "var/lib/personal-cloud/host-converge"),
            # Root and the release daemon's user and group, as the agent's files and directories are owned: this test's.
            (converge_agent, "ROOT_UID", os.getuid()),
            (converge_agent, "ROOT_GID", os.getgid()),
            (converge_agent, "DAEMON_UID", os.getuid()),
            (converge_agent, "DAEMON_GID", os.getgid()),
        ):
            self.stack.enter_context(patch.object(target, name, value))

    # Hosts -------------------------------------------------------------------------------------------------------

    def write(self, path: Path, content: bytes, mode: int = 0o644) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        path.chmod(mode)

    def common_host(self, k3s: bytes) -> None:
        self.root.mkdir(mode=0o755)
        directories = (cluster.SYSTEMD, self.connector.parent, cluster.BINARY.parent, recover.TOKEN.parent)
        for path in (*directories, recover.CONVERGE_MARKER.parent, self.var):
            path.mkdir(parents=True, exist_ok=True, mode=0o755)
        self.write(cluster.BINARY, k3s, 0o755)
        self.write(recover.TOKEN, b"synthetic connector token", 0o600)
        self.write(observer_policy.DESTINATION, self.profile)
        # K3s's unit and configuration as the install wrote them (cluster.start), which the bundle renders alike.
        for name, path, mode in node_address.k3s_files():
            if name in converge.K3S_FILES:
                self.write(path, (self.installed / "units" / name).read_bytes(), mode)
        if self.agent_installed:
            self.agent_host(self.bundle)

    def agent_host(self, bundle: Path) -> None:
        """The host agent as an arm or converge put it in place from `bundle`: its directories, files and record."""
        for path, _, _, mode in converge_agent.layout():
            path.mkdir(parents=True, exist_ok=True)
            path.chmod(mode)
        for name, (source, _, mode) in converge_agent.COMPONENTS.items():
            self.write(converge_agent.destination(name), (bundle / source).read_bytes(), mode)
        agent = converge_agent.bundled(bundle, converge.load_bundle(bundle))
        self.write(converge_agent.installed_path(), bundle_agent.encode(agent.record()), 0o600)

    def pre_ab_host(self, *, k3s: bytes = OLD_K3S, connector: bytes = OLD_CONNECTOR) -> Systemd:
        """A host installed before the slots: one connector unit running the compatibility copy."""
        self.common_host(k3s)
        self.write(self.connector, connector, 0o755)
        legacy = cluster.unit_text(self.installed, LEGACY, str(self.connector))
        self.write(cluster.SYSTEMD / LEGACY, legacy)
        return self.systemd({LEGACY: {"enabled": True, "active": True}})

    def ab_host(self, *, k3s: bytes = NEW_K3S, connector: bytes = NEW_CONNECTOR, slot: str = "a") -> Systemd:
        """A host a fresh install laid out (cluster.py), with `connector` in the active slot."""
        self.common_host(k3s)
        self.write(self.connector, connector, 0o755)
        root = self.connector.parent
        with self.privileged():
            cluster.slot_layout(self.installed, root)
            cluster.slot_binary(root, slot, connector)
            cluster.activate_slot(root, slot)
            cluster.slot_units(self.installed, str(self.connector))
        unit = SLOT_A if slot == "a" else SLOT_B
        return self.systemd({unit: {"enabled": True, "active": True}, WATCH: {"enabled": True, "active": True}})

    def ab_host_before_bridge(self) -> Systemd:
        """An A/B host installed before the upgrade bridge: the Python helper beside the slots, its watch on the control
        directory's request.json, no request, status or state directory, no marker and no history."""
        self.installed = before_bridge(self.installed)
        fake = self.ab_host()
        for name, *_ in cluster.UPGRADE_DIRECTORIES:
            shutil.rmtree(cluster.UPGRADE_CONTROL / name)
        self.write(self.connector.parent / "upgrade-connector.py", EARLIER_HELPER, 0o755)
        return fake

    def systemd(self, units: dict[str, dict[str, bool]]) -> Systemd:
        self.fake = Systemd({**units, "k3s.service": {"enabled": True, "active": True}})
        self.fake.k3s = cluster.BINARY.read_bytes()
        return self.fake

    def fingerprint(self) -> tuple[dict[str, object], dict[str, dict[str, bool]]]:
        """Every path under the host with its bytes and mode, and the units' states."""
        files: dict[str, object] = {}
        for path in sorted(self.root.rglob("*")):
            mode = path.lstat().st_mode & 0o7777
            files[str(path.relative_to(self.root))] = (path.read_bytes() if path.is_file() else None, mode)
        units = {
            unit: self.fake.query("is-enabled", unit).stdout + self.fake.query("is-active", unit).stdout
            for unit in (LEGACY, SLOT_A, SLOT_B, WATCH)
        }
        return files, units

    # Fakes -------------------------------------------------------------------------------------------------------

    @contextlib.contextmanager
    def privileged(self) -> Iterator[None]:
        """Root's view: every path is root's, and paths above the host are not group or world writable."""
        original = Path.stat

        def stat(path, *, follow_symlinks=True):
            values = list(original(path, follow_symlinks=follow_symlinks))
            values[4] = 0
            if path != self.root and self.root not in path.parents:
                values[0] = (values[0] & ~0o022) | 0o001
            return os.stat_result(values)

        with patch.object(Path, "stat", stat), patch.object(os, "chown"), patch.object(os, "fchown"):
            yield

    def opener(self) -> Mock:
        def open_url(url, timeout):
            name = "k3s" if "k3s-io" in url else "cloudflared"
            self.opened.append(url)
            return Response(self.downloads[name])

        opener = Mock()
        opener.open.side_effect = open_url
        return opener

    def healthy(self, slot, *, timeout, is_active_fn):
        unit = "cloudflared-platform@" + slot + ".service"
        answers = self.health.get(slot, [])
        answer = answers.pop(0) if answers else True
        if isinstance(answer, BaseException):
            raise answer
        if callable(answer):
            answer = answer()
        ok = bool(is_active_fn(unit)) and answer
        self.checks.append((slot, ok, "legacy-active" if self.fake.state(LEGACY)["active"] else "legacy-inactive"))
        self.fake.calls.append(("health", slot, "ok" if ok else "failed"))
        return (True, "OK") if ok else (False, "UNIT_NOT_ACTIVE" if not is_active_fn(unit) else "READY_NOT_200")

    def node_object(self, node):
        if self.fake.k3s is None:
            return None
        ready = "True" if self.node_ready else "False"
        kubelet = KUBELET.get(self.fake.k3s, "unknown")
        return {"status": {"conditions": [{"type": "Ready", "status": ready}], "nodeInfo": {"kubeletVersion": kubelet}}}

    def until(self, check, code):
        value = node_address.succeeds(check)
        if not value:
            raise config.BootstrapError(code)
        return value

    def load_policy(self):
        self.policy_calls += 1
        if self.policy_calls - 1 in self.policy_failing:
            raise config.BootstrapError("OBSERVER_POLICY_NOT_ENFORCING")
        self.policy_loads.append(observer_policy.DESTINATION.read_bytes())

    @contextlib.contextmanager
    def environment(self) -> Iterator[None]:
        with contextlib.ExitStack() as stack:
            stack.enter_context(self.privileged())
            for target, name, value in (
                (converge.os, "geteuid", lambda: 0),
                (converge, "__file__", str(self.bundle / "installer/converge.py")),
                (converge.host, "bootstrap_completed", lambda sha256: True),
                (converge.node_address, "supported", lambda: None),
                (converge.recover, "accepted_release", lambda profile, public: {}),
                (converge, "command", self.fake),
                (converge_agent, "command", self.agent_command),
                (binaries.urllib.request, "build_opener", lambda *handlers: self.opener()),
                (connector_health, "wait_slot_healthy", self.healthy),
                (node_address, "api_ready", lambda: True),
                (node_address, "node_object", self.node_object),
                (node_address, "until", self.until),
                (observer_policy, "preflight", lambda bundle: self.profile),
                (observer_policy, "load", self.load_policy),
                (observer_policy, "unload", lambda: self.policy_loads.append(b"")),
                (converge, "event", lambda phase, status: None),
                (converge, "time", self.clock),
                # Root's committed history, read through its descriptor (fstat), is this test's user's file here.
                (cluster, "HISTORY_UID", os.getuid()),
            ):
                stack.enter_context(patch.object(target, name, value))
            yield

    def agent_command(self, argv, *, data=None, timeout=60, check=True):
        """converge_agent's programs: systemctl (the simulated systemd) and the agent's selftest, which a build in
        failing_agents fails."""
        if argv[0] == runner.SYSTEMCTL:
            return self.fake(argv, data=data, timeout=timeout, check=check)
        if argv[1:3] != ["selftest", "--policy"] or len(argv) != 4:
            raise AssertionError(argv)
        build = Path(argv[0]).read_bytes()
        self.selftests.append((argv[0], build))
        if build in self.failing_agents or argv[0] in self.failing_paths:
            return CompletedProcess(argv, 1, b'{"code":"SELFTEST_LAYOUT_INVALID","protocol":"host-converge-v1"}\n', b"")
        return CompletedProcess(argv, 0, SELFTEST_OK, b"")

    def run_converge(self) -> dict[str, object]:
        with self.environment():
            return converge.converge(self.installed, self.bundle)

    def reset_host(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)


class Converge(Harness):
    # The upgrade bridge ---------------------------------------------------------------------------------------------

    def test_a_host_installed_before_the_bridge_moves_to_it_without_a_slot_switch(self):
        self.ab_host_before_bridge()
        # The release that carries the bridge already ran: kubelet made the daemon's mounts, root's and 0755.
        for name in ("request", "status"):
            (cluster.UPGRADE_CONTROL / name).mkdir(mode=0o755)
        self.bundle = with_helper(self.bundle)
        with self.environment(), patch.object(cluster, "bridge", self.bridge):
            result = converge.converge(self.installed, self.bundle)
            owners = {call.args[0]: call.args[1:] for call in os.chown.call_args_list}
        self.assertEqual(
            result,
            {
                "event": "vps_host_converge",
                "status": "converged",
                "slot": "a",
                "layout": "updated",
                "connector": "current",
                "k3s": "current",
                "observer_policy": "current",
                "agent": "current",
            },
        )
        root = self.connector.parent
        for name in cluster.SLOT_UNITS:
            self.assertEqual((cluster.SYSTEMD / name).read_bytes(), converge.slot_unit_text(self.bundle, name))
        helper = root / cluster.HELPER
        self.assertEqual((helper.read_bytes(), helper.stat().st_mode & 0o777), (HELPER, 0o755))
        self.assertFalse((root / "upgrade-connector.py").exists())
        for name, uid, gid, mode in cluster.UPGRADE_DIRECTORIES:
            path = cluster.UPGRADE_CONTROL / name
            self.assertEqual((path.stat().st_mode & 0o777, owners[path]), (mode, (uid, gid)), name)
        self.assertEqual(cluster.protocol_marker().read_bytes(), b"connector-upgrade-v1\n")
        self.assertEqual(
            json.loads(cluster.committed_history().read_text())["committed"],
            [{"sha256": sha(NEW_CONNECTOR), "version": CONNECTOR_VERSION[NEW_CONNECTOR]}],
        )
        self.assertEqual(cluster.committed_history().stat().st_mode & 0o777, 0o600)
        # Only the watch restarts, on its new file; the slot that runs keeps running (its template did not change).
        calls = self.fake.calls
        self.assertNotIn(SLOT_B, {call[1] for call in calls if len(call) > 2})
        self.assertEqual(self.fake.units[SLOT_A], {"enabled": True, "active": True})
        restarted = calls.index(("restart", WATCH, "legacy-inactive"))
        self.assertLess(restarted, calls.index(("bridge",)))
        recorded = json.loads(recover.CONVERGE_MARKER.read_text())
        for name in (WATCH, HELPER_UNIT):
            self.assertEqual(recorded[name], sha(converge.slot_unit_text(self.bundle, name)))
        # The next run finds the host converged.
        self.fake.calls.clear()
        self.assertEqual(self.run_converge()["status"], "already_converged")
        self.assertEqual(self.fake.mutations(), [])

    def bridge(self, bundle: Path) -> None:
        self.fake.calls.append(("bridge",))
        UNPATCHED_BRIDGE(bundle)

    def cut_off_helper_run(self) -> tuple[Path, list[Path]]:
        """A bridged, converged host whose upgrade helper was cut off (its unit's timeout, a reboot) while it waited for
        confirmation: slot a, the pin, stopped; a later candidate runs in slot b, whose earlier binary and a download
        are kept aside; the helper's state names the pending run (the contract's run-pending.json)."""
        self.bundle = with_helper(self.bundle)
        self.ab_host()
        self.assertEqual(self.run_converge()["status"], "converged")
        slot_b = self.connector.parent / "slots/b"
        self.write(slot_b / "cloudflared", LATER_CONNECTOR, 0o755)
        leftovers = [slot_b / "cloudflared.previous", slot_b / ".cloudflared.download"]
        self.write(leftovers[0], OLD_CONNECTOR, 0o755)
        self.write(leftovers[1], LATER_CONNECTOR[:9], 0o755)
        state = cluster.run_state()
        self.write(state, (CONTRACT / "run-pending.json").read_bytes(), 0o600)
        self.fake.units[SLOT_A] = {"enabled": True, "active": False}
        self.fake.units[SLOT_B] = {"enabled": False, "active": True}
        self.fake.calls.clear()
        return state, leftovers

    def test_a_run_the_helper_left_pending_is_settled_so_its_next_run_moves_nothing(self):
        state, leftovers = self.cut_off_helper_run()
        result = self.run_converge()
        self.assertEqual((result["status"], result["slot"], result["connector"]), ("converged", "a", "current"))
        # The pending run is dropped, its attempts and answers kept: the helper's next run puts nothing back
        # (connector-upgrade's TestARunStateTheConvergeSettledPutsNothingBack reads the same bytes).
        self.assertEqual(state.read_bytes(), (CONTRACT / "run-settled.json").read_bytes())
        self.assertEqual(state.stat().st_mode & 0o777, 0o600)
        self.assertEqual([path.exists() for path in leftovers], [False, False])
        self.assertEqual(self.fake.units[SLOT_A], {"enabled": True, "active": True})
        self.assertEqual(self.fake.units[SLOT_B], {"enabled": False, "active": False})
        self.assertEqual(self.fake.units[WATCH], {"enabled": True, "active": True})
        # No helper run while the converge moved the connector: the watch stopped first, and started last.
        calls = [call[:2] for call in self.fake.calls]
        self.assertEqual(calls[:2], [("stop", WATCH), ("reset-failed", cluster.HELPER_SERVICE)])
        self.assertLess(calls.index(("disable", "--now")), calls.index(("start", WATCH)))
        self.assertEqual(self.run_converge()["status"], "already_converged")

    def test_a_rollback_puts_the_helper_s_pending_run_back_as_it_was(self):
        state, leftovers = self.cut_off_helper_run()
        original = self.fingerprint()
        self.health["a"] = [False]
        with self.environment(), self.assertRaises(converge.Undone) as raised:
            converge.converge(self.installed, self.bundle)
        self.assertEqual((str(raised.exception), raised.exception.remaining), ("CONVERGE_SLOT_READY_NOT_200", []))
        self.assertEqual(self.fingerprint(), original)
        self.assertEqual(state.read_bytes(), (CONTRACT / "run-pending.json").read_bytes())
        self.assertEqual([path.exists() for path in leftovers], [True, True])

    def test_a_running_upgrade_helper_stops_the_converge(self):
        helper = cluster.HELPER_SERVICE
        self.ab_host(connector=OLD_CONNECTOR)
        original = self.fingerprint()
        self.fake.units[helper] = {"enabled": False, "active": True}
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "HELPER_RUNNING"):
            converge.converge(self.installed, self.bundle)
        self.assertEqual((self.fake.mutations(), self.opened), ([], []))
        self.assertEqual(self.fingerprint(), original)

    def test_a_helper_started_since_the_check_stops_the_converge_before_it_keeps_anything(self):
        helper = cluster.HELPER_SERVICE
        for case in ("watch_started_again", "watch_does_not_start_again"):
            with self.subTest(case=case):
                self.reset_host()
                self.ab_host(connector=OLD_CONNECTOR)
                slot_b = self.connector.parent / "slots/b/cloudflared"
                helped: list[dict[str, object]] = []

                # A request the watch saw just before the converge stopped it: the helper runs, and has done what a
                # run at its health gate has (the release's build in slot b, its pending run, slot b started).
                def started(slot_b: Path = slot_b, helped: list[dict[str, object]] = helped) -> None:
                    self.fake.state(helper).update(active=True)
                    self.write(slot_b, LATER_CONNECTOR, 0o755)
                    self.write(cluster.run_state(), (CONTRACT / "run-pending.json").read_bytes(), 0o600)
                    self.fake.units[SLOT_B] = {"enabled": False, "active": True}
                    state = str(converge.STATE.relative_to(self.root))
                    helped.append({key: item for key, item in self.fingerprint()[0].items() if state not in key})

                self.fake.after[("stop", WATCH)] = started
                if case == "watch_does_not_start_again":
                    self.fake.failing = {("start", WATCH)}
                with self.environment(), self.assertRaises(config.BootstrapError) as raised:
                    converge.converge(self.installed, self.bundle)
                self.assertEqual(str(raised.exception), "CONVERGE_UPGRADE_HELPER_RUNNING")
                # Refused before the run surveyed, downloaded or kept anything: nothing is put back under the helper,
                # whose files and slot stay as it left them; only the watch it stopped starts again.
                self.assertEqual(self.fingerprint()[0], helped[0])
                self.assertFalse(converge.STATE.exists())
                self.assertEqual(self.opened, [])
                self.assertEqual(self.fake.units[SLOT_B], {"enabled": False, "active": True})
                self.assertTrue(self.fake.units[helper]["active"])
                self.assertEqual([call[:2] for call in self.fake.mutations()], [("stop", WATCH), ("start", WATCH)])
                if case == "watch_started_again":
                    self.assertIs(type(raised.exception), config.BootstrapError)
                    self.assertEqual(self.fake.units[WATCH], {"enabled": True, "active": True})
                else:
                    self.assertEqual(raised.exception.remaining, [WATCH])
                    with self.environment(), patch.object(converge, "converge", side_effect=raised.exception):
                        result = converge.outcome(owner_args(rollback=False, installed_bundle=None, bundle=None))
                    self.assertEqual((result["status"], result["remaining"]), ("failed", [WATCH]))

    # The shared host lock and the fixed environment ----------------------------------------------------------------

    def lock_takable(self) -> bool:
        """Whether another party could take the host lock now."""
        descriptor = os.open(host.HOST_LOCK, os.O_RDONLY)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        finally:
            os.close(descriptor)
        return True

    @contextlib.contextmanager
    def lock_held(self) -> Iterator[None]:
        """The host lock held by another party (the upgrade helper, the install or recovery)."""
        descriptor = os.open(host.HOST_LOCK, os.O_RDONLY)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(descriptor)

    def test_the_whole_run_holds_the_host_lock_it_creates(self):
        self.ab_host(connector=OLD_CONNECTOR)
        self.assertFalse(host.HOST_LOCK.exists())
        free: list[bool] = []
        self.fake.after[("stop", WATCH)] = lambda: free.append(self.lock_takable())
        args = owner_args(rollback=False, installed_bundle=self.installed, bundle=self.bundle)
        with self.environment():
            result = converge.outcome(args)
            owners = [call.args[1:] for call in os.fchown.call_args_list]
        self.assertEqual(result["status"], "converged")
        # Created root's, 0644 and empty; held while the run changed the host, and free once it ended.
        self.assertEqual((host.HOST_LOCK.read_bytes(), host.HOST_LOCK.stat().st_mode & 0o777), (b"", 0o644))
        self.assertIn((host.LOCK_UID, host.LOCK_UID), owners)
        self.assertEqual(free, [False])
        self.assertTrue(self.lock_takable())

    def test_a_host_lock_held_elsewhere_refuses_a_run_and_a_rollback_before_any_change(self):
        self.ab_host(connector=OLD_CONNECTOR)
        with self.environment():
            host.ensure_host_lock()
        original = self.fingerprint()
        for rollback in (False, True):
            args = owner_args(rollback=rollback, installed_bundle=self.installed, bundle=self.bundle)
            with self.subTest(rollback=rollback), self.environment(), self.lock_held():
                result = converge.outcome(args)
            self.assertEqual(
                result, {"event": "vps_host_converge", "status": "refused", "error_code": "CONVERGE_HOST_BUSY"}
            )
        self.assertEqual((self.fake.calls, self.opened), ([], []))
        self.assertEqual(self.fingerprint(), original)
        # A lock file that is not root's regular file refuses the run as well.
        host.HOST_LOCK.unlink()
        host.HOST_LOCK.mkdir()
        with self.environment():
            result = converge.outcome(owner_args(rollback=False, installed_bundle=self.installed, bundle=self.bundle))
        self.assertEqual((result["status"], result["error_code"]), ("refused", "HOST_LOCK_INVALID"))
        self.assertEqual(self.fake.calls, [])

    def test_a_helper_started_while_the_run_holds_the_lock_gets_time_to_answer_busy(self):
        helper = cluster.HELPER_SERVICE
        self.ab_host(connector=OLD_CONNECTOR)

        # The watch saw a release's request just before it stopped: the helper starts, finds the lock taken, answers
        # HOST_BUSY and exits a moment later (a oneshot is `activating` while it runs).
        def started() -> None:
            self.fake.state(helper).update(active=True)
            self.fake.activating.add(helper)

        sleep = self.clock.sleep

        def exits(seconds: float) -> None:
            sleep(seconds)
            self.fake.state(helper).update(active=False)

        self.fake.after[("stop", WATCH)] = started
        with patch.object(self.clock, "sleep", exits):
            result = self.run_converge()
        self.assertEqual(result["status"], "converged")
        self.assertEqual(self.clock.slept[:1], [1])
        # One that is still running after the wait stops the run, as before.
        self.reset_host()
        self.ab_host(connector=OLD_CONNECTOR)
        self.fake.after[("stop", WATCH)] = started
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_UPGRADE_HELPER_RUNNING"):
            converge.converge(self.installed, self.bundle)
        self.assertGreaterEqual(sum(self.clock.slept), converge.HELPER_IDLE_SECONDS)

    def test_converge_runs_systemctl_by_path_with_the_fixed_environment(self):
        # Its own calls and the observer profile's checks, which it reaches before any change (reviewed) and in place.
        for name in ("converge.py", "observer_policy.py"):
            self.assertNotIn('"systemctl"', (ROOT / "tools/vps-bootstrap" / name).read_text(), name)
        self.assertEqual(
            (converge.SYSTEMCTL, converge.FIXED_PATH), ("/usr/bin/systemctl", "/usr/sbin:/usr/bin:/sbin:/bin")
        )
        # Every child the run starts gets that PATH alone, whatever the run's own environment holds.
        with (
            patch.dict(os.environ, {"PATH": str(self.base), "SYNTHETIC": "1"}),
            patch.object(runner.subprocess, "run", return_value=CompletedProcess([], 0, b"", b"")) as run,
        ):
            runner.command([converge.SYSTEMCTL, "daemon-reload"])
        self.assertEqual(run.call_args.kwargs["env"], {"PATH": converge.FIXED_PATH, "LANG": "C.UTF-8"})
        seen: list[str] = []

        def outcome(args):
            seen.append(os.environ["PATH"])
            return {"event": "vps_host_converge", "status": "already_converged"}

        argv = ["converge.py", "--installed-bundle", str(self.installed), "--bundle", str(self.bundle)]
        with (
            patch.dict(os.environ, {"PATH": str(self.base) + ":/usr/bin"}),
            patch.object(sys, "argv", argv),
            patch.object(converge.signal, "signal"),
            patch.object(converge, "outcome", outcome),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(converge.main(), 0)
        self.assertEqual(seen, ["/usr/sbin:/usr/bin:/sbin:/bin"])

    # The upgrade bridge's committed history ---------------------------------------------------------------------------

    def test_a_connector_pin_below_the_bridge_s_history_stops_before_any_change(self):
        pin = {"sha256": sha(NEW_CONNECTOR), "version": CONNECTOR_VERSION[NEW_CONNECTOR]}
        later = {"sha256": sha(LATER_CONNECTOR), "version": CONNECTOR_VERSION[LATER_CONNECTOR]}
        conflict = {"sha256": sha(BRIDGED_CONNECTOR), "version": pin["version"]}
        cases = (
            ("a later build committed", cluster.history_bytes([pin, later]), 0o600, "DOWNGRADE_REVIEW_REQUIRED"),
            (
                "the pin's version, another build",
                cluster.history_bytes([conflict]),
                0o600,
                "SHA_CONFLICT_REVIEW_REQUIRED",
            ),
            ("not the contract's form", b'{"committed":[],"protocol":"other"}', 0o600, "HISTORY_INVALID"),
            ("not root's 0600 file", cluster.history_bytes([pin]), 0o644, "HISTORY_INVALID"),
            (
                "the pin's version zero-padded, another build",
                cluster.history_bytes([{**conflict, "version": pin["version"].replace(".9.", ".09.")}]),
                0o600,
                "SHA_CONFLICT_REVIEW_REQUIRED",
            ),
        )
        for name, content, mode, code in cases:
            with self.subTest(name):
                self.reset_host()
                self.ab_host(connector=OLD_CONNECTOR)
                self.write(cluster.committed_history(), content, mode)
                original = self.fingerprint()
                with self.environment(), self.assertRaises(config.BootstrapError) as raised:
                    converge.converge(self.installed, self.bundle)
                self.assertEqual(str(raised.exception), "CONVERGE_CONNECTOR_" + code)
                self.assertEqual((self.fake.mutations(), self.opened), ([], []))
                self.assertEqual(self.fingerprint(), original)
        # A symlink in the history's place is not read.
        self.reset_host()
        self.ab_host(connector=OLD_CONNECTOR)
        self.write(self.base / "elsewhere.json", cluster.history_bytes([pin]), 0o600)
        cluster.committed_history().symlink_to(self.base / "elsewhere.json")
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_CONNECTOR_HISTORY_INVALID"):
            converge.converge(self.installed, self.bundle)
        # An earlier committed build is no constraint: the run converges and the history names the pin last.
        self.reset_host()
        self.ab_host(connector=OLD_CONNECTOR)
        self.bundle = with_helper(self.bundle)
        earlier = {"sha256": sha(OLD_CONNECTOR), "version": CONNECTOR_VERSION[OLD_CONNECTOR]}
        self.write(cluster.committed_history(), cluster.history_bytes([earlier]), 0o600)
        self.assertEqual(self.run_converge()["status"], "converged")
        self.assertEqual(json.loads(cluster.committed_history().read_bytes())["committed"], [earlier, pin])

    def test_a_run_cut_off_while_it_downloads_leaves_rollback_the_watch_to_start(self):
        self.ab_host(connector=OLD_CONNECTOR)
        original = self.fingerprint()

        def cut_off(versions, before):
            raise KeyboardInterrupt

        # Killed during the downloads: neither its working directory nor the watch it stopped came back.
        with (
            self.environment(),
            patch.object(converge, "stage", cut_off),
            patch.object(converge, "discard"),
            patch.object(converge, "watch_back", return_value=[]),
            self.assertRaises(KeyboardInterrupt),
        ):
            converge.converge(self.installed, self.bundle)
        self.assertEqual(self.fake.units[WATCH], {"enabled": True, "active": False})
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_PREVIOUS_RUN_INCOMPLETE"):
            converge.converge(self.installed, self.bundle)
        with self.environment():
            self.assertEqual(converge.rollback(), {"event": "vps_host_converge", "status": "rolled_back"})
        self.assertEqual(self.fingerprint(), original)

    def test_a_watch_its_start_limit_stopped_starts_again(self):
        self.ab_host()
        self.fake.units[WATCH] = {"enabled": True, "active": False}
        result = self.run_converge()
        self.assertEqual((result["status"], result["layout"]), ("converged", "kept"))
        calls = [call[:3] for call in self.fake.calls]
        self.assertLess(
            calls.index(("reset-failed", cluster.HELPER_SERVICE, WATCH)),
            calls.index(("start", WATCH, "legacy-inactive")),
        )
        self.assertEqual(self.fake.units[WATCH], {"enabled": True, "active": True})

    def test_a_host_moving_to_the_bridge_gets_its_earlier_helper_back_on_failure(self):
        for case in ("watch_does_not_restart", "watch_never_settles"):
            with self.subTest(case=case):
                self.reset_host()
                self.installed = pinned_bundle(self.base / ("installed-" + case), OLD_K3S, OLD_CONNECTOR)
                self.ab_host_before_bridge()
                self.bundle = with_helper(pinned_bundle(self.base / ("bundle-" + case), NEW_K3S, NEW_CONNECTOR))
                original = self.fingerprint()
                if case == "watch_does_not_restart":
                    self.fake.failing = {("restart", WATCH)}
                    code = "SYSTEM_COMMAND_FAILED"
                else:
                    # The marker and history are written, then the converged check finds the watch still starting.
                    self.fake.activating = {WATCH}
                    code = "CONVERGE_INCOMPLETE"
                with self.environment(), self.assertRaises(converge.Undone) as raised:
                    converge.converge(self.installed, self.bundle)
                self.assertEqual((str(raised.exception), raised.exception.remaining), (code, []))
                self.fake.activating = set()
                self.assertEqual(self.fingerprint(), original)
                self.assertFalse(cluster.protocol_marker().exists())

    def test_pre_ab_host_moves_to_slot_a_new_connection_first_and_then_replaces_k3s(self):
        self.pre_ab_host()
        result = self.run_converge()
        self.assertEqual(
            result,
            {
                "event": "vps_host_converge",
                "status": "converged",
                "slot": "a",
                "layout": "migrated",
                "connector": "replaced",
                "k3s": "replaced",
                "observer_policy": "current",
                "agent": "current",
            },
        )
        root = self.connector.parent
        self.assertEqual((root / "active-slot").read_text(), "a\n")
        self.assertEqual((root / "slots/a/cloudflared").read_bytes(), NEW_CONNECTOR)
        self.assertEqual(self.connector.read_bytes(), NEW_CONNECTOR)
        self.assertEqual(cluster.BINARY.read_bytes(), NEW_K3S)
        self.assertFalse((cluster.SYSTEMD / LEGACY).exists())
        self.assertFalse(converge.STATE.exists())
        self.assertEqual(self.fake.units[SLOT_A], {"enabled": True, "active": True})
        self.assertEqual(self.fake.units[WATCH], {"enabled": True, "active": True})
        self.assertEqual(self.fake.units[LEGACY], {"enabled": False, "active": False})
        # Each pinned build came from its official URL; the kubectl the host uses is K3s's own.
        self.assertEqual(self.opened, [binaries.connector_url(self.versions()), cluster.k3s_url(self.versions())])
        # New connection first: slot a passed the health check while the single unit still ran, and the single
        # unit stopped only after that; K3s restarted on the pinned build only after the connector moved.
        self.assertEqual(self.checks[0], ("a", True, "legacy-active"))
        calls = self.fake.calls
        healthy = calls.index(("health", "a", "ok"))
        stopped = calls.index(("disable", "--now", LEGACY, "legacy-active"))
        restarted = next(index for index, call in enumerate(calls) if call[:2] == ("restart", "k3s.service"))
        self.assertLess(calls.index(("restart", SLOT_A, "legacy-active")), healthy)
        self.assertLess(healthy, stopped)
        self.assertLess(stopped, restarted)
        self.assertEqual(self.fake.restarted, [NEW_K3S])

    def test_converged_layout_is_the_one_a_fresh_install_lays_down(self):
        self.pre_ab_host(k3s=NEW_K3S)
        self.run_converge()
        converged = self.layout()
        # The same host paths under another root, laid out by a fresh install's own steps (cluster.services).
        self.root = self.base / "fresh"
        self.paths()
        self.common_host(NEW_K3S)
        self.write(self.connector, NEW_CONNECTOR, 0o755)
        with self.privileged():
            cluster._install_connector_slots(self.bundle, str(self.connector))
            cluster.slot_units(self.bundle, str(self.connector))
        self.assertEqual(converged, self.layout())

    def layout(self) -> dict[str, object]:
        """The connector directory, the slot units and the upgrade control directory, by path under the host."""
        paths = [
            *self.connector.parent.rglob("*"),
            *(cluster.SYSTEMD / name for name in cluster.SLOT_UNITS),
            cluster.UPGRADE_CONTROL,
        ]
        return {
            str(path.relative_to(self.root)): (
                path.read_bytes() if path.is_file() else None,
                path.stat().st_mode & 0o7777,
            )
            for path in paths
        }

    def versions(self) -> dict:
        return json.loads((self.bundle / "versions.json").read_text())

    def test_converged_host_answers_already_converged_and_changes_nothing(self):
        for host_kind in ("converged", "fresh"):
            with self.subTest(host=host_kind):
                self.reset_host()
                if host_kind == "converged":
                    self.pre_ab_host()
                    self.run_converge()
                    self.fake.calls.clear()
                else:
                    self.ab_host()
                before = self.fingerprint()
                self.opened = []
                result = self.run_converge()
                self.assertEqual(result, {"event": "vps_host_converge", "status": "already_converged", "slot": "a"})
                self.assertEqual(self.fingerprint(), before)
                self.assertEqual(self.fake.mutations(), [])
                self.assertEqual(self.opened, [])

    def test_ab_host_on_an_older_connector_switches_through_the_other_slot(self):
        self.ab_host(connector=OLD_CONNECTOR)
        result = self.run_converge()
        self.assertEqual((result["slot"], result["layout"], result["k3s"]), ("b", "kept", "current"))
        root = self.connector.parent
        self.assertEqual((root / "active-slot").read_text(), "b\n")
        self.assertEqual((root / "slots/b/cloudflared").read_bytes(), NEW_CONNECTOR)
        self.assertEqual(self.connector.read_bytes(), NEW_CONNECTOR)
        self.assertEqual(self.fake.units[SLOT_A], {"enabled": False, "active": False})
        self.assertEqual(self.fake.units[SLOT_B], {"enabled": True, "active": True})
        calls = self.fake.calls
        self.assertLess(
            calls.index(("health", "b", "ok")), calls.index(("disable", "--now", SLOT_A, "legacy-inactive"))
        )
        self.assertEqual(self.fake.restarted, [])

    def test_changed_slot_units_are_applied_through_the_other_slot(self):
        self.ab_host()
        changed = (converge.TEMPLATE, WATCH)
        self.bundle = with_units(self.bundle, b"# a later release\n", changed)
        result = self.run_converge()
        self.assertEqual(
            (result["slot"], result["layout"], result["connector"], result["k3s"]),
            ("b", "updated", "current", "current"),
        )
        for name in cluster.SLOT_UNITS:
            self.assertEqual((cluster.SYSTEMD / name).read_bytes(), converge.slot_unit_text(self.bundle, name))
        root = self.connector.parent
        self.assertEqual((root / "active-slot").read_text(), "b\n")
        self.assertEqual((root / "slots/b/cloudflared").read_bytes(), NEW_CONNECTOR)
        self.assertEqual(self.fake.units[SLOT_A], {"enabled": False, "active": False})
        self.assertEqual(self.fake.units[SLOT_B], {"enabled": True, "active": True})
        # The units are in place (and reloaded) before slot b starts on them, which happens before slot a stops; the
        # watch restarts on its new file.
        calls = self.fake.calls
        written = calls.index(("daemon-reload", "legacy-inactive"))
        started = calls.index(("restart", SLOT_B, "legacy-inactive"))
        stopped = calls.index(("disable", "--now", SLOT_A, "legacy-inactive"))
        self.assertLess(written, started)
        self.assertLess(calls.index(("health", "b", "ok")), stopped)
        self.assertIn(("restart", WATCH, "legacy-inactive"), calls)
        self.assertEqual(self.fake.restarted, [])
        recorded = json.loads(recover.CONVERGE_MARKER.read_text())
        self.assertEqual(recorded[converge.TEMPLATE], sha(converge.slot_unit_text(self.bundle, converge.TEMPLATE)))
        # A later release's units replace the ones this converge wrote (the marker names them), back through slot a.
        self.bundle = with_units(pinned_bundle(self.base / "later", NEW_K3S, NEW_CONNECTOR), b"# later\n", changed)
        later = self.run_converge()
        self.assertEqual((later["slot"], later["layout"]), ("a", "updated"))
        self.assertEqual(
            (cluster.SYSTEMD / converge.TEMPLATE).read_bytes(), converge.slot_unit_text(self.bundle, converge.TEMPLATE)
        )

    def test_a_changed_slot_unit_that_fails_its_health_check_is_rolled_back(self):
        self.ab_host()
        self.bundle = with_units(self.bundle, b"# a later release\n", (converge.TEMPLATE,))
        self.health = {"b": [False]}
        self.assert_rolled_back("CONVERGE_SLOT_READY_NOT_200")
        self.assertEqual(
            (cluster.SYSTEMD / converge.TEMPLATE).read_bytes(),
            converge.slot_unit_text(self.installed, converge.TEMPLATE),
        )

    def test_a_failure_at_each_risky_step_puts_the_original_host_back(self):
        def tamper():
            (converge.STATE / "k3s").write_bytes(b"replaced after download")
            return True

        cases = {
            "slot_never_healthy": ({"a": [False]}, set(), "CONVERGE_SLOT_READY_NOT_200"),
            "slot_does_not_start": ({}, {("restart", SLOT_A)}, "CONVERGE_SLOT_UNIT_NOT_ACTIVE"),
            "slot_fails_alone": ({"a": [True, False]}, set(), "CONVERGE_SLOT_READY_NOT_200"),
            "single_unit_does_not_stop": ({}, {("disable", LEGACY)}, "SYSTEM_COMMAND_FAILED"),
            "watch_does_not_start": ({}, {("enable", WATCH)}, "SYSTEM_COMMAND_FAILED"),
            "k3s_build_changed_after_download": ({"a": [tamper]}, set(), "BINARY_CHECKSUM_MISMATCH"),
            "interrupted": ({"a": [KeyboardInterrupt()]}, set(), "CONVERGE_INTERRUPTED"),
        }
        for name, (health, failing, code) in cases.items():
            with self.subTest(step=name):
                self.reset_host()
                self.pre_ab_host()
                self.health, self.fake.failing = health, set(failing)
                self.assert_rolled_back(code)

    def test_k3s_never_goes_back_once_its_new_build_may_have_started(self):
        cases = {
            # The restart fails before systemd ran it: the earlier build still runs, so the rollback restarts the
            # pinned one (never the original) and waits for its Node.
            "restart_fails": (True, {("restart", "k3s.service")}, set(), "SYSTEM_COMMAND_FAILED", [], [NEW_K3S]),
            # The Node never gets Ready on the pinned kubelet: K3s started on the pinned build, so the rollback only
            # waits for it again (never restarts it), and K3s is left for owner review.
            "node_not_ready": (False, set(), set(), "CONVERGE_NODE_NOT_READY", ["k3s.service"], [NEW_K3S]),
            # K3s is Ready on the pin but the connector fails after it: everything else goes back.
            "connector_fails_after": (True, set(), {SLOT_A}, "CONVERGE_INCOMPLETE", [], [NEW_K3S]),
        }
        for name, (ready, failing, stopped, code, remaining, restarted) in cases.items():
            with self.subTest(step=name):
                self.reset_host()
                self.pre_ab_host()
                original = self.fingerprint()
                self.node_ready, self.fake.failing, self.fake.stopped_by_k3s = ready, set(failing), set(stopped)
                with self.environment(), self.assertRaises(converge.Undone) as raised:
                    converge.converge(self.installed, self.bundle)
                undone = raised.exception
                self.assertEqual((str(undone), undone.remaining, undone.k3s_kept), (code, remaining, True))
                # Never restarted on the original build, and the original binary never put back.
                self.assertEqual(self.fake.restarted, restarted)
                self.assertEqual(self.fake.k3s, NEW_K3S)
                self.assertEqual(cluster.BINARY.read_bytes(), NEW_K3S)
                # Everything else, the connector first among it, is the original host's; the converge marker records
                # the kept build, so a later converge replaces it and recovery accepts it.
                files, units = self.fingerprint()
                self.assertEqual(units, original[1])
                self.assertEqual(self.without_k3s(files), self.without_k3s(original[0]))
                self.assertEqual(self.kept_marker(), {"k3s": sha(NEW_K3S)})
                self.assertEqual(converge.STATE.exists(), bool(remaining))

    def kept_marker(self) -> dict[str, object]:
        """The converge marker but its schema and bundle, which a kept K3s build always sets."""
        recorded = json.loads(recover.CONVERGE_MARKER.read_text())
        self.assertEqual(recover.CONVERGE_MARKER.stat().st_mode & 0o777, 0o600)
        self.assertEqual(
            (recorded.pop("schema_version"), recorded.pop("bundle_sha256")),
            (1, sha((self.bundle / "manifest.json").read_bytes())),
        )
        return recorded

    def without_k3s(self, files: dict[str, object]) -> dict[str, object]:
        """The host's files but K3s's binary, the converge marker that records it, and the run's kept copies with their
        directory (left for review)."""
        state = str(converge.STATE.relative_to(self.root))
        left = {
            str(path.relative_to(self.root))
            for path in (cluster.BINARY, recover.CONVERGE_MARKER, converge.STATE.parent, converge.STATE)
        }
        return {path: value for path, value in files.items() if path not in left and not path.startswith(state + "/")}

    def test_rollback_finishes_once_k3s_is_ready_on_the_pin_and_a_rerun_converges(self):
        self.pre_ab_host()
        self.node_ready = False
        with self.environment(), self.assertRaises(converge.Undone):
            converge.converge(self.installed, self.bundle)
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_PREVIOUS_RUN_INCOMPLETE"):
            converge.converge(self.installed, self.bundle)
        self.node_ready = True
        with self.environment():
            rolled = converge.rollback()
        self.assertEqual(rolled, {"event": "vps_host_converge", "status": "rolled_back", "k3s": "kept_pinned"})
        self.assertFalse(converge.STATE.exists())
        # Only the run's own restart: K3s started on the pin since, so neither rollback restarts it.
        self.assertEqual(self.fake.restarted, [NEW_K3S])
        self.opened = []
        result = self.run_converge()
        self.assertEqual((result["status"], result["k3s"], result["connector"]), ("converged", "current", "replaced"))
        self.assertEqual(self.opened, [binaries.connector_url(self.versions())])

    def test_a_k3s_build_in_place_but_never_started_is_restarted_by_the_rollback(self):
        cases = {
            # The restart keeps failing until the owner looks: the run and each --rollback leave K3s for review.
            "restart_keeps_failing": ("broken", "SYSTEM_COMMAND_FAILED", ["k3s.service"]),
            # The session closes between the binary write and the restart: the run's own rollback restarts it.
            "interrupted_before_restart": ("interrupts", "CONVERGE_INTERRUPTED", []),
            # A run cut off there with no rollback at all (SIGKILL): --rollback restarts it.
            "cut_off_before_restart": ("cut_off", "CONVERGE_INTERRUPTED", ["cut off"]),
            # Cut off right after the binary write, before the run noted K3s's invocation: none noted, so --rollback
            # restarts it.
            "cut_off_before_noted": ("unnoted", "CONVERGE_INTERRUPTED", ["cut off"]),
            # The earlier build starts again just before the binary write (its own restart after it exited) and the
            # run's restart fails before systemd queues it: the invocation the run noted once the pinned binary was in
            # place is that start's, so the rollback restarts K3s, and --rollback does once the restart works.
            "started_before_write": ("started", "SYSTEM_COMMAND_FAILED", ["k3s.service"]),
        }
        for name, (how, code, remaining) in cases.items():
            with self.subTest(step=name):
                self.reset_host()
                self.pre_ab_host()
                original = self.fingerprint()
                with contextlib.ExitStack() as stack:
                    stack.enter_context(self.environment())
                    if how in {"cut_off", "unnoted"}:
                        stack.enter_context(patch.object(converge, "restore", return_value=(["cut off"], False)))
                    if how == "cut_off":
                        self.fake.interrupts = {("restart", "k3s.service")}
                    elif how == "unnoted":
                        reads = iter((converge.k3s_run, Mock(side_effect=KeyboardInterrupt)))
                        stack.enter_context(patch.object(converge, "k3s_run", lambda reads=reads: next(reads)()))
                    elif how == "started":
                        self.fake.broken = {("restart", "k3s.service")}
                        write = converge.host.write_file

                        def started_then_written(path, content, write=write, **options):
                            if Path(path) == cluster.BINARY:
                                self.fake.k3s_starts += 1
                            return write(path, content, **options)

                        stack.enter_context(patch.object(converge.host, "write_file", started_then_written))
                    else:
                        setattr(self.fake, how, {("restart", "k3s.service")})
                    with self.assertRaises(converge.Undone) as raised:
                        converge.converge(self.installed, self.bundle)
                undone = raised.exception
                self.assertEqual((str(undone), undone.remaining), (code, remaining))
                if remaining:
                    # The pinned binary is in place, the earlier build still runs: never converged, and the next run
                    # refuses until --rollback.
                    self.assertEqual((cluster.BINARY.read_bytes(), self.fake.k3s), (NEW_K3S, OLD_K3S))
                    with self.environment(), self.assertRaisesRegex(config.BootstrapError, "PREVIOUS_RUN_INCOMPLETE"):
                        converge.converge(self.installed, self.bundle)
                    self.fake.broken = set()
                    with self.environment():
                        rolled = converge.rollback()
                    self.assertEqual(
                        rolled, {"event": "vps_host_converge", "status": "rolled_back", **converge.K3S_KEPT}
                    )
                else:
                    self.assertTrue(undone.k3s_kept)
                # The pinned build runs, restarted by the rollback, never the original.
                self.assertEqual((self.fake.k3s, self.fake.restarted), (NEW_K3S, [NEW_K3S]))
                files, units = self.fingerprint()
                self.assertEqual(units, original[1])
                self.assertEqual(self.without_k3s(files), self.without_k3s(original[0]))
                self.assertEqual(self.kept_marker(), {"k3s": sha(NEW_K3S)})
                self.assertFalse(converge.STATE.exists())

    def test_a_pinned_k3s_binary_whose_node_runs_another_build_is_not_converged(self):
        for restart in ("works", "fails"):
            with self.subTest(restart=restart):
                self.reset_host()
                self.pre_ab_host()
                self.run_converge()
                # The pinned binary is in place but the earlier build still runs (the Node reports its kubelet).
                self.fake.k3s, self.fake.restarted = OLD_K3S, []
                if restart == "works":
                    result = self.run_converge()
                    self.assertEqual((result["status"], result["k3s"]), ("converged", "replaced"))
                else:
                    # Its restart fails: the binary was the pin already, and still K3s is never left on the earlier
                    # build. The rollback restarts the pin and says it kept it.
                    self.fake.failing = {("restart", "k3s.service")}
                    with self.environment(), self.assertRaises(converge.Undone) as raised:
                        converge.converge(self.installed, self.bundle)
                    self.assertEqual((raised.exception.remaining, raised.exception.k3s_kept), ([], True))
                self.assertEqual((self.fake.k3s, self.fake.restarted), (NEW_K3S, [NEW_K3S]))
                self.assertEqual(self.run_converge()["status"], "already_converged")

    def test_a_k3s_started_on_the_pin_only_gets_time_from_each_rollback(self):
        """No rollback restarts a K3s that started since its binary was replaced: not on a slow API answer, not while it
        is still starting; only one that does not run at all."""
        self.pre_ab_host()
        # The connector fails after K3s got Ready on the pin, and the rollback's first API answer is a timeout.
        self.fake.stopped_by_k3s = {SLOT_A}
        slow = {"now": False}
        answer, record = self.node_object, converge.record_kept_k3s

        def node_object(node):
            if slow["now"]:
                slow["now"] = False
                raise config.BootstrapError("SYSTEM_COMMAND_UNAVAILABLE")
            return answer(node)

        def recorded_then_slow(snapshot):
            record(snapshot)
            slow["now"] = True

        with (
            self.environment(),
            patch.object(node_address, "node_object", node_object),
            patch.object(converge, "record_kept_k3s", recorded_then_slow),
            self.assertRaises(converge.Undone) as raised,
        ):
            converge.converge(self.installed, self.bundle)
        # The harness's wait asks once, so the slow answer leaves K3s for review; nothing restarted it.
        self.assertEqual((raised.exception.remaining, raised.exception.k3s_kept), (["k3s.service"], True))
        self.fake.stopped_by_k3s = set()
        with self.environment():
            self.assertEqual(
                converge.rollback(), {"event": "vps_host_converge", "status": "rolled_back", **converge.K3S_KEPT}
            )
        self.assertEqual(self.fake.restarted, [NEW_K3S])

        # A slow start: the Node is Ready on the pin only from the fourth answer after K3s started. The run fails, its
        # rollback and the first --rollback wait, the second finishes, and none restarts K3s.
        self.reset_host()
        self.pre_ab_host()
        seen = {"starts": self.fake.k3s_starts, "answers": 0}

        def starting(node):
            if self.fake.k3s_starts != seen["starts"]:
                seen.update(starts=self.fake.k3s_starts, answers=0)
            seen["answers"] += 1
            found = answer(node)
            if found and self.fake.k3s == NEW_K3S and seen["answers"] < 4:
                found["status"]["conditions"][0]["status"] = "False"
            return found

        with self.environment(), patch.object(node_address, "node_object", starting):
            with self.assertRaisesRegex(converge.Undone, "CONVERGE_NODE_NOT_READY"):
                converge.converge(self.installed, self.bundle)
            with self.assertRaises(converge.Undone) as again:
                converge.rollback()
            self.assertEqual(again.exception.remaining, ["k3s.service"])
            self.assertEqual(converge.rollback()["status"], "rolled_back")
        self.assertEqual(self.fake.restarted, [NEW_K3S])

        # A K3s that stopped while it waited for review is started again by --rollback.
        self.reset_host()
        self.pre_ab_host()
        self.node_ready = False
        with self.environment(), self.assertRaises(converge.Undone):
            converge.converge(self.installed, self.bundle)
        self.fake.units["k3s.service"]["active"], self.node_ready = False, True
        with self.environment():
            self.assertEqual(converge.rollback()["status"], "rolled_back")
        self.assertEqual(self.fake.restarted, [NEW_K3S] * 2)

    def test_a_systemd_that_cannot_say_how_k3s_runs_never_has_it_restarted_on_a_guess(self):
        # K3s got Ready on the pin, the connector fails after it, and systemd stops answering during the rollback (a
        # bus that times out): K3s is left for review as it runs, never restarted; --rollback finishes once systemd
        # answers, still without a restart.
        self.pre_ab_host()
        self.fake.stopped_by_k3s = {SLOT_A}
        record = converge.record_kept_k3s

        def recorded_then_unknown(snapshot):
            record(snapshot)
            self.fake.invocation_unknown = True

        with (
            self.environment(),
            patch.object(converge, "record_kept_k3s", recorded_then_unknown),
            self.assertRaises(converge.Undone) as raised,
        ):
            converge.converge(self.installed, self.bundle)
        undone = raised.exception
        self.assertEqual(
            (str(undone), undone.remaining, undone.k3s_kept), ("CONVERGE_INCOMPLETE", ["k3s.service"], True)
        )
        self.assertEqual((self.fake.restarted, converge.STATE.exists()), ([NEW_K3S], True))
        self.fake.stopped_by_k3s, self.fake.invocation_unknown = set(), False
        with self.environment():
            self.assertEqual(
                converge.rollback(), {"event": "vps_host_converge", "status": "rolled_back", **converge.K3S_KEPT}
            )
        self.assertEqual(self.fake.restarted, [NEW_K3S])

        # Unreadable once the pinned binary is in place, before the run noted K3s's invocation: K3s stays on the pin,
        # and with no invocation noted the rollback restarts it, the pinned build being the only one on disk.
        self.reset_host()
        self.pre_ab_host()
        write = converge.host.write_file

        def written_then_unknown(path, content, **options):
            write(path, content, **options)
            if Path(path) == cluster.BINARY:
                self.fake.invocation_unknown = True

        with (
            self.environment(),
            patch.object(converge.host, "write_file", written_then_unknown),
            self.assertRaises(converge.Undone) as raised,
        ):
            converge.converge(self.installed, self.bundle)
        undone = raised.exception
        self.assertEqual(
            (str(undone), undone.remaining, undone.k3s_kept), ("CONVERGE_K3S_INVOCATION_UNKNOWN", [], True)
        )
        self.assertEqual((self.fake.k3s, self.fake.restarted), (NEW_K3S, [NEW_K3S]))
        self.assertEqual(self.kept_marker(), {"k3s": sha(NEW_K3S)})

    def test_a_slot_restarting_once_after_a_change_gets_time_to_come_back(self):
        # Slot a restarts once (systemd starting it again after it exited) just as the check after K3s's replacement
        # reads it: asked again each second, it is active again, so the run converges instead of rolling back.
        self.pre_ab_host()
        replace = converge.replace_k3s

        def replaced_then_restarting(run, staged, snapshot):
            replace(run, staged, snapshot)
            self.fake.blips = {SLOT_A: 2}

        with self.environment(), patch.object(converge, "replace_k3s", replaced_then_restarting):
            result = converge.converge(self.installed, self.bundle)
        self.assertEqual((result["status"], result["k3s"]), ("converged", "replaced"))
        self.assertEqual((self.fake.blips, self.clock.slept), ({SLOT_A: 0}, [1, 1]))
        # Before any change one answer decides: a converged host whose slot is restarting is not taken as converged,
        # and the run that follows changes nothing but enabling and starting what already runs.
        before = self.fingerprint()
        self.fake.blips, self.clock.slept = {SLOT_A: 1}, []
        result = self.run_converge()
        self.assertEqual((result["status"], result["layout"], result["connector"]), ("converged", "kept", "current"))
        self.assertEqual((self.fingerprint(), self.clock.slept, self.fake.restarted), (before, [], [NEW_K3S]))

    def test_the_rollback_takes_k3s_s_build_from_its_binary(self):
        # The pinned build's write fails (a full disk): the binary is still the one before, so K3s never changed and
        # the rollback neither records nor restarts it.
        self.pre_ab_host()
        original = self.fingerprint()
        write = converge.host.write_file

        def write_file(path, content, **options):
            if Path(path) == cluster.BINARY:
                raise OSError(28, "No space left on device")
            return write(path, content, **options)

        with (
            self.environment(),
            patch.object(converge.host, "write_file", write_file),
            self.assertRaises(converge.Undone) as raised,
        ):
            converge.converge(self.installed, self.bundle)
        undone = raised.exception
        self.assertEqual((str(undone), undone.remaining, undone.k3s_kept), ("CONVERGE_HOST_ERROR", [], False))
        self.assertEqual(self.fake.restarted, [])
        self.assertEqual(self.fingerprint(), original)
        # A build the owner put in place while K3s waited for review is neither the pin nor the one before: --rollback
        # leaves the binary for review and neither records nor restarts it; with the pin back it finishes.
        self.reset_host()
        self.pre_ab_host()
        self.node_ready = False
        with self.environment(), self.assertRaises(converge.Undone):
            converge.converge(self.installed, self.bundle)
        cluster.BINARY.write_bytes(LATER_K3S)
        self.node_ready = True
        with self.environment(), self.assertRaises(converge.Undone) as review:
            converge.rollback()
        self.assertEqual(
            (str(review.exception), review.exception.remaining, review.exception.k3s_kept),
            ("CONVERGE_ROLLBACK_INCOMPLETE", [str(cluster.BINARY)], False),
        )
        self.assertEqual((self.fake.restarted, self.kept_marker()), ([NEW_K3S], {"k3s": sha(NEW_K3S)}))
        cluster.BINARY.write_bytes(NEW_K3S)
        with self.environment():
            self.assertEqual(
                converge.rollback(), {"event": "vps_host_converge", "status": "rolled_back", **converge.K3S_KEPT}
            )
        self.assertEqual(self.fake.restarted, [NEW_K3S])

    def test_a_discard_cut_off_part_way_leaves_rollback_the_right_end(self):
        tree = shutil.rmtree

        def cut_off(path, *args, **kwargs):
            if converge.STATE in Path(path).parents:
                raise OSError("cut off")
            return tree(path, *args, **kwargs)

        for converged in (False, True):
            with self.subTest(converged=converged):
                self.reset_host()
                self.pre_ab_host()
                original = self.fingerprint()
                self.health = {} if converged else {"a": [False]}
                with self.environment(), patch.object(converge.shutil, "rmtree", cut_off):
                    if converged:
                        result = converge.converge(self.installed, self.bundle)
                        self.assertEqual((result["status"], result["finish"]), ("converged", "incomplete"))
                    else:
                        with self.assertRaises(converge.Undone) as raised:
                            converge.converge(self.installed, self.bundle)
                        self.assertEqual(raised.exception.remaining, [])
                # After a rollback the snapshot went first; after a converged run it stays to the last.
                self.assertTrue((converge.STATE / "original").is_dir())
                self.assertEqual((converge.STATE / "snapshot.json").exists(), converged)
                self.fake.calls.clear()
                with self.environment():
                    status = converge.rollback()["status"]
                self.assertEqual(status, "converged" if converged else "rolled_back")
                self.assertFalse(converge.STATE.exists())
                self.assertEqual(self.fake.restarted, [NEW_K3S] if converged else [])
                if not converged:
                    # Nothing was left to put back; only the run's working directory's parent stays.
                    self.assertEqual(self.fake.mutations(), [("daemon-reload", "legacy-active")] * 2)
                    files, units = self.fingerprint()
                    self.assertEqual((self.without_k3s(files), units), (self.without_k3s(original[0]), original[1]))

    def test_a_converged_host_whose_node_the_api_cannot_name_stops_before_any_change(self):
        self.pre_ab_host()
        self.run_converge()
        self.fake.calls.clear()
        self.fake.restarted, self.opened = [], []
        before = self.fingerprint()
        # No Node answer within the deadline at the first survey, then the API answers again.
        answers = [None]
        with (
            self.environment(),
            patch.object(
                node_address, "node_object", lambda node: answers.pop() if answers else self.node_object(node)
            ),
            self.assertRaisesRegex(config.BootstrapError, "CONVERGE_CLUSTER_UNAVAILABLE"),
        ):
            converge.converge(self.installed, self.bundle)
        self.assertEqual(self.fingerprint(), before)
        self.assertEqual((self.fake.mutations(), self.opened, self.fake.restarted), ([], [], []))
        self.assertEqual(self.run_converge()["status"], "already_converged")

    def test_a_kept_k3s_build_lets_a_later_pin_converge_and_recovery_take_the_host(self):
        self.pre_ab_host()
        self.fake.stopped_by_k3s = {SLOT_A}
        with self.environment(), self.assertRaises(converge.Undone) as raised:
            converge.converge(self.installed, self.bundle)
        self.assertEqual((raised.exception.remaining, raised.exception.k3s_kept), ([], True))
        self.fake.stopped_by_k3s = set()
        # K3s is on the pin, the connector the install's: recovery takes this host with the bundle that kept K3s,
        # and with a later release's before a rerun converges it, never the install's K3s build again.
        later = pinned_bundle(self.base / "later", LATER_K3S, LATER_CONNECTOR)
        with self.privileged():
            recover.accepted_builds(self.installed, self.bundle)
            accepted = recover.accepted_builds(self.installed, later)
        self.assertEqual(
            accepted, {"k3s": {sha(LATER_K3S), sha(NEW_K3S)}, "cloudflared": {sha(LATER_CONNECTOR), sha(OLD_CONNECTOR)}}
        )
        # A later release pins the next K3s minor before a rerun: the converge replaces the kept build.
        self.bundle, self.downloads = later, {"cloudflared": LATER_CONNECTOR, "k3s": LATER_K3S}
        result = self.run_converge()
        self.assertEqual((result["status"], result["k3s"], result["connector"]), ("converged", "replaced", "replaced"))
        self.assertEqual((cluster.BINARY.read_bytes(), self.fake.k3s), (LATER_K3S, LATER_K3S))

    def test_a_converge_marker_from_a_bundle_with_other_slot_units_still_reads(self):
        self.ab_host()
        units = {name: sha(converge.slot_unit_text(self.installed, name)) for name in cluster.SLOT_UNITS}
        recorded = {
            "schema_version": 1,
            "bundle_sha256": "d" * 64,
            "k3s": sha(NEW_K3S),
            "cloudflared": sha(NEW_CONNECTOR),
        }
        # Written by a bundle without the upgrade helper's unit (it has nothing recorded), with one this bundle no
        # longer has (ignored).
        marker = {**recorded, **units, "cloudflared-platform-retired.service": "e" * 64}
        del marker["cloudflared-platform-upgrade.service"]
        self.write(recover.CONVERGE_MARKER, json.dumps(marker).encode(), 0o600)
        with self.environment():
            earlier = converge.earlier_builds(converge.install_builds(self.installed))
        self.assertEqual(set(earlier), set(converge.RECORDED))
        self.assertEqual(earlier["k3s"], {sha(OLD_K3S), sha(NEW_K3S)})
        self.assertEqual(
            earlier["cloudflared-platform-upgrade.service"], {units["cloudflared-platform-upgrade.service"]}
        )
        self.assertEqual(self.run_converge()["status"], "already_converged")
        for name, invalid in (
            ("schema", {**marker, "schema_version": 2}),
            ("schema_true", {**marker, "schema_version": True}),
            ("no_bundle", {key: value for key, value in marker.items() if key != "bundle_sha256"}),
            ("not_sha256", {**marker, "k3s": "K3S"}),
            ("not_a_string", {**marker, "cloudflared": ["a" * 64]}),
        ):
            with self.subTest(marker=name):
                recover.CONVERGE_MARKER.write_text(json.dumps(invalid))
                with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_MARKER_INVALID"):
                    converge.converge(self.installed, self.bundle)
        # Root's and 0600 only, as the completion marker beside it.
        recover.CONVERGE_MARKER.write_text(json.dumps(marker))
        recover.CONVERGE_MARKER.chmod(0o640)
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_MARKER_INVALID"):
            converge.converge(self.installed, self.bundle)

    def test_k3s_unit_or_configuration_unlike_the_bundle_s_stops_before_k3s_changes(self):
        def edited(name: str, path: Path, content: bytes) -> bytes:
            return content + b"# edited\n"

        def address_free(name: str, path: Path, content: bytes) -> bytes:
            return node_address.legacy(name, content)

        for change, refused in ((edited, True), (address_free, False), (None, True)):
            for name, path, _ in node_address.k3s_files():
                if name not in converge.K3S_FILES:
                    continue
                with self.subTest(change=getattr(change, "__name__", "absent"), file=name):
                    self.reset_host()
                    self.pre_ab_host()
                    self.opened = []
                    if change is None:
                        path.unlink()
                    else:
                        path.write_bytes(change(name, path, path.read_bytes()))
                    original = self.fingerprint()
                    if refused:
                        with (
                            self.environment(),
                            self.assertRaisesRegex(config.BootstrapError, "CONVERGE_K3S_CONFIGURATION_REVIEW_REQUIRED"),
                        ):
                            converge.converge(self.installed, self.bundle)
                        self.assertEqual(self.fingerprint(), original)
                        self.assertEqual((self.fake.mutations(), self.opened), ([], []))
                    else:
                        # The form before the fixed node address is the one reviewed difference.
                        self.assertEqual(self.run_converge()["k3s"], "replaced")
        # Without a K3s change they are not read: the connector converges.
        self.reset_host()
        self.pre_ab_host(k3s=NEW_K3S)
        (node_address.K3S / "config.yaml").write_bytes(b"{}\n")
        self.assertEqual(self.run_converge()["k3s"], "current")

    def test_a_k3s_pin_that_skips_a_minor_or_goes_back_stops_for_review(self):
        cases = {
            "skips_a_minor": (OLD_K3S, LATER_K3S, "CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED"),
            "goes_back": (NEW_K3S, OLD_K3S, "CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED"),
            "kubelet_unknown": (OLD_K3S, NEW_K3S, "CONVERGE_CLUSTER_UNAVAILABLE"),
        }
        for name, (running, wanted, code) in cases.items():
            with self.subTest(step=name):
                self.reset_host()
                self.installed = pinned_bundle(self.base / ("installed-" + name), running, OLD_CONNECTOR)
                self.bundle = pinned_bundle(self.base / ("bundle-" + name), wanted, OLD_CONNECTOR)
                self.pre_ab_host(k3s=running)
                if name == "kubelet_unknown":
                    self.fake.k3s = None
                original = self.fingerprint()
                with self.environment(), self.assertRaisesRegex(config.BootstrapError, code):
                    converge.converge(self.installed, self.bundle)
                self.assertEqual(self.fingerprint(), original)
                self.assertEqual(self.fake.mutations(), [])
                self.assertEqual(self.opened, [])

    def test_observer_profile_and_connector_check_failures_are_rolled_back_before_k3s(self):
        for name in ("superseded_profile", "no_profile", "connector_check", "slot_restarting", "k3s_unknown"):
            with self.subTest(step=name):
                self.reset_host()
                self.pre_ab_host()
                self.policy_loads = []
                if name == "superseded_profile":
                    superseded = b"# a superseded observer profile\n"
                    observer_policy.DESTINATION.write_bytes(superseded)
                    self.policy_failing, self.policy_calls = {0}, 0
                    self.assert_rolled_back("OBSERVER_POLICY_NOT_ENFORCING")
                    self.assertEqual(self.policy_loads, [superseded])
                elif name == "no_profile":
                    # Its load fails in the kernel: nothing was loaded, so the rollback only takes the file away.
                    observer_policy.DESTINATION.unlink()
                    self.policy_failing, self.policy_calls = {0}, 0
                    with (
                        patch.object(observer_policy, "loaded", lambda: None),
                        # The parser refuses to remove a profile the kernel does not have.
                        patch.object(observer_policy, "command", side_effect=config.BootstrapError("PARSER")),
                    ):
                        self.assert_rolled_back("OBSERVER_POLICY_NOT_ENFORCING", unload=UNLOAD)
                    self.assertFalse(observer_policy.DESTINATION.exists())
                elif name == "connector_check":
                    # The connector is checked before K3s moves, so K3s never restarts.
                    self.fake.stays_inactive = {WATCH}
                    self.assert_rolled_back("CONVERGE_INCOMPLETE")
                elif name == "slot_restarting":
                    # Slot a passed its health checks, then exited and keeps restarting (`activating`) for longer than
                    # its health check's time: not converged.
                    self.fake.activating, self.clock.now = {SLOT_A}, 0.0
                    self.assert_rolled_back("CONVERGE_INCOMPLETE")
                    self.assertGreaterEqual(self.clock.now, connector_health.DEFAULT_READY_TIMEOUT)
                else:
                    # systemd cannot name K3s's run, so a rollback could not tell whether the pinned build started:
                    # K3s is never replaced.
                    self.fake.invocation_unknown = True
                    self.assert_rolled_back("CONVERGE_K3S_INVOCATION_UNKNOWN")

    def assert_rolled_back(self, code: str, *, unload: object = None) -> None:
        original = self.fingerprint()
        with contextlib.ExitStack() as stack:
            stack.enter_context(self.environment())
            if unload is not None:
                stack.enter_context(patch.object(observer_policy, "unload", unload))
            with self.assertRaises(converge.Undone) as raised:
                converge.converge(self.installed, self.bundle)
        undone = raised.exception
        self.assertEqual((str(undone), undone.remaining, undone.k3s_kept), (code, [], False))
        self.fake.stays_inactive = set()
        self.assertEqual(self.fingerprint(), original)
        # K3s never restarted: it is replaced only after the connector converged.
        self.assertEqual(self.fake.restarted, [])

    def test_a_rollback_that_could_not_load_the_kept_profile_loads_it_again(self):
        self.pre_ab_host()
        superseded = b"# a superseded observer profile\n"
        observer_policy.DESTINATION.write_bytes(superseded)
        original = self.fingerprint()
        # The bundle's profile loads, the slot never gets healthy, and the superseded one does not load back.
        self.health, self.policy_failing, self.policy_calls = {"a": [False]}, {1}, 0
        with self.environment(), self.assertRaises(converge.Undone) as raised:
            converge.converge(self.installed, self.bundle)
        self.assertEqual(raised.exception.remaining, ["observer_policy"])
        # The file is back already; --rollback still loads it, since the kernel may enforce the bundle's.
        self.assertEqual(observer_policy.DESTINATION.read_bytes(), superseded)
        with self.environment():
            self.assertEqual(converge.rollback(), {"event": "vps_host_converge", "status": "rolled_back"})
        self.assertEqual(self.policy_loads, [self.profile, superseded])
        self.assertEqual(self.fingerprint(), original)

    def test_a_run_cut_off_after_it_converged_only_has_its_record_finished(self):
        for cut in (KeyboardInterrupt, OSError):
            with self.subTest(cut=cut.__name__):
                self.reset_host()
                self.pre_ab_host()
                with self.environment(), patch.object(converge, "write_marker", side_effect=cut):
                    if cut is OSError:
                        result = converge.converge(self.installed, self.bundle)
                        self.assertEqual((result["status"], result["finish"]), ("converged", "incomplete"))
                    else:
                        with self.assertRaises(KeyboardInterrupt):
                            converge.converge(self.installed, self.bundle)
                files, units = self.fingerprint()
                self.assertFalse(recover.CONVERGE_MARKER.exists())
                with self.environment(), self.assertRaisesRegex(config.BootstrapError, "PREVIOUS_RUN_INCOMPLETE"):
                    converge.converge(self.installed, self.bundle)
                # --rollback puts nothing back: it writes the record and drops the kept copies.
                self.fake.calls.clear()
                with self.environment():
                    self.assertEqual(converge.rollback(), {"event": "vps_host_converge", "status": "converged"})
                self.assertEqual(self.fake.mutations(), [])
                self.assertEqual(self.without_k3s(self.fingerprint()[0]), self.without_k3s(files))
                self.assertEqual(self.fingerprint()[1], units)
                self.assertEqual(json.loads(recover.CONVERGE_MARKER.read_text())["k3s"], sha(NEW_K3S))
                self.assertFalse(converge.STATE.exists())
                self.assertEqual(self.run_converge()["status"], "already_converged")

    def test_kept_copies_that_cannot_go_never_hide_the_rollback_s_answer(self):
        self.pre_ab_host()
        original = self.fingerprint()
        self.health = {"a": [False]}
        with (
            self.environment(),
            patch.object(converge, "discard", side_effect=OSError),
            self.assertRaises(converge.Undone) as raised,
        ):
            converge.converge(self.installed, self.bundle)
        self.assertEqual((str(raised.exception), raised.exception.remaining), ("CONVERGE_SLOT_READY_NOT_200", []))
        with self.environment():
            self.assertEqual(converge.rollback(), {"event": "vps_host_converge", "status": "rolled_back"})
        self.assertEqual(self.fingerprint(), original)

    def test_checksum_mismatch_refuses_before_any_host_change(self):
        for kind, name in (("pre_ab", "cloudflared"), ("pre_ab", "k3s"), ("ab", "cloudflared")):
            with self.subTest(host=kind, download=name):
                self.reset_host()
                if kind == "pre_ab":
                    self.pre_ab_host()
                else:
                    self.ab_host(connector=OLD_CONNECTOR)
                self.downloads = {"cloudflared": NEW_CONNECTOR, "k3s": NEW_K3S, name: b"tampered build"}
                original = self.fingerprint()
                with self.environment(), self.assertRaisesRegex(config.BootstrapError, "BINARY_CHECKSUM_MISMATCH"):
                    converge.converge(self.installed, self.bundle)
                self.assertEqual(self.fingerprint(), original)
                self.assertFalse(converge.STATE.exists())
                # Only the upgrade watch the run stopped before its downloads, started again when it ran.
                watch = [("stop", WATCH)] + ([("start", WATCH)] if kind == "ab" else [])
                self.assertEqual([call[:2] for call in self.fake.mutations()], watch)

    def test_foreign_binaries_units_and_leftovers_stop_for_review_without_changes(self):
        def foreign_k3s():
            cluster.BINARY.write_bytes(b"another k3s build")

        def foreign_connector():
            self.connector.write_bytes(b"another connector build")

        def edited_unit():
            (cluster.SYSTEMD / LEGACY).write_bytes(b"[Service]\nExecStart=/bin/true\n")

        def no_unit():
            (cluster.SYSTEMD / LEGACY).unlink()

        def leftover():
            converge.STATE.mkdir(parents=True)

        def changed_slot_unit():
            (cluster.SYSTEMD / "cloudflared-platform@.service").write_bytes(b"[Service]\n")

        cases = (
            (foreign_k3s, "CONVERGE_K3S_BINARY_REVIEW_REQUIRED"),
            (foreign_connector, "FOREIGN_PLATFORM_CONNECTOR"),
            (edited_unit, "CONVERGE_CONNECTOR_UNIT_REVIEW_REQUIRED"),
            (no_unit, "CONVERGE_CONNECTOR_UNIT_MISSING"),
            (leftover, "CONVERGE_PREVIOUS_RUN_INCOMPLETE"),
            (changed_slot_unit, "CONVERGE_HOST_CONFIGURATION_REVIEW_REQUIRED"),
        )
        for change, code in cases:
            with self.subTest(code=code):
                self.reset_host()
                self.pre_ab_host()
                if change is changed_slot_unit:
                    self.write(cluster.SYSTEMD / "cloudflared-platform@.service", b"")
                change()
                original = self.fingerprint()
                with self.environment(), self.assertRaisesRegex(config.BootstrapError, code):
                    converge.converge(self.installed, self.bundle)
                self.assertEqual(self.fingerprint(), original)
                self.assertEqual(self.fake.mutations(), [])

    def test_only_the_current_release_bundle_or_an_unreleased_install_s_own_is_accepted(self):
        self.pre_ab_host()

        def refuse(error):
            def accepted_release(profile, public):
                raise error

            return accepted_release

        unopened = sqlite3.OperationalError("no such table: releases")
        for error, bundle, refusal in (
            (config.BootstrapError("RECOVERY_BUNDLE_NOT_CURRENT_ACCEPTED"), self.bundle, "NOT_CURRENT_ACCEPTED"),
            (config.BootstrapError("RECOVERY_BUNDLE_NOT_CURRENT_ACCEPTED"), self.installed, "NOT_CURRENT_ACCEPTED"),
            (config.BootstrapError("RECOVERY_LEDGER_MISSING"), self.bundle, "RECOVERY_LEDGER_MISSING"),
            (unopened, self.bundle, "RECOVERY_LEDGER_INVALID"),
            (sqlite3.OperationalError("database is locked"), self.installed, "RECOVERY_LEDGER_INVALID"),
            (config.BootstrapError("RECOVERY_LEDGER_MISSING"), self.installed, None),
            (config.BootstrapError("RECOVERY_RELEASE_MISSING"), self.installed, None),
            (unopened, self.installed, None),
        ):
            with self.subTest(error=str(error), own=bundle == self.installed):
                public = config.load_bundle(bundle)
                with patch.object(converge.recover, "accepted_release", refuse(error)):
                    if refusal is None:
                        converge.current_release(self.installed, bundle, public)
                    else:
                        with self.assertRaisesRegex(config.BootstrapError, refusal):
                            converge.current_release(self.installed, bundle, public)

    def test_a_later_converge_replaces_the_builds_the_last_one_put_in_place(self):
        self.pre_ab_host()
        self.run_converge()
        recorded = json.loads(recover.CONVERGE_MARKER.read_text())
        self.assertEqual(
            recorded,
            {
                "schema_version": 1,
                "bundle_sha256": config.checksum(self.bundle / "manifest.json"),
                "k3s": sha(NEW_K3S),
                "cloudflared": sha(NEW_CONNECTOR),
                **{name: sha((cluster.SYSTEMD / name).read_bytes()) for name in cluster.SLOT_UNITS},
                # The bundle's place in main's order, which the host agent's arm reads as its floor.
                "epoch": 1,
                "sequence": SEQUENCE,
                "source_sha": SHA,
            },
        )
        self.assertEqual(recover.CONVERGE_MARKER.stat().st_mode & 0o777, 0o600)
        # The install's bundle still pins the old builds; the host runs the ones the marker names.
        self.bundle = pinned_bundle(self.base / "later", LATER_K3S, LATER_CONNECTOR)
        self.downloads = {"cloudflared": LATER_CONNECTOR, "k3s": LATER_K3S}
        result = self.run_converge()
        self.assertEqual((result["slot"], result["connector"], result["k3s"]), ("b", "replaced", "replaced"))
        self.assertEqual(cluster.BINARY.read_bytes(), LATER_K3S)
        self.assertEqual(json.loads(recover.CONVERGE_MARKER.read_text())["k3s"], sha(LATER_K3S))
        # The marker lets a converge replace the builds it names, never take K3s back to an earlier one.
        self.bundle = pinned_bundle(self.base / "earlier", NEW_K3S, LATER_CONNECTOR)
        with (
            self.environment(),
            self.assertRaisesRegex(config.BootstrapError, "CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED"),
        ):
            converge.converge(self.installed, self.bundle)
        recover.CONVERGE_MARKER.unlink()
        self.bundle = pinned_bundle(self.base / "latest", NEW_K3S, NEW_CONNECTOR)
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_K3S_BINARY_REVIEW_REQUIRED"):
            converge.converge(self.installed, self.bundle)

    def test_preparation_refusals_change_nothing(self):
        self.pre_ab_host()
        original = self.fingerprint()
        cases = (
            ((converge.os, "geteuid", lambda: 1000), "ROOT_REQUIRED_FOR_OWNER_CONVERGE"),
            ((converge.host, "bootstrap_completed", lambda sha256: False), "CONVERGE_BOOTSTRAP_MARKER_MISSING"),
            ((converge, "__file__", str(ROOT / "tools/vps-bootstrap/converge.py")), "CONVERGE_SCRIPT_NOT_IN_BUNDLE"),
        )
        for (target, name, value), code in cases:
            with (
                self.subTest(code=code),
                self.environment(),
                patch.object(target, name, value),
                self.assertRaisesRegex(config.BootstrapError, code),
            ):
                converge.converge(self.installed, self.bundle)
        recover.TOKEN.chmod(0o644)
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "RECOVERY_TRANSPORT_CREDENTIAL_MISSING"):
            converge.converge(self.installed, self.bundle)
        recover.TOKEN.chmod(0o600)
        self.assertEqual(self.fingerprint(), original)

    def test_a_cut_off_rollback_keeps_the_originals_until_rollback_puts_them_back(self):
        self.pre_ab_host()
        original = self.fingerprint()
        self.health = {"a": [True, False]}
        with (
            self.environment(),
            patch.object(converge, "restore", return_value=(["cloudflared-platform.service"], False)),
            self.assertRaises(converge.Undone),
        ):
            converge.converge(self.installed, self.bundle)
        self.assertTrue((converge.STATE / "snapshot.json").exists())
        with self.environment(), self.assertRaisesRegex(config.BootstrapError, "CONVERGE_PREVIOUS_RUN_INCOMPLETE"):
            converge.converge(self.installed, self.bundle)
        with self.environment():
            self.assertEqual(converge.rollback(), {"event": "vps_host_converge", "status": "rolled_back"})
            with self.assertRaisesRegex(config.BootstrapError, "CONVERGE_NOTHING_TO_ROLL_BACK"):
                converge.rollback()
        self.assertEqual(self.fingerprint(), original)

    def test_outcomes_name_what_happened_to_the_host(self):
        self.ab_host()
        args = owner_args(rollback=False, installed_bundle=self.installed, bundle=self.bundle)
        for error, expected in (
            (converge.Undone("CONVERGE_SLOT_READY_NOT_200", []), {"status": "rolled_back"}),
            (
                converge.Undone("CONVERGE_NODE_NOT_READY", ["k3s.service"]),
                {"status": "failed", "rollback": "incomplete", "remaining": ["k3s.service"]},
            ),
            (
                converge.Undone("CONVERGE_INCOMPLETE", [], k3s_kept=True),
                {"status": "rolled_back", "k3s": "kept_pinned"},
            ),
            (
                converge.Undone("CONVERGE_NODE_NOT_READY", ["k3s.service"], k3s_kept=True),
                {"status": "failed", "rollback": "incomplete", "remaining": ["k3s.service"], "k3s": "kept_pinned"},
            ),
            (config.BootstrapError("CONVERGE_PROFILE_CHANGED"), {"status": "refused"}),
        ):
            with (
                self.subTest(code=str(error)),
                self.environment(),
                patch.object(converge, "converge", side_effect=error),
            ):
                result = converge.outcome(args)
            self.assertEqual(result, {"event": "vps_host_converge", "error_code": str(error), **expected})


class RecoveryAfterConverge(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.installed = pinned_bundle(self.base / "installed", OLD_K3S, OLD_CONNECTOR)
        self.bundle = pinned_bundle(self.base / "bundle", NEW_K3S, NEW_CONNECTOR)
        self.later = pinned_bundle(self.base / "later", LATER_K3S, LATER_CONNECTOR)
        self.k3s, self.connector = self.base / "k3s", self.base / "cloudflared"
        self.marker = self.base / "personal-cloud-converge.json"

    def test_recovery_takes_each_binary_at_a_build_the_host_may_have(self):
        kept = {"schema_version": 1, "bundle_sha256": "d" * 64, "k3s": sha(NEW_K3S)}
        full = {**kept, "cloudflared": sha(NEW_CONNECTOR)}
        with self.host():
            for bundle, k3s, connector, marker, accepted in (
                (self.bundle, None, None, None, False),
                # The install's builds, the bundle's, or one of each (a rollback that kept K3s on the pin).
                (self.bundle, OLD_K3S, OLD_CONNECTOR, None, True),
                (self.bundle, NEW_K3S, OLD_CONNECTOR, None, True),
                (self.bundle, OLD_K3S, NEW_CONNECTOR, None, True),
                (self.bundle, NEW_K3S, NEW_CONNECTOR, None, True),
                (self.bundle, LATER_K3S, NEW_CONNECTOR, None, False),
                # A later release's bundle: the kept K3s build only as the converge marker records it.
                (self.later, NEW_K3S, OLD_CONNECTOR, None, False),
                (self.later, NEW_K3S, OLD_CONNECTOR, kept, True),
                (self.later, NEW_K3S, NEW_CONNECTOR, kept, False),
                (self.later, NEW_K3S, NEW_CONNECTOR, full, True),
                # Once a converge recorded a K3s build, the install's never runs again (no downgrade).
                (self.later, OLD_K3S, NEW_CONNECTOR, full, False),
                (self.later, OLD_K3S, OLD_CONNECTOR, kept, False),
            ):
                self.place(k3s, connector, marker)
                with self.subTest(bundle=bundle.name, k3s=k3s, connector=connector, marker=marker):
                    # The install's own pins never need the host check.
                    recover.accepted_builds(self.installed, self.installed)
                    if accepted:
                        recover.accepted_builds(self.installed, bundle)
                    else:
                        with self.assertRaisesRegex(config.BootstrapError, "RECOVERY_HOST_VERSION_REVIEW_REQUIRED"):
                            recover.accepted_builds(self.installed, bundle)

    def test_recovery_takes_a_connector_the_upgrade_bridge_committed(self):
        # The converge put the bundle's pin in place (its record); a release's upgrade then committed another build,
        # and a later release whose upgrade rolled back went ready with the host still on it.
        full = {"schema_version": 1, "bundle_sha256": "d" * 64, "k3s": sha(NEW_K3S), "cloudflared": sha(NEW_CONNECTOR)}
        committed = [
            {"sha256": sha(NEW_CONNECTOR), "version": CONNECTOR_VERSION[NEW_CONNECTOR]},
            {"sha256": sha(BRIDGED_CONNECTOR), "version": "2026.9.4"},
        ]
        history = self.base / "connector-upgrade/state/committed.json"
        history.parent.mkdir(parents=True)
        with self.host(), patch.object(cluster, "UPGRADE_CONTROL", self.base / "connector-upgrade"):
            self.place(NEW_K3S, BRIDGED_CONNECTOR, full)
            with self.assertRaisesRegex(config.BootstrapError, "RECOVERY_HOST_VERSION_REVIEW_REQUIRED"):
                recover.accepted_builds(self.installed, self.later)
            history.write_bytes(cluster.history_bytes(committed))
            for mode, accepted in ((0o600, True), (0o644, False)):
                with self.subTest(mode=oct(mode)):
                    history.chmod(mode)
                    if accepted:
                        builds = recover.accepted_builds(self.installed, self.later)["cloudflared"]
                        self.assertIn(sha(BRIDGED_CONNECTOR), builds)
                    else:
                        with self.assertRaisesRegex(config.BootstrapError, "RECOVERY_HOST_VERSION_REVIEW_REQUIRED"):
                            recover.accepted_builds(self.installed, self.later)
            # A build the history never named stays foreign.
            history.chmod(0o600)
            self.place(NEW_K3S, b"synthetic cloudflared 2026.9.7", full)
            with self.assertRaisesRegex(config.BootstrapError, "RECOVERY_HOST_VERSION_REVIEW_REQUIRED"):
                recover.accepted_builds(self.installed, self.later)

    def test_recovery_reads_the_converge_marker_only_when_a_binary_needs_it(self):
        with self.host():
            for marker, mode in ((b"{", 0o600), (json.dumps({"schema_version": 1}).encode(), 0o600), (b"{}", 0o644)):
                with self.subTest(marker=marker, mode=oct(mode)):
                    # A host at the install's builds (or the bundle's) never depends on a broken record.
                    self.place(OLD_K3S, OLD_CONNECTOR, marker, mode)
                    recover.accepted_builds(self.installed, self.installed)
                    self.place(NEW_K3S, OLD_CONNECTOR, marker, mode)
                    recover.accepted_builds(self.installed, self.bundle)
                    # One at another build needs it, and a broken one stops recovery.
                    with self.assertRaisesRegex(config.BootstrapError, "INPUT_JSON_INVALID|CONVERGE_MARKER_INVALID"):
                        recover.accepted_builds(self.installed, self.later)

    @contextlib.contextmanager
    def host(self) -> Iterator[None]:
        """The binaries and the converge marker here, every file root's."""
        original = Path.stat

        def stat(path, *, follow_symlinks=True):
            values = list(original(path, follow_symlinks=follow_symlinks))
            values[4] = 0
            return os.stat_result(values)

        with (
            patch.object(cluster, "BINARY", self.k3s),
            patch.object(binaries, "CONNECTOR", self.connector),
            patch.object(recover, "CONVERGE_MARKER", self.marker),
            patch.object(Path, "stat", stat),
        ):
            yield

    def place(self, k3s: bytes | None, connector: bytes | None, marker: object, mode: int = 0o600) -> None:
        for path, content in ((self.k3s, k3s), (self.connector, connector), (self.marker, marker)):
            path.unlink(missing_ok=True)
            if content is not None:
                path.write_bytes(content if isinstance(content, bytes) else json.dumps(content).encode())
                path.chmod(mode if path == self.marker else 0o600)


if __name__ == "__main__":
    unittest.main()
