"""Converge of an installed host to its bundle's A/B connector slots and pinned host binaries.

A host installed before the A/B slots runs one connector unit, `cloudflared-platform.service`, and install.py refuses a
second bundle on an installed host, so only a new disk gets the slots. This moves such a host to them, and on any
installed host puts the bundle's slot units, pinned connector and pinned K3s (platform/versions.json) in place. The
host's kubectl is K3s's own `k3s kubectl`, so it comes with K3s; the `kubectl` entry in versions.json is installed
nowhere. Its first form takes the install bundle and the bundle of the currently accepted platform release (the drill
runs it on its own disposable host):

  /usr/bin/python3 -E -s <bundle>/installer/converge.py --installed-bundle <install bundle> --bundle <bundle>

The host converge agent (contracts/host-converge-v1) runs it from the bundle it staged, with the arm marker in place of
the install bundle and the release ledger, the signed intent, the host lock it already holds and its confirmation pipe:

  converge.py --arm <state>/armed.json --intent <stage>/intent.json --bundle <stage>/bundle --lock-fd 3 --echo-fd 4
  converge.py --rollback --arm <state>/armed.json --lock-fd 3

Both paths put the bundle's host agent, its trust policy and units in place as the arm does (converge_agent.py; only
the arm enables them), and need a bundle that carries them at a sequence of 1 or more (CONVERGE_BUNDLE_INCOMPLETE,
CONVERGE_BUNDLE_UNSEQUENCED). The converge marker records that sequence. On the agent's path, after a change and every
gate, the run asks the agent for the release daemon's echo through the new connection and rolls back without it
(converge_confirm.py, CONVERGE_UNCONFIRMED). Arguments that do not parse answer CONVERGE_ARGUMENTS_INVALID on the
result line, which stays within 4 KiB.

The whole run, and `--rollback`, holds the shared host lock (host.HOST_LOCK, created if missing), which the upgrade
helper, the install and recovery hold for theirs: held elsewhere, the run is refused before any change
(CONVERGE_HOST_BUSY), and a helper started meanwhile answers HOST_BUSY without touching anything. The run sets PATH to
FIXED_PATH first, every program it runs gets that PATH alone (runner.command's fixed environment), and systemctl runs
by its absolute path, its own calls and the observer profile's checks (observer_policy.py) alike.

1. Checks that change nothing: root, the install's completion marker, the same profile, this bundle's own script, the
   accepted release's bundle (before any release, the install's own), and that each binary and unit file it would
   replace is the install's, the last converge's (recover.CONVERGE_MARKER) or this bundle's; anything else stops for
   review, and so do a K3s pin older than the running kubelet or more than one minor ahead of it, and K3s's unit or
   configuration file when it is not the bundle's (the new K3s restarts on them). A connector pin below the newest
   build root's committed history names, or at that version with another digest, stops for review the way the
   upgrade helper refuses such a request (CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED,
   CONVERGE_CONNECTOR_SHA_CONFLICT_REVIEW_REQUIRED), and a history that is not root's 0600 file in the contract's form
   stops too (CONVERGE_CONNECTOR_HISTORY_INVALID). A host already on the bundle's layout and pins, its Node's kubelet
   on the K3s pin, answers `already_converged` and changes nothing; a pinned K3s binary whose Node the API cannot name
   stops (CONVERGE_CLUSTER_UNAVAILABLE) rather than being restarted again. An upgrade helper still running after
   HELPER_IDLE_SECONDS stops the run too (CONVERGE_UPGRADE_HELPER_RUNNING): run it again once the helper's run ended.
2. Stops the upgrade watch (and lifts a start limit that stopped it or its helper), so no helper run changes the
   connector from here until the run starts the watch again; a helper the watch started since the check answers
   HOST_BUSY and exits, and one still running HELPER_IDLE_SECONDS later stops the run with the watch put back and
   nothing else touched (CONVERGE_UPGRADE_HELPER_RUNNING). Only then it surveys the host
   again for what it changes, downloads the pinned builds the host lacks into a root-only directory, checking each
   SHA-256, and keeps there a copy of every file it may change and the connector units' states (the watch's as it was
   before it stopped): the host's original state, kept to the end. A refusal or a failure before the copies are kept
   only starts the watch again if it ran.
3. Loads the bundle's observer AppArmor profile (the observer reads the slot units), puts the agent's files in place
   (a new agent build only once it answers its selftest), drops a run the helper left
   pending with the binaries it kept in a slot (its next run would otherwise put back the slot that run started from),
   lays down the slot layout and units as a fresh install does (cluster.py) and moves the connector, new connection
   first: the target slot starts with the pinned build and passes the slot health check (connector_health.py, the
   upgrade helper's gate) before the active-slot marker names it and the old unit stops. A changed slot unit moves the
   connector to the other slot the same way; a kept slot runs alone (a candidate left running in the other slot
   stops). The upgrade helper (a static binary) replaces an earlier Python one, its directories get their owners, and
   once the watch runs again root's committed history names the pinned build and the protocol marker tells the release
   daemon the host runs the upgrade bridge (contracts/connector-upgrade-v1).
4. Checks the connector is converged (the active slot and the upgrade watch `active`, the other slot neither; a slot
   restarting once gets the health check's time to come back), then replaces K3s last, on its one node: restart, then
   the API and the Node Ready on the pinned kubelet version. A systemd that cannot say how K3s runs stops the run
   before K3s changes (CONVERGE_K3S_INVOCATION_UNKNOWN).
5. Checks the host is converged, the installed agent answers its selftest (on an armed host, with its units enabled
   and watching) and, on the agent's path, the echo came back; then records the pins and slot units it now runs and the
   bundle's sequence (the converge marker), then drops the kept copies.

A failure or an interrupt puts every kept file and unit state back, connector first (the original unit starts before
the new slot stops). K3s goes back only while its new build is not yet in place: once that build may have started,
Kubernetes supports no downgrade, so K3s stays on the pin and the converge marker records it; the rollback restarts
K3s only when it has not started since its binary was replaced (the systemd invocation the run read once the pinned
binary was in place, or none read: the earlier build may still run) or does not run, waits for the Node Ready on the
pin and says so (`"k3s": "kept_pinned"`; a Node that never gets Ready, or a systemd that cannot say whether K3s
started, leaves `k3s.service` for owner review, and each `--rollback` waits again). Which build K3s stays on comes
from its binary: the pin, or the build it was before (the write never happened); any other leaves the binary's path
for review. A run cut off before its rollback finished keeps its copies and stops the next run until `--rollback` puts
them back; one cut off after it converged only has its record finished by `--rollback`. An interrupt before the run
changed anything answers `refused`/CONVERGE_INTERRUPTED with the host as it was (the agent's TRANSPORT_UNCONFIRMED),
and one that comes once the outcome is decided is ignored: it never changes the result line.
"""

import argparse
import contextlib
import hashlib
import json
import os
import re
import shutil
import signal
import sqlite3
import stat
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from types import FrameType
from typing import NoReturn

import binaries
import cluster
import connector_health
import converge_agent
import converge_confirm
import converge_inputs
import host
import node_address
import observer_policy
import recover
from runner import FIXED_PATH, SYSTEMCTL, command

from config import BootstrapError, checksum, load_bundle, read_json, require

EVENT = "vps_host_converge"
# The run's PATH (main sets it first; runner.command gives every child that PATH alone) and systemctl by its absolute
# path (runner.FIXED_PATH, runner.SYSTEMCTL): nothing the session's own environment holds chooses a program it runs.
# Root-only: the downloads, and the host's original files and unit states until the run ends.
STATE = Path("/var/lib/personal-cloud/converge")
CONNECTOR_UNITS = (
    recover.LEGACY_CONNECTOR,
    "cloudflared-platform@a.service",
    "cloudflared-platform@b.service",
    recover.UPGRADE_WATCH,
)
RUNNING = frozenset({"active", "activating", "reloading"})
SIGNALS = (signal.SIGHUP, signal.SIGINT, signal.SIGTERM)
# How long an upgrade helper the watch started while this run holds the host lock gets to answer HOST_BUSY and exit.
HELPER_IDLE_SECONDS = 15.0
# The upgrade bridge's committed history against the bundle's connector pin (cluster.committed_order).
HISTORY_CODES = {
    "DOWNGRADE": "CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED",
    "SHA_CONFLICT": "CONVERGE_CONNECTOR_SHA_CONFLICT_REVIEW_REQUIRED",
    "HISTORY_INVALID": "CONVERGE_CONNECTOR_HISTORY_INVALID",
}
PINNED = recover.PINNED
# What the converge marker (recover.CONVERGE_MARKER) records, by name as SHA-256: the pinned builds and the slot units'
# renderings, beside the bundle's.
RECORDED = (*PINNED, *cluster.SLOT_UNITS)
# The K3s unit and configuration a K3s restart reads, as node_address.k3s_files names them.
K3S_FILES = ("k3s.service", "k3s-config.yaml")
TEMPLATE = cluster.SLOT_UNITS[0]
# A K3s version as versions.json and the Node's kubelet give it (the Fleet observer reads the same form).
K3S_VERSION = re.compile(r"v(\d{1,4})\.(\d{1,4})\.(\d{1,4})\+k3s(\d{1,4})")
K3S_KEPT = {"k3s": "kept_pinned"}
# The paths and units a failed rollback lists on the result line, which the contract caps at 4 KiB.
MAX_REMAINING = 16


class Undone(BootstrapError):
    """A run that failed after changing the host: its rollback finished, or left `remaining` for review. `k3s_kept`:
    K3s stays on the pinned build, which may have started (no downgrade)."""

    def __init__(self, code: str, remaining: list[str], *, k3s_kept: bool = False) -> None:
        super().__init__(code)
        self.remaining = remaining
        self.k3s_kept = k3s_kept


@dataclass(frozen=True)
class Run:
    bundle: Path
    earlier: dict[str, frozenset[str]]  # by name (RECORDED), what the host may have and the run replaces, as SHA-256
    legacy_units: frozenset[str]  # the single connector unit's files the run accepts, as SHA-256
    versions: dict  # the bundle's pins
    node: str
    timeout: float  # each slot health check
    agent: converge_agent.Bundled  # the host agent as the bundle carries it
    echo: int | None = None  # the agent's confirmation pipe (--echo-fd); None: no confirmation


@dataclass(frozen=True)
class Host:
    """What a converge would change: each flag is true where the host already is the bundle's."""

    slot: str | None  # the active connector slot; None on a host installed before the slots
    k3s: bool  # K3s is the pinned build
    connector: bool  # the connector that runs (the single unit's, or the active slot's) is the pinned build
    compat: bool  # the compatibility copy beside the slots is the pinned build
    layout: bool  # the slots' env files, the upgrade helper and the bridge's marker and history are the bundle's
    outdated_units: frozenset[str]  # the slot units whose file is absent or an earlier rendering than the bundle's
    units: bool  # the active slot and the upgrade watch are enabled and running, and no single unit file is left
    policy: bool  # the observer AppArmor profile is this release's
    agent: bool = True  # the host agent's files, record and directories are the bundle's (or a kept later build)

    def connector_converged(self) -> bool:
        flags = (self.connector, self.compat, self.layout, self.units, self.policy)
        return self.slot is not None and not self.outdated_units and all(flags)

    def converged(self) -> bool:
        return self.k3s and self.agent and self.connector_converged()


def event(phase: str, status: str) -> None:
    """A progress line; a closed terminal never stops the run or its rollback."""
    with contextlib.suppress(OSError):
        print(json.dumps({"event": EVENT, "phase": phase, "status": status}), flush=True)


def base() -> Path:
    """The connector directory: the compatibility copy, the slots, the marker and the upgrade helper."""
    return binaries.CONNECTOR.parent


def single_unit_path() -> Path:
    return cluster.SYSTEMD / recover.LEGACY_CONNECTOR


def slot_unit(slot: str) -> str:
    return "cloudflared-platform@" + slot + ".service"


def other_slot(slot: str) -> str:
    return "b" if slot == "a" else "a"


def pin(versions: dict, name: str) -> str:
    return versions[name]["linux_amd64_sha256"]


def digest(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def slot_unit_text(bundle: Path, name: str) -> bytes:
    """A slot unit as the bundle renders it on the host (cluster.slot_units)."""
    return cluster.unit_text(bundle, name, str(binaries.CONNECTOR))


def answer(verb: str, unit: str) -> str:
    return command([SYSTEMCTL, verb, unit], timeout=30, check=False).stdout.decode(errors="replace").strip()


def running(unit: str) -> bool:
    return answer("is-active", unit) in RUNNING


def unit_state(unit: str) -> dict[str, bool]:
    return {"enabled": answer("is-enabled", unit) == "enabled", "active": running(unit)}


def settled(unit: str, wait: float) -> str:
    """The unit's `is-active` answer; one still starting or restarting (`activating`, `reloading`) is asked again each
    second for up to `wait` seconds."""
    deadline = time.monotonic() + wait
    found = answer("is-active", unit)
    while found in RUNNING - {"active"} and time.monotonic() < deadline:
        time.sleep(1)
        found = answer("is-active", unit)
    return found


def helper_idle() -> bool:
    """No upgrade helper runs. One still starting (`activating`: a oneshot's run) gets HELPER_IDLE_SECONDS: while this
    run holds the host lock, a helper its watch starts answers HOST_BUSY and exits at once."""
    return settled(cluster.HELPER_SERVICE, HELPER_IDLE_SECONDS) not in RUNNING


def k3s_run() -> tuple[str, str]:
    """K3s's current run as systemd names it: its InvocationID, new at each start ("" before the first), and its
    ActiveState. A systemd that does not answer stops the caller (CONVERGE_K3S_INVOCATION_UNKNOWN): no step guesses
    whether K3s started."""
    argv = [SYSTEMCTL, "show", "--property=InvocationID", "--property=ActiveState", "k3s.service"]
    try:
        output = command(argv, timeout=30).stdout.decode(errors="replace")
    except BootstrapError:
        raise BootstrapError("CONVERGE_K3S_INVOCATION_UNKNOWN") from None
    found: dict[str, str] = {}
    for line in output.splitlines():
        name, _, value = line.partition("=")
        found[name] = value.strip()
    require(found.get("ActiveState") and "InvocationID" in found, "CONVERGE_K3S_INVOCATION_UNKNOWN")
    return found["InvocationID"], found["ActiveState"]


def same(path: Path, content: bytes) -> bool:
    found = host.real_path(path)
    return found.is_file() and found.read_bytes() == content


def pinned(path: Path, expected: str) -> bytes:
    """A build's bytes, used only while they still have the pinned SHA-256."""
    content = host.real_path(path).read_bytes()
    require(digest(content) == expected, "BINARY_CHECKSUM_MISMATCH")
    return content


# Checks ---------------------------------------------------------------------------------------------------------------


def current_release(installed: Path, bundle: Path, public: dict) -> None:
    """The bundle of the currently accepted platform release, or the install's own on a host not released since."""
    own = checksum(installed / "manifest.json") == checksum(bundle / "manifest.json")
    try:
        recover.accepted_release(public["profile"], public)
    except BootstrapError as error:
        require(own and str(error) in {"RECOVERY_LEDGER_MISSING", "RECOVERY_RELEASE_MISSING"}, str(error))
    except sqlite3.OperationalError as error:
        # A ledger the release API never opened has no releases table: no release either.
        require(own and str(error).startswith("no such table"), "RECOVERY_LEDGER_INVALID")


def install_builds(installed: Path) -> dict[str, set[str]]:
    """The install's pins and slot units, by name (RECORDED), as SHA-256; an install before the slots wrote none."""
    versions = read_json(installed / "versions.json")
    found = {name: {pin(versions, name)} for name in PINNED}
    for name in cluster.SLOT_UNITS:
        written = (installed / "units" / name).is_file()
        found[name] = {digest(slot_unit_text(installed, name))} if written else set()
    return found


def earlier_builds(found: dict[str, set[str]]) -> dict[str, frozenset[str]]:
    """What a run may replace, by name (RECORDED), as SHA-256: `found` (the install's builds, or on the agent's path
    what the host had when it was first armed), and those the last converge put in place or kept (the converge
    marker). A marker from a bundle with other slot units still reads: a unit it does not name has nothing recorded,
    and one it names that this bundle no longer has is never replaced by name."""
    builds = {name: set(found.get(name, set())) for name in RECORDED}
    for name, value in recover.converge_record().items():
        if name in builds:
            builds[name].add(value)
    return {name: frozenset(values) for name, values in builds.items()}


def legacy_renderings(*bundles: Path) -> set[str]:
    """The single connector unit as each bundle renders it on the host, as SHA-256 (one without it renders none)."""
    return {
        digest(cluster.unit_text(source, recover.LEGACY_CONNECTOR, str(binaries.CONNECTOR)))
        for source in bundles
        if (source / "units" / recover.LEGACY_CONNECTOR).is_file()
    }


def checked(
    public: dict, agent: converge_agent.Bundled, found: tuple[dict, set[str]], timeout: float, echo: int | None
) -> Run:
    """The refusals both paths share, last before any host change: no run left part-way, no upgrade helper running,
    a connector pin the upgrade bridge's history allows, the connector's token, and the confirmation pipe."""
    bundle = agent.directory
    require(not host.real_path(STATE).exists(), "CONVERGE_PREVIOUS_RUN_INCOMPLETE")
    # The upgrade helper moves the connector too and holds the host lock for its whole run, so a run of its own finds
    # the lock taken (CONVERGE_HOST_BUSY); one running now holds no lock (an earlier helper's run). The watch stops
    # before the run surveys what it changes (quiet_helper).
    require(helper_idle(), "CONVERGE_UPGRADE_HELPER_RUNNING")
    # A connector the upgrade bridge committed above the pin stays: putting the pin in place would go back, which the
    # helper refuses too (the same check, on contracts/connector-upgrade-v1's history cases).
    order = cluster.committed_order(cluster.pinned_build(bundle))
    require(not order, HISTORY_CODES.get(order, "CONVERGE_CONNECTOR_HISTORY_INVALID"))
    recover.transport_credential()
    if echo is not None:
        converge_confirm.channel(echo)
    builds, legacy = found
    return Run(
        bundle=bundle,
        earlier=earlier_builds(builds),
        legacy_units=frozenset(legacy | legacy_renderings(bundle)),
        versions=read_json(bundle / "versions.json"),
        node=public["profile"]["observer_node_key"],
        timeout=timeout,
        agent=agent,
        echo=echo,
    )


def own_script(bundle: Path) -> None:
    require(Path(__file__).resolve() == (bundle / "installer/converge.py").resolve(), "CONVERGE_SCRIPT_NOT_IN_BUNDLE")


def prepared(installed: Path, bundle: Path, timeout: float, echo: int | None = None) -> Run:
    """The owner's path (--installed-bundle): every refusal that needs no survey of the connector, before any host
    change."""
    require(os.geteuid() == 0, "ROOT_REQUIRED_FOR_OWNER_CONVERGE")
    node_address.supported()
    original, public = load_bundle(installed), load_bundle(bundle)
    require(host.bootstrap_completed(checksum(installed / "manifest.json")), "CONVERGE_BOOTSTRAP_MARKER_MISSING")
    require(
        all(original["profile"][key] == public["profile"][key] for key in recover.PROFILE_FIELDS),
        "CONVERGE_PROFILE_CHANGED",
    )
    own_script(bundle)
    agent = converge_agent.bundled(bundle, public)
    current_release(installed, bundle, public)
    found = (install_builds(installed), legacy_renderings(installed))
    return checked(public, agent, found, timeout, echo)


def prepared_armed(arm: Path, intent: Path, bundle: Path, timeout: float, echo: int | None) -> Run:
    """The host agent's path (--arm, --intent): the same refusals with the arm marker in place of the install bundle
    and the ledger, which this path never opens; the intent must name this bundle (converge_inputs)."""
    require(os.geteuid() == 0, "ROOT_REQUIRED_FOR_OWNER_CONVERGE")
    node_address.supported()
    public = load_bundle(bundle)
    marker = converge_inputs.armed(arm)
    converge_inputs.same_host(marker, public["profile"])
    own_script(bundle)
    agent = converge_agent.bundled(bundle, public)
    converge_inputs.agrees(converge_inputs.intent(intent), agent)
    return checked(public, agent, converge_inputs.baseline_builds(marker), timeout, echo)


def kubelet(node: str) -> object:
    """The kubelet version the Node reports, the K3s build that runs; None when the API cannot say within the K3s
    deadline (one busy answer never rolls a finished connector move back)."""
    try:
        found = node_address.until(lambda: node_address.node_object(node), "CONVERGE_CLUSTER_UNAVAILABLE")
    except BootstrapError:
        return None
    return found.get("status", {}).get("nodeInfo", {}).get("kubeletVersion")


def k3s_current(run: Run, *, first: bool = False) -> bool:
    """K3s is the bundle's pin, as the binary and as the Node's kubelet (True), or an earlier one (False); any other
    binary stops for review. A pinned binary whose Node reports another kubelet is not current: it is in place but
    never restarted. One whose Node the API cannot name within the K3s deadline stops the run's `first` survey, before
    any change (a converged host is never taken for one to restart on a slow answer); a later survey takes it as not
    current."""
    binary = host.real_path(cluster.BINARY)
    found = checksum(binary) if binary.is_file() else None
    require(found in {*run.earlier["k3s"], pin(run.versions, "k3s")}, "CONVERGE_K3S_BINARY_REVIEW_REQUIRED")
    if found != pin(run.versions, "k3s"):
        return False
    running = kubelet(run.node)
    require(running is not None or not first, "CONVERGE_CLUSTER_UNAVAILABLE")
    return running == run.versions["k3s"]["version"]


def k3s_version(value: object) -> tuple[int, ...]:
    match = K3S_VERSION.fullmatch(value) if isinstance(value, str) else None
    if match is None:
        raise BootstrapError("CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED")
    return tuple(int(part) for part in match.groups())


def k3s_configuration(bundle: Path) -> None:
    """Before K3s changes, read only: the pinned build restarts on the host's K3s unit and configuration file, so each
    must be the bundle's rendering (or exactly its form before the fixed node address, node_address.py). A release
    that changes them needs owner review first; recovery refuses it too."""
    for name, path, _ in node_address.k3s_files():
        if name in K3S_FILES:
            found = host.real_path(path)
            desired = (bundle / "units" / name).read_bytes()
            require(
                found.is_file() and node_address.accepted(name, found.read_bytes(), desired),
                "CONVERGE_K3S_CONFIGURATION_REVIEW_REQUIRED",
            )


def reviewed(run: Run, found: Host) -> None:
    """The refusals that read only what changes: K3s's step and its unit and configuration when K3s changes, the
    observer profile when it changes."""
    if not found.k3s:
        supported_k3s_step(run)
        k3s_configuration(run.bundle)
    if not found.policy:
        observer_policy.preflight(run.bundle)


def supported_k3s_step(run: Run) -> None:
    """Before any change, read only: the pin is the running kubelet's minor or the next one, never older. Kubernetes
    supports neither a skipped minor nor a downgrade, and a run never takes K3s back once its new build started."""
    running = kubelet(run.node)
    require(isinstance(running, str), "CONVERGE_CLUSTER_UNAVAILABLE")
    found, wanted = k3s_version(running), k3s_version(run.versions["k3s"]["version"])
    require(
        wanted >= found and wanted[0] == found[0] and wanted[1] <= found[1] + 1,
        "CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED",
    )


def connector_current(run: Run, slot: str | None) -> tuple[bool, bool]:
    """(the running connector is the pin, the compatibility copy is). Before the slots the single unit runs the copy,
    which must be an earlier pin or the bundle's; a slot runs whatever build the upgrade helper installed."""
    wanted = pin(run.versions, "cloudflared")
    accepted = set(run.earlier["cloudflared"])
    active = ""
    if slot is not None:
        binary = host.real_path(base() / "slots" / slot / "cloudflared")
        active = checksum(binary) if binary.is_file() else ""
        accepted |= {active} - {""}
    binaries.connector_preflight(run.versions, accepted)
    copy = host.real_path(binaries.CONNECTOR)
    compat = copy.is_file() and checksum(copy) == wanted
    if slot is None:
        require(copy.is_file(), "CONVERGE_CONNECTOR_BINARY_MISSING")
        return compat, compat
    return active == wanted, compat


def single_unit(run: Run) -> bool:
    """Whether the single connector unit's file is there; only the install's (on the agent's path, the one the first
    arm saw) or the bundle's rendering is accepted."""
    path = host.real_path(single_unit_path())
    if not path.exists():
        return False
    require(path.is_file() and checksum(path) in run.legacy_units, "CONVERGE_CONNECTOR_UNIT_REVIEW_REQUIRED")
    return True


def layout_current(bundle: Path) -> bool:
    """Whether the slots' env files and the upgrade helper are the bundle's, no earlier helper is left, the helper left
    no run pending and nothing in a slot (cluster.helper_settled), and the bridge's marker and committed history are
    the bundle's (cluster.bridge_current)."""
    files = all(same(path, content) for path, content in cluster.slot_files(bundle, base()).items())
    retired = any(host.real_path(base() / name).exists() for name in cluster.RETIRED_HELPERS)
    return files and not retired and cluster.helper_settled(base()) and cluster.bridge_current(bundle)


def outdated_units(run: Run) -> frozenset[str]:
    """The slot units whose file is not the bundle's rendering: absent, or one a run replaces (the install's or the last
    converge's rendering); any other file stops for review."""
    outdated = set()
    for name in cluster.SLOT_UNITS:
        path = cluster.SYSTEMD / name
        if same(path, slot_unit_text(run.bundle, name)):
            continue
        found = host.real_path(path)
        if found.exists():
            accepted = found.is_file() and checksum(found) in run.earlier[name]
            require(accepted, "CONVERGE_HOST_CONFIGURATION_REVIEW_REQUIRED")
        outdated.add(name)
    return frozenset(outdated)


def units_current(slot: str | None, single: bool, wait: float) -> bool:
    """The active slot and the upgrade watch enabled and `active`, and the other slot neither (a candidate an upgrade
    helper's run left running when it was cut off): a slot still starting, or restarting after it exited
    (`activating`, which the health check's wait counts as running), has not converged. Such a unit is asked again for
    up to `wait` seconds: after a change, the slot health check's time, so one restart of a healthy slot never rolls
    the run back; before any change none, as a converged host taken for an unconverged one only has the run's steps
    leave it as it is."""
    if slot is None or single:
        return False
    other = slot_unit(other_slot(slot))
    return (
        answer("is-enabled", other) != "enabled"
        and not running(other)
        and all(
            answer("is-enabled", unit) == "enabled" and settled(unit, wait) == "active"
            for unit in (slot_unit(slot), recover.UPGRADE_WATCH)
        )
    )


def policy_current() -> bool:
    path = host.real_path(observer_policy.DESTINATION)
    return path.is_file() and digest(path.read_bytes()) == observer_policy.PROFILE_SHA256


def survey(run: Run, *, first: bool = False) -> Host:
    """The host against the bundle, read only; `first`: the survey before any change."""
    slot = recover.active_slot()
    single = single_unit(run)
    require(slot is not None or single, "CONVERGE_CONNECTOR_UNIT_MISSING")
    connector, compat = connector_current(run, slot)
    return Host(
        slot=slot,
        k3s=k3s_current(run, first=first),
        connector=connector,
        compat=compat,
        layout=layout_current(run.bundle),
        outdated_units=outdated_units(run),
        units=units_current(slot, single, 0 if first else run.timeout),
        policy=policy_current(),
        agent=converge_agent.survey(run.agent).current(),
    )


# What the host had --------------------------------------------------------------------------------------------------


def changed_files(bundle: Path, before: Host) -> list[Path]:
    """Every file the run may write or remove; K3s and the observer profile only when they change."""
    root = base()
    paths = [
        binaries.CONNECTOR,
        single_unit_path(),
        root / "active-slot",
        *(root / "slots" / slot / "cloudflared" for slot, _ in cluster.SLOT_PORTS),
        *cluster.slot_files(bundle, root),
        *(root / name for name in cluster.RETIRED_HELPERS),
        *(cluster.SYSTEMD / name for name in cluster.SLOT_UNITS),
        cluster.committed_history(),
        cluster.protocol_marker(),
        cluster.run_state(),
        *cluster.helper_leftovers(root),
        recover.CONVERGE_MARKER,
    ]
    if not before.k3s:
        paths.append(cluster.BINARY)
    if not before.policy:
        paths.append(observer_policy.DESTINATION)
    if not before.agent:
        paths.extend(converge_agent.agent_files())
    return paths


def directories() -> list[Path]:
    """The directories the run may create, parents first."""
    root = base()
    control = [cluster.UPGRADE_CONTROL, *(cluster.UPGRADE_CONTROL / name for name, *_ in cluster.UPGRADE_DIRECTORIES)]
    slots = [root / "slots", *(root / "slots" / s for s, _ in cluster.SLOT_PORTS)]
    return [STATE.parent, *control, *slots, *(path for path, *_ in converge_agent.layout())]


def record(snapshot: dict) -> None:
    host.write_file(STATE / "snapshot.json", json.dumps(snapshot, sort_keys=True).encode(), replace=True)


def keep(paths: list[Path], snapshot: dict) -> dict:
    """A root-only copy of each file the run may change (or a note that it was absent) and the units' states; a state
    the snapshot already holds (the upgrade watch's before quiet_helper stopped it) stays."""
    kept = STATE / "original"
    kept.mkdir(mode=0o700)
    files: list[dict] = []
    for number, path in enumerate(paths):
        found = host.real_path(path)
        if not found.exists():
            files.append({"path": str(path), "copy": None})
            continue
        require(found.is_file(), "HOST_FILE_INVALID")
        attributes = found.stat()
        shutil.copyfile(found, kept / str(number))
        mode, uid, gid = stat.S_IMODE(attributes.st_mode), attributes.st_uid, attributes.st_gid
        files.append({"path": str(path), "copy": str(number), "mode": mode, "uid": uid, "gid": gid})
    units = {unit: unit_state(unit) for unit in CONNECTOR_UNITS} | snapshot["units"]
    snapshot = {**snapshot, "files": files, "units": units}
    record(snapshot)
    return snapshot


def stage(versions: dict, before: Host) -> dict[str, Path]:
    """The pinned builds the host lacks, downloaded beside the kept copies; pinned_binary checks each SHA-256."""
    urls = {"cloudflared": binaries.connector_url, "k3s": cluster.k3s_url}
    staged = {}
    for name, current in (("cloudflared", before.connector), ("k3s", before.k3s)):
        if not current:
            staged[name] = STATE / name
            binaries.pinned_binary(staged[name], urls[name](versions), pin(versions, name), "CONVERGE_STAGE_CONFLICT")
            event(name, "downloaded")
    return staged


def discard(created: list[str], *, completed: bool = False) -> None:
    """The kept copies go (if the run got as far as making them), and their parent directory when the run created it
    and nothing else is left in it. A discard cut off part-way still leaves --rollback the right end: after a rollback
    the snapshot goes first (copies left without it are only dropped, never a snapshot whose copies are gone); after a
    run that converged (`completed`) it goes last, so --rollback still finishes that run's record."""
    state = host.real_path(STATE)
    snapshot = state / "snapshot.json"
    if state.exists():
        if not completed:
            snapshot.unlink(missing_ok=True)
        for item in state.iterdir():
            if item.is_dir() and not item.is_symlink():
                shutil.rmtree(item)
            elif item != snapshot:
                item.unlink()
        snapshot.unlink(missing_ok=True)
        state.rmdir()
    parent = host.real_path(STATE.parent)
    if str(STATE.parent) in created and parent.is_dir() and not any(parent.iterdir()):
        parent.rmdir()


# The change ---------------------------------------------------------------------------------------------------------


def healthy(slot: str, timeout: float) -> None:
    ok, reason = connector_health.wait_slot_healthy(slot, timeout=timeout, is_active_fn=running)
    require(ok, "CONVERGE_SLOT_" + reason)


def switch(old: str, slot: str, content: bytes, timeout: float) -> None:
    """New connection first: `slot` runs `content` and passes the upgrade helper's health check before the marker
    names it and `old` stops; then it must stay healthy on its own. A restart, so a process the slot already ran
    (an earlier build) never answers the health check for the new one."""
    root = base()
    cluster.slot_binary(root, slot, content)
    command([SYSTEMCTL, "restart", slot_unit(slot)], timeout=45, check=False)
    healthy(slot, timeout)
    event("connector", "slot_" + slot + "_healthy")
    cluster.activate_slot(root, slot)
    # The compatibility copy follows the active slot, as the upgrade helper keeps it.
    host.write_file(binaries.CONNECTOR, content, mode=0o755, replace=True)
    command([SYSTEMCTL, "enable", slot_unit(slot)], timeout=30)
    command([SYSTEMCTL, "disable", "--now", old], timeout=45)
    healthy(slot, timeout)
    event("connector", "slot_" + slot + "_alone")


def retire_single_unit() -> None:
    """A single unit's file goes once a slot runs alone; a fresh install never writes one."""
    path = host.real_path(single_unit_path())
    if path.exists():
        command([SYSTEMCTL, "disable", "--now", recover.LEGACY_CONNECTOR], timeout=45)
        path.unlink()
        command([SYSTEMCTL, "daemon-reload"])


def quiet_helper() -> None:
    """No upgrade helper run from here until the connector step starts the watch again (or a refusal or rollback puts
    its state back): the watch stops, a watch or helper its start limit stopped may start again, and a helper that
    runs now (one the watch started since the run's check) stops the run before it surveys or keeps anything, so no
    rollback ever puts files back under a helper that runs."""
    command([SYSTEMCTL, "stop", recover.UPGRADE_WATCH], timeout=30, check=False)
    command([SYSTEMCTL, "reset-failed", cluster.HELPER_SERVICE, recover.UPGRADE_WATCH], timeout=30, check=False)
    require(helper_idle(), "CONVERGE_UPGRADE_HELPER_RUNNING")


def watch_back(watch: dict[str, bool]) -> list[str]:
    """The upgrade watch as it was before quiet_helper stopped it, after a refusal or failure before the run kept its
    copies: started again when it ran (its enablement never changed). Answers what did not come back."""
    remaining: list[str] = []
    if watch["active"]:
        start = partial(command, [SYSTEMCTL, "start", recover.UPGRADE_WATCH], timeout=30)
        attempt(start, recover.UPGRADE_WATCH, remaining)
    return remaining


def connector(run: Run, before: Host, source: Path) -> str:
    """The slot layout and units as a fresh install lays them, then the pinned build running alone in the active slot,
    which it answers. The upgrade watch has not run since quiet_helper, so no helper run changes the host under it."""
    cluster.slot_layout(run.bundle, base())
    # A run the helper left pending would put back the slot it started from on its next run.
    cluster.settle_helper(base())
    # Each slot unit file there was reviewed (outdated_units): the install's, the last converge's or the bundle's.
    cluster.slot_units(run.bundle, str(binaries.CONNECTOR), replace=True)
    command([SYSTEMCTL, "daemon-reload"])
    content = pinned(source, pin(run.versions, "cloudflared"))
    if before.slot is None:
        slot = "a"
        switch(recover.LEGACY_CONNECTOR, slot, content, run.timeout)
    elif not before.connector or TEMPLATE in before.outdated_units:
        # A new build or a changed slot unit starts in the other slot; the active one keeps running until then.
        slot = other_slot(before.slot)
        switch(slot_unit(before.slot), slot, content, run.timeout)
    else:
        slot = before.slot
        command([SYSTEMCTL, "enable", "--now", slot_unit(slot)], timeout=45)
        healthy(slot, run.timeout)
        # The active slot runs alone: a candidate a cut-off helper run left in the other one stops.
        other = slot_unit(other_slot(slot))
        if answer("is-enabled", other) == "enabled" or running(other):
            command([SYSTEMCTL, "disable", "--now", other], timeout=45)
        if not before.compat:
            host.write_file(binaries.CONNECTOR, content, mode=0o755, replace=True)
    command([SYSTEMCTL, "enable", recover.UPGRADE_WATCH], timeout=30)
    # A changed watch restarts on its new file; an unchanged one only starts if it was not running.
    verb = "restart" if recover.UPGRADE_WATCH in before.outdated_units else "start"
    command([SYSTEMCTL, verb, recover.UPGRADE_WATCH], timeout=30)
    retire_single_unit()
    # The pinned build runs alone and the watch runs: the bridge may take requests from here.
    cluster.bridge(run.bundle)
    return slot


def node_ready(node: str, version: str) -> bool:
    """Ready on this kubelet version: a Ready condition from before a restart names the earlier one."""
    status = (node_address.node_object(node) or {}).get("status", {})
    conditions = status.get("conditions", [])
    ready = any(item.get("type") == "Ready" and item.get("status") == "True" for item in conditions)
    return ready and status.get("nodeInfo", {}).get("kubeletVersion") == version


def k3s_ready(node: str, version: str) -> None:
    """The API answers and the Node is Ready on this kubelet version."""
    node_address.until(node_address.api_ready, "CONVERGE_CLUSTER_UNAVAILABLE")
    node_address.until(lambda: node_ready(node, version), "CONVERGE_NODE_NOT_READY")


def replace_k3s(run: Run, staged: Path, snapshot: dict) -> None:
    """One node: the pinned K3s restarts (its containers keep running, KillMode=process), and the run goes on only once
    the API answers and the Node is Ready on the pinned kubelet. A systemd that cannot say how K3s runs stops the run
    before K3s changes. The snapshot says first that from here the rollback never puts the original K3s back, which
    build it keeps instead and the build the binary was until now; then, read once the pinned binary is in place, K3s's
    systemd invocation: any start since runs the pinned build, and a K3s still on that invocation (or a run cut off
    before it was noted) may run the earlier one (restore)."""
    content = pinned(staged, pin(run.versions, "k3s"))
    k3s_run()
    snapshot.update(
        k3s_started=True,
        k3s_version=run.versions["k3s"]["version"],
        k3s_sha256=pin(run.versions, "k3s"),
        k3s_original=recover.host_build(cluster.BINARY),
        bundle_sha256=checksum(run.bundle / "manifest.json"),
    )
    record(snapshot)
    host.write_file(cluster.BINARY, content, mode=0o755, replace=True)
    snapshot["k3s_invocation"] = k3s_run()[0]
    record(snapshot)
    command([SYSTEMCTL, "restart", "k3s.service"], timeout=120)
    k3s_ready(run.node, run.versions["k3s"]["version"])


def recorded(run: Run) -> dict[str, object]:
    """The converge marker's content: what this run put in place, and the bundle's place in `main`'s order, which the
    agent's arm reads as its floor when it rebuilds its state (recover.converge_point)."""
    units = {name: digest(slot_unit_text(run.bundle, name)) for name in cluster.SLOT_UNITS}
    pins = {name: pin(run.versions, name) for name in PINNED}
    bundle = {"schema_version": 1, "bundle_sha256": checksum(run.bundle / "manifest.json")}
    return {**bundle, **pins, **units, **run.agent.marker()}


def write_marker(content: dict[str, object]) -> None:
    host.write_file(recover.CONVERGE_MARKER, json.dumps(content, sort_keys=True).encode(), replace=True)


def confirm(run: Run) -> None:
    """The host as the run left it, checked last: the installed agent answers selftest and, on an armed host, its
    units still watch for requests; then, with the agent's confirmation pipe (--echo-fd), the release daemon's echo
    through the new connection (converge_confirm). A failure rolls the run back."""
    converge_agent.gate()
    if run.echo is not None:
        # The agent starts its echo wait on this line alone: no other line names the confirming phase.
        event("confirming", "waiting")
        converge_confirm.confirmed(run.echo)


def apply(run: Run, before: Host, staged: dict[str, Path], snapshot: dict) -> dict[str, object]:
    if not before.policy:
        observer_policy.install(run.bundle)
        event("observer_policy", "enforcing")
    if not before.agent:
        # The agent before the connector and K3s: a build that fails its selftest stops the run before either moves.
        converge_agent.install(run.agent, converge_agent.survey(run.agent))
        event("agent", "installed")
    default = binaries.CONNECTOR if before.slot is None else base() / "slots" / before.slot / "cloudflared"
    slot = connector(run, before, staged.get("cloudflared", default))
    event("connector", "slot_" + slot)
    # The connector is done before K3s moves, so a failure up to here puts everything back.
    require(survey(run).connector_converged(), "CONVERGE_INCOMPLETE")
    if not before.k3s:
        replace_k3s(run, staged["k3s"], snapshot)
        event("k3s", "ready")
    require(survey(run).converged(), "CONVERGE_INCOMPLETE")
    confirm(run)
    # Converged: from here a hangup no longer turns the run into a rollback, and a --rollback after a run cut off from
    # here on only finishes its record (finish).
    quiet()
    marker = recorded(run)
    record({**snapshot, "completed": marker})
    snapshot["completed"] = marker
    updated = before.outdated_units or not before.layout
    return {
        "slot": slot,
        "layout": "migrated" if before.slot is None else ("updated" if updated else "kept"),
        "connector": "current" if before.connector else "replaced",
        "k3s": "current" if before.k3s else "replaced",
        "observer_policy": "current" if before.policy else "replaced",
        "agent": "current" if before.agent else "replaced",
    }


# Rollback -----------------------------------------------------------------------------------------------------------


def attempt(step: Callable[[], object], name: str, remaining: list[str]) -> object:
    """One rollback step; a failure is noted and the rollback goes on to the next."""
    try:
        return step()
    except (BootstrapError, OSError, ValueError, KeyError, TypeError):
        remaining.append(name)
        return False


def put_back(item: dict) -> bool:
    """The kept original at its path again; answers whether that changed the file."""
    content = (STATE / "original" / item["copy"]).read_bytes()
    if same(Path(item["path"]), content):
        return False
    host.write_file(item["path"], content, mode=item["mode"], uid=item["uid"], gid=item["gid"], replace=True)
    return True


def remove(path: Path) -> None:
    """A file the run created; the observer profile leaves the kernel first (when it loaded at all)."""
    if path == observer_policy.DESTINATION:
        observer_policy.unload()
    host.real_path(path).unlink(missing_ok=True)


def units_back(states: dict[str, dict[str, bool]], remaining: list[str]) -> None:
    """Units that ran start first, then the ones the run started stop, then each unit's enablement as it was."""
    for unit, state in states.items():
        if state["active"]:
            attempt(partial(command, [SYSTEMCTL, "start", unit], timeout=45), unit, remaining)
    for unit, state in states.items():
        if not state["active"]:
            attempt(partial(command, [SYSTEMCTL, "stop", unit], timeout=45, check=False), unit, remaining)
    for unit, state in states.items():
        verb = "enable" if state["enabled"] else "disable"
        attempt(partial(command, [SYSTEMCTL, verb, unit], timeout=30, check=False), unit, remaining)


def k3s_kept(snapshot: dict) -> bool:
    """Whether K3s stays on the pinned build, decided from the binary itself once the run had begun putting that build
    in place (replace_k3s): the pinned build may have started (or the host had it already), so it stays; the build the
    binary was before means its write never happened, so K3s never changed. Any other build is not the run's: it stops
    for owner review, never recorded or restarted."""
    if not snapshot.get("k3s_started"):
        return False
    found = recover.host_build(cluster.BINARY)
    if found == snapshot["k3s_sha256"]:
        return True
    require(found == snapshot["k3s_original"], "CONVERGE_K3S_BINARY_REVIEW_REQUIRED")
    return False


def started_since(noted: str | None) -> bool:
    """Whether K3s runs and started since the run noted its invocation with the pinned binary in place, so it runs the
    pinned build. None: the run was cut off before it noted one, so it may not have. A systemd that cannot say stops
    (k3s_run): never a restart on a guess."""
    if noted is None:
        return False
    found, state = k3s_run()
    return found not in {"", noted} and state in RUNNING


def pinned_k3s(snapshot: dict) -> None:
    """K3s running the pinned build, then the API and the Node Ready on it. Restarted only when it has not started
    since the run replaced its binary (its systemd invocation is still the one the run noted then, or the run noted
    none: a restart that failed before systemd queued it, or a run cut off before it), since the earlier build may
    still run, or when it does not run at all; the pinned build is the only one that may run now, so that restart is
    safe. A K3s started since runs the pinned build, perhaps still starting: it only gets time, so neither a slow API
    answer nor a slow start restarts it, and each --rollback waits for it again. When systemd cannot say, K3s is left
    for review as it is."""
    node, version = snapshot["node"], snapshot["k3s_version"]
    if not started_since(snapshot.get("k3s_invocation")):
        command([SYSTEMCTL, "restart", "k3s.service"], timeout=120, check=False)
    k3s_ready(node, version)


def record_kept_k3s(snapshot: dict) -> None:
    """The kept K3s build (the binary is that build: k3s_kept) in the converge marker, beside what the marker recorded
    before the run (restore leaves it as it was), so a later converge replaces that build and recovery accepts it
    (recover.accepted_builds). The marker's point stays the last converged run's: this run did not converge."""
    write_marker(
        {
            **recover.converge_record(),
            **(recover.converge_point() or {}),
            "schema_version": 1,
            "bundle_sha256": snapshot["bundle_sha256"],
            "k3s": snapshot["k3s_sha256"],
        }
    )


def restore(snapshot: dict) -> tuple[list[str], bool]:
    """The host's original files and unit states, connector first; answers what did not come back (nothing: all
    did) and whether K3s stays on its new build. Once that build may have started (k3s_started), Kubernetes supports no
    downgrade: the original K3s is never put back, the converge marker records the pinned build instead, and the
    rollback makes that build run, its Node Ready. A K3s binary that is neither build is left for review (its path in
    what did not come back). From then on the binary and the marker are only K3s's step's: the run itself writes the
    marker only once converged, so it is still the one before the run, or that and a K3s build an earlier rollback of
    this run kept, which the record never drops."""
    remaining: list[str] = []
    started = bool(snapshot.get("k3s_started"))
    held = {str(cluster.BINARY), str(recover.CONVERGE_MARKER)} if started else set()
    files = [item for item in snapshot["files"] if item["path"] not in held]
    kept = [item for item in files if item["copy"] is not None]
    for item in kept:
        attempt(partial(put_back, item), item["path"], remaining)
    attempt(partial(command, [SYSTEMCTL, "daemon-reload"]), "daemon-reload", remaining)
    units_back(snapshot["units"], remaining)
    for item in files:
        if item["copy"] is None:
            attempt(partial(remove, Path(item["path"])), item["path"], remaining)
    # The run's new directories go, but for two it keeps even when it made them: STATE's parent, and the host-converge
    # parent, which the release daemon's pod may have mounted meanwhile (root's 0755 and empty, as kubelet would make
    # it, so every later converge and arm takes it).
    kept_directories = {STATE.parent, converge_agent.CONTROL}
    for directory in reversed(snapshot["directories"]):
        if Path(directory) not in kept_directories:
            shutil.rmtree(directory, ignore_errors=True)
    attempt(partial(command, [SYSTEMCTL, "daemon-reload"]), "daemon-reload", remaining)
    k3s = attempt(partial(k3s_kept, snapshot), str(cluster.BINARY), remaining) is True
    if k3s:
        attempt(partial(record_kept_k3s, snapshot), str(recover.CONVERGE_MARKER), remaining)
        attempt(partial(pinned_k3s, snapshot), "k3s.service", remaining)
    # The kernel may enforce the profile the run loaded (and a rollback cut off after putting the file back, the same):
    # the kept one loads again whenever the run may have replaced it.
    if any(item["path"] == str(observer_policy.DESTINATION) for item in kept):
        attempt(observer_policy.load, "observer_policy", remaining)
    for unit, state in snapshot["units"].items():
        if attempt(partial(unit_state, unit), unit, remaining) != state:
            remaining.append(unit)
    return sorted(set(remaining)), k3s


def failure(error: BaseException) -> str:
    if isinstance(error, BootstrapError):
        return str(error)
    return "CONVERGE_INTERRUPTED" if isinstance(error, KeyboardInterrupt) else "CONVERGE_HOST_ERROR"


def converge(
    installed: str | Path,
    bundle: str | Path,
    *,
    timeout: float = connector_health.DEFAULT_READY_TIMEOUT,
    echo: int | None = None,
) -> dict[str, object]:
    """The owner's path: the install bundle and the ledger say what the host may have."""
    return changed(prepared(Path(installed), Path(bundle), timeout, echo))


def converge_armed(
    arm: str | Path,
    intent: str | Path,
    bundle: str | Path,
    *,
    echo: int,
    timeout: float = connector_health.DEFAULT_READY_TIMEOUT,
) -> dict[str, object]:
    """The host agent's path: the arm marker and the intent say what the host may have and what the bundle is."""
    return changed(prepared_armed(Path(arm), Path(intent), Path(bundle), timeout, echo))


def changed(run: Run) -> dict[str, object]:
    # Read only: a converged host answers with nothing changed, its upgrade watch included.
    first = survey(run, first=True)
    if first.converged():
        return {"event": EVENT, "status": "already_converged", "slot": first.slot}
    reviewed(run, first)
    created = [str(path) for path in directories() if not host.real_path(path).exists()]
    # The watch's state before quiet_helper stops it, in the snapshot from the first: any rollback starts it again.
    watch = unit_state(recover.UPGRADE_WATCH)
    snapshot = {
        "schema_version": 1,
        "node": run.node,
        "directories": created,
        "files": [],
        "units": {recover.UPGRADE_WATCH: watch},
    }
    try:
        if str(STATE.parent) in created:
            host.directory(STATE.parent, mode=0o755)
        host.directory(STATE, mode=0o700)
        record(snapshot)
        quiet_helper()
        # What the run changes, surveyed with no helper run: none starts until the connector step starts the watch.
        before = survey(run, first=True)
        if (before.k3s, before.policy) != (first.k3s, first.policy):
            # The helper changes neither; were either changed since, it is reviewed again.
            reviewed(run, before)
        staged = stage(run.versions, before)
        snapshot = keep(changed_files(run.bundle, before), snapshot)
    except BaseException as error:
        quiet()
        # Nothing changed but the stopped watch and the working directory; a directory that cannot go only stops the
        # next run until --rollback.
        with contextlib.suppress(OSError):
            discard(created)
        remaining = watch_back(watch)
        if remaining:
            raise Undone(failure(error), remaining) from error
        raise
    try:
        event("originals", "kept")
        result = apply(run, before, staged, snapshot)
    except BaseException as error:
        quiet()
        remaining, k3s = restore(snapshot)
        if not remaining:
            # Put back; kept copies that cannot go only stop the next run until --rollback, never hide the answer.
            with contextlib.suppress(OSError):
                discard(created)
        raise Undone(failure(error), remaining, k3s_kept=k3s) from error
    try:
        finish(snapshot, created)
    except OSError:
        # Converged, but its record or the end of its kept copies did not finish: --rollback finishes them.
        return {"event": EVENT, "status": "converged", **result, "finish": "incomplete"}
    return {"event": EVENT, "status": "converged", **result}


def finish(snapshot: dict, created: list[str]) -> None:
    """A converged run's end: the converge marker names what it put in place, then its kept copies go. Also
    `--rollback`'s, for a run cut off after it converged."""
    write_marker(snapshot["completed"])
    discard(created, completed=True)


def rollback(arm: Path | None = None) -> dict[str, object]:
    """`--rollback`: an interrupted run's kept copies and unit states back in place; for a run cut off after it
    converged, only its record finished (`converged`). The agent's form names the arm marker, which must still be
    valid (converge_inputs.armed)."""
    require(os.geteuid() == 0, "ROOT_REQUIRED_FOR_OWNER_CONVERGE")
    if arm is not None:
        converge_inputs.armed(arm)
    require(host.real_path(STATE).is_dir(), "CONVERGE_NOTHING_TO_ROLL_BACK")
    path = STATE / "snapshot.json"
    # Without a snapshot the run stopped before it changed anything but this directory, or its rollback finished and
    # the end of its kept copies was cut off (discard drops the snapshot first): nothing is left to put back.
    snapshot = read_json(path, private=True) if path.exists() else {"directories": [], "files": [], "units": {}}
    quiet()
    if snapshot.get("completed"):
        finish(snapshot, snapshot["directories"])
        return {"event": EVENT, "status": "converged"}
    remaining, k3s = restore(snapshot)
    if remaining:
        raise Undone("CONVERGE_ROLLBACK_INCOMPLETE", remaining, k3s_kept=k3s)
    discard(snapshot["directories"])
    return {"event": EVENT, "status": "rolled_back", **(K3S_KEPT if k3s else {})}


def quiet() -> None:
    """A rollback runs to its end, and a decided outcome reaches the result line: the signals that would interrupt the
    run are ignored from here (a no-op unless main put `interrupted` in place)."""
    for number in SIGNALS:
        if signal.getsignal(number) is interrupted:
            signal.signal(number, signal.SIG_IGN)


def interrupted(signum: int, frame: FrameType | None) -> None:
    """The first hangup, interrupt or terminate fails the run into its rollback; later ones wait for it to finish."""
    quiet()
    raise BootstrapError("CONVERGE_INTERRUPTED")


@contextlib.contextmanager
def held(lock_fd: int | None = None) -> Iterator[None]:
    """The shared host lock (host.HOST_LOCK) for the whole run, a rollback's too. The upgrade helper, the install and
    recovery hold it for theirs, so none of them changes the connector or K3s while this run does; held elsewhere, the
    run is refused before any change (CONVERGE_HOST_BUSY). The helper never waits for the lock (it answers HOST_BUSY at
    once) and the run waits at most HELPER_IDLE_SECONDS for a helper to exit, so neither can wait on the other for
    good. The owner's run opens it (created first if the host has none); the agent's passes its own, already held
    (`--lock-fd`), which must be that file (CONVERGE_LOCK_FD_INVALID) and is never opened again or closed here."""
    require(os.geteuid() == 0, "ROOT_REQUIRED_FOR_OWNER_CONVERGE")
    if lock_fd is not None:
        with host.inherited_lock(lock_fd, "CONVERGE_HOST_BUSY", "CONVERGE_LOCK_FD_INVALID"):
            yield
        return
    host.ensure_host_lock()
    with host.host_lock("CONVERGE_HOST_BUSY"):
        yield


def chosen(args: argparse.Namespace) -> dict[str, object]:
    if args.rollback:
        return rollback(args.arm)
    if args.arm is not None:
        return converge_armed(args.arm, args.intent, args.bundle, echo=args.echo_fd)
    return converge(args.installed_bundle, args.bundle, echo=args.echo_fd)


def outcome(args: argparse.Namespace) -> dict[str, object]:
    """The run's result line. Once chosen returns or raises, the outcome is decided: a signal from then on (while the
    lock is let go or the line is printed) is ignored, so an `already_converged`, a refusal or a rollback's answer is
    never turned into CONVERGE_INTERRUPTED or a traceback without a line. A signal before that is the run's interrupt:
    before any change it answers `refused`/CONVERGE_INTERRUPTED with the host unchanged."""
    try:
        with held(args.lock_fd):
            try:
                return chosen(args)
            finally:
                quiet()
    except Undone as error:
        k3s = K3S_KEPT if error.k3s_kept else {}
        if not error.remaining:
            return {"event": EVENT, "status": "rolled_back", "error_code": str(error), **k3s}
        incomplete = {"rollback": "incomplete", **listed(error.remaining)}
        return {"event": EVENT, "status": "failed", "error_code": str(error), **incomplete, **k3s}
    except BootstrapError as error:
        return {"event": EVENT, "status": "refused", "error_code": str(error)}
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        return {"event": EVENT, "status": "refused", "error_code": "CONVERGE_INPUT_OR_STATE_INVALID"}


def listed(remaining: list[str]) -> dict[str, object]:
    """What a rollback left, at most MAX_REMAINING paths and units and the count of the rest, so the result line stays
    within the contract's 4 KiB."""
    shown = {"remaining": remaining[:MAX_REMAINING]}
    return shown | ({"remaining_more": len(remaining) - MAX_REMAINING} if len(remaining) > MAX_REMAINING else {})


class Arguments(argparse.ArgumentParser):
    """Arguments that do not parse are a refusal on the result line, never argparse's usage and exit status 2."""

    def error(self, message: str) -> NoReturn:
        raise BootstrapError("CONVERGE_ARGUMENTS_INVALID")


def arguments(argv: list[str] | None = None) -> argparse.Namespace:
    """One of three forms: the owner's (--installed-bundle, --bundle; --lock-fd and --echo-fd optional), the agent's
    (--arm, --intent, --bundle, --lock-fd, --echo-fd), or --rollback (with --arm and --lock-fd in the agent's form).
    A descriptor is 3 or more, and the two differ."""
    parser = Arguments(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--installed-bundle", type=Path)
    parser.add_argument("--bundle", type=Path)
    parser.add_argument("--arm", type=Path, help="the host agent's arm marker")
    parser.add_argument("--intent", type=Path, help="the signed intent's bytes")
    parser.add_argument("--lock-fd", type=int, help="the host lock, already held by the caller")
    parser.add_argument("--echo-fd", type=int, help="the read end of the caller's confirmation pipe")
    parser.add_argument("--rollback", action="store_true", help="put back what an interrupted run kept")
    args = parser.parse_args(argv)
    given = {name for name, value in vars(args).items() if value is not None and value is not False}
    if args.rollback:
        allowed, required = {"rollback", "arm", "lock_fd"}, {"rollback"} | ({"lock_fd"} if args.arm else set())
    elif args.arm is not None:
        allowed = required = {"arm", "intent", "bundle", "lock_fd", "echo_fd"}
    else:
        allowed, required = {"installed_bundle", "bundle", "lock_fd", "echo_fd"}, {"installed_bundle", "bundle"}
    descriptors = [value for value in (args.lock_fd, args.echo_fd) if value is not None]
    require(
        required <= given <= allowed
        and all(value >= 3 for value in descriptors)
        and len(set(descriptors)) == len(descriptors),
        "CONVERGE_ARGUMENTS_INVALID",
    )
    return args


def main(argv: list[str] | None = None) -> int:
    os.environ["PATH"] = FIXED_PATH
    try:
        args = arguments(argv)
    except BootstrapError as error:
        result: dict[str, object] = {"event": EVENT, "status": "refused", "error_code": str(error)}
    else:
        for number in SIGNALS:
            signal.signal(number, interrupted)
        result = outcome(args)
    print(json.dumps(result), flush=True)
    return 1 if "error_code" in result else 0


if __name__ == "__main__":
    raise SystemExit(main())
