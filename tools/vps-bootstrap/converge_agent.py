"""The host agent's files as converge v2 puts them in place from its bundle (contracts/host-converge-v1 "Files").

Converge installs what the arm installs: the agent (installer/host-agent, root's 0755), its trust policy
(trust-policy.json, root's 0644) and its three units (units/host-converge.*, 0644), each where the arm writes it, and
records them in state/installed.json as the arm does. It creates the host-converge directories a host lacks, with the
owner and mode the arm gives each; one already there with any other stops for review
(CONVERGE_HOST_CONVERGE_LAYOUT_INVALID). It never enables, disables or starts a unit: only the arm does (contract
"Arm"), so a host converge put the agent on stays unarmed until an arm.

What it replaces follows the (epoch, sequence) of the bundle (sequence.json) against the one installed.json records:

- no record: every file must be absent or already the bundle's bytes (anything else stops for review), then the
  bundle's files go in place and installed.json names them;
- a higher bundle: each file may be the recorded build or the bundle's; the bundle's go in place and installed.json
  names them, unless the bundle carries exactly the recorded files (most commits change none), which stay recorded at
  the point that put them there;
- the same point: the record must name exactly the bundle's files and commit (else CONVERGE_AGENT_POINT_CONFLICT);
  a missing file is put back;
- a lower bundle: the recorded files stay (no converge ever puts an older agent back); a file that is not the recorded
  build stops for review, unless the bundle's copy of it is the recorded build, which is put back.

Before any of it, an installed trust policy keeps its kind (CONVERGE_POLICY_KIND_CHANGED) and never goes to a lower
epoch (CONVERGE_POLICY_EPOCH_LOWER), so no converge turns a production host into one that trusts drill tokens. A new
agent build is written beside its path and runs `host-agent selftest` before it replaces the installed one; after the
change the installed agent runs it again, and on an armed host (status/protocol there) its path unit must be enabled
and active and its recovery unit enabled (CONVERGE_AGENT_INACTIVE), so a run that broke the agent rolls back.
"""

import hashlib
import json
import os
import re
import stat
import tempfile
from dataclasses import dataclass
from pathlib import Path

import binaries
import cluster
import host
from runner import SYSTEMCTL, command

from config import BootstrapError, checksum, read_json, require

PROTOCOL = "host-converge-v1"
# The owners the contract names (tests stand in their own): root, and the release daemon's user and group.
ROOT_UID = 0
ROOT_GID = 0
DAEMON_UID = 10001
DAEMON_GID = 10001
# Root's records and the daemon's request and status directories; the agent and its policy live beside the connector
# (binaries.CONNECTOR's directory, /usr/local/libexec/personal-cloud).
CONTROL = Path("/var/lib/personal-cloud/host-converge")
PATH_UNIT = "host-converge.path"
SERVICE_UNIT = "host-converge.service"
RECOVER_UNIT = "host-converge-recover.service"
UNITS = (PATH_UNIT, SERVICE_UNIT, RECOVER_UNIT)
# Each component by its installed.json name: the bundle's file, the host file's name and its mode.
COMPONENTS = {
    "agent": ("installer/host-agent", "host-agent", 0o755),
    "policy": ("trust-policy.json", "host-agent-policy.json", 0o644),
    "path_unit": ("units/" + PATH_UNIT, PATH_UNIT, 0o644),
    "service_unit": ("units/" + SERVICE_UNIT, SERVICE_UNIT, 0o644),
    "recover_unit": ("units/" + RECOVER_UNIT, RECOVER_UNIT, 0o644),
}
UNIT_COMPONENTS = ("path_unit", "service_unit", "recover_unit")
SEQUENCE = "sequence.json"
SELFTEST_OK = "SELFTEST_OK"
MAX_SAFE_INTEGER = 2**53 - 1
SHA256 = re.compile(r"[0-9a-f]{64}")
SOURCE_SHA = re.compile(r"[0-9a-f]{40}")
REPOSITORY_ID = re.compile(r"[1-9][0-9]{0,19}")
POLICY_KINDS = frozenset({"production", "drill"})


def destination(name: str) -> Path:
    """Where a component lives on the host: the agent and its policy beside the slots, the units with the others."""
    _, file, _ = COMPONENTS[name]
    return (cluster.SYSTEMD if name in UNIT_COMPONENTS else binaries.CONNECTOR.parent) / file


def installed_path() -> Path:
    return CONTROL / "state" / "installed.json"


def armed_path() -> Path:
    return CONTROL / "state" / "armed.json"


def marker_path() -> Path:
    return CONTROL / "status" / "protocol"


def agent_files() -> tuple[Path, ...]:
    """Every file converge writes for the agent: its components, then installed.json."""
    return (*(destination(name) for name in COMPONENTS), installed_path())


def layout() -> tuple[tuple[Path, int, int, int], ...]:
    """The host-converge directories in creation order, as the arm lays them (the agent's Paths.Layout): path, owner,
    group, mode."""
    return (
        (CONTROL, ROOT_UID, ROOT_GID, 0o755),
        (CONTROL / "state", ROOT_UID, ROOT_GID, 0o700),
        (CONTROL / "request", DAEMON_UID, DAEMON_GID, 0o700),
        (CONTROL / "status", ROOT_UID, DAEMON_GID, 0o750),
    )


# The host's own paths, for the drill's watch list and the sandbox test (the functions above follow test patches).
AGENT_FILES = agent_files()
LAYOUT = layout()


def is_integer(value: object, low: int) -> bool:
    return type(value) is int and low <= value <= MAX_SAFE_INTEGER


@dataclass(frozen=True)
class Bundled:
    """The agent as the bundle carries it: its (epoch, sequence) and commit, each component's SHA-256 as the manifest
    lists it, and what converge reads of its trust policy."""

    directory: Path
    epoch: int
    sequence: int
    source_sha: str
    digests: dict[str, str]
    kind: str
    policy_epoch: int
    repository: str
    repository_id: str

    def point(self) -> tuple[int, int]:
        return self.epoch, self.sequence

    def record(self) -> dict[str, object]:
        """installed.json for the bundle's components (the arm writes the same for the same bundle)."""
        return {
            "epoch": self.epoch,
            "files": dict(self.digests),
            "protocol": PROTOCOL,
            "sequence": self.sequence,
            "source_sha": self.source_sha,
        }

    def marker(self) -> dict[str, object]:
        """The converge marker's point (recover.converge_point), which the arm's floor reads."""
        return {"epoch": self.epoch, "sequence": self.sequence, "source_sha": self.source_sha}


def bundled(bundle: Path, public: dict) -> Bundled:
    """The bundle's agent: every component and sequence.json listed (CONVERGE_BUNDLE_INCOMPLETE), a sequence of 1 or
    more (0 is the sentinel of a build outside main's CI: CONVERGE_BUNDLE_UNSEQUENCED) naming the manifest's commit,
    and a policy of its epoch whose production repository is the profile's (CONVERGE_BUNDLE_POLICY_INVALID).
    load_bundle already checked each listed file's SHA-256."""
    files = public["files"]
    listed = [path for path, _, _ in COMPONENTS.values()]
    require(all(path in files for path in (*listed, SEQUENCE)), "CONVERGE_BUNDLE_INCOMPLETE")
    try:
        sequence = read_json(bundle / SEQUENCE, 16384)
    except BootstrapError:
        raise BootstrapError("CONVERGE_BUNDLE_SEQUENCE_INVALID") from None
    require(
        set(sequence) == {"epoch", "protocol", "sequence", "source_sha"}
        and sequence["protocol"] == PROTOCOL
        and is_integer(sequence["epoch"], 1)
        and is_integer(sequence["sequence"], 0)
        and sequence["source_sha"] == public["source_sha"],
        "CONVERGE_BUNDLE_SEQUENCE_INVALID",
    )
    require(sequence["sequence"] >= 1, "CONVERGE_BUNDLE_UNSEQUENCED")
    policy = read_policy(bundle / "trust-policy.json", "CONVERGE_BUNDLE_POLICY_INVALID")
    require(
        policy["epoch"] == sequence["epoch"]
        and (policy["kind"] != "production" or policy["repository"] == public["profile"]["repository"]),
        "CONVERGE_BUNDLE_POLICY_INVALID",
    )
    return Bundled(
        directory=bundle,
        epoch=sequence["epoch"],
        sequence=sequence["sequence"],
        source_sha=sequence["source_sha"],
        digests={name: files[path] for name, (path, _, _) in COMPONENTS.items()},
        kind=policy["kind"],
        policy_epoch=policy["epoch"],
        repository=policy["repository"],
        repository_id=policy["repository_id"],
    )


def read_policy(path: Path, code: str) -> dict:
    """What converge reads of a trust policy (selftest checks the rest): this protocol, its kind and epoch, and its
    repository and numeric ID."""
    try:
        policy = read_json(path, 16384)
    except BootstrapError:
        raise BootstrapError(code) from None
    require(
        policy.get("protocol") == PROTOCOL
        and policy.get("kind") in POLICY_KINDS
        and is_integer(policy.get("epoch"), 1)
        and isinstance(policy.get("repository"), str)
        and isinstance(policy.get("repository_id"), str)
        and REPOSITORY_ID.fullmatch(policy["repository_id"]),
        code,
    )
    return policy


# The host ----------------------------------------------------------------------------------------------------------


def root_file(path: Path, *, private: bool, code: str = "CONVERGE_AGENT_RECORD_INVALID") -> os.stat_result | None:
    """A root file's attributes (None when absent): a regular file, not a link, root's, written by root alone and, when
    `private`, read by root alone. Anything else stops for review (`code`)."""
    try:
        attributes = os.lstat(host.real_path(path))
    except FileNotFoundError:
        return None
    except BootstrapError:
        raise BootstrapError(code) from None
    mode = stat.S_IMODE(attributes.st_mode)
    require(
        stat.S_ISREG(attributes.st_mode)
        and attributes.st_uid == ROOT_UID
        and not mode & 0o022
        and (not private or mode == 0o600),
        code,
    )
    return attributes


def installed_record() -> dict | None:
    """installed.json as the arm and converge write it (root's 0600), or None on a host without one."""
    if root_file(installed_path(), private=True) is None:
        return None
    try:
        record = read_json(installed_path(), 16384)
    except BootstrapError:
        raise BootstrapError("CONVERGE_AGENT_RECORD_INVALID") from None
    files = record.get("files")
    require(
        set(record) == {"epoch", "files", "protocol", "sequence", "source_sha"}
        and record["protocol"] == PROTOCOL
        and is_integer(record["epoch"], 0)
        and is_integer(record["sequence"], 0)
        and isinstance(record["source_sha"], str)
        and isinstance(files, dict)
        and set(files) == set(COMPONENTS)
        and all(isinstance(value, str) and SHA256.fullmatch(value) for value in files.values()),
        "CONVERGE_AGENT_RECORD_INVALID",
    )
    return record


def host_digest(path: Path) -> str | None:
    """A component's SHA-256 on the host (None when absent); one that is not root's regular file, written by root
    alone, stops for review whatever its bytes."""
    if root_file(path, private=False, code="CONVERGE_AGENT_REVIEW_REQUIRED") is None:
        return None
    return checksum(host.real_path(path))


def installed_policy(agent: Bundled) -> None:
    """An installed trust policy keeps its kind and never goes to a lower epoch."""
    if root_file(destination("policy"), private=False) is None:
        return
    policy = read_policy(destination("policy"), "CONVERGE_AGENT_RECORD_INVALID")
    require(policy["kind"] == agent.kind, "CONVERGE_POLICY_KIND_CHANGED")
    require(agent.policy_epoch >= policy["epoch"], "CONVERGE_POLICY_EPOCH_LOWER")


def layout_current() -> bool:
    """Whether every host-converge directory is there. One that is there must be a directory (not a link) with exactly
    the owner, group and mode the arm gives it, which the agent's selftest requires too: anything else stops for
    review (CONVERGE_HOST_CONVERGE_LAYOUT_INVALID) rather than having converge change who may write requests."""
    present = True
    for path, uid, gid, mode in layout():
        try:
            attributes = os.lstat(host.real_path(path))
        except FileNotFoundError:
            present = False
            continue
        except BootstrapError:
            raise BootstrapError("CONVERGE_HOST_CONVERGE_LAYOUT_INVALID") from None
        found = (attributes.st_uid, attributes.st_gid, stat.S_IMODE(attributes.st_mode))
        require(stat.S_ISDIR(attributes.st_mode) and found == (uid, gid, mode), "CONVERGE_HOST_CONVERGE_LAYOUT_INVALID")
    return present


@dataclass(frozen=True)
class Plan:
    """What converge does for the agent: the components whose bundle file goes in place, whether installed.json is
    written, and whether every host-converge directory is already there."""

    write: frozenset[str]
    record: bool
    layout: bool

    def current(self) -> bool:
        return not self.write and not self.record and self.layout


def target(agent: Bundled, record: dict | None) -> tuple[dict[str, frozenset[str | None]], dict[str, str], bool]:
    """By the order of the bundle and the record: what each host file may be, what it should be, and whether the
    record is written."""
    bundle = agent.digests
    if record is None:
        return {name: frozenset({None, bundle[name]}) for name in COMPONENTS}, bundle, True
    recorded = record["files"]
    point = (record["epoch"], record["sequence"])
    if agent.point() > point:
        allowed = {name: frozenset({None, recorded[name], bundle[name]}) for name in COMPONENTS}
        return allowed, bundle, recorded != bundle
    if agent.point() == point:
        require(record == agent.record(), "CONVERGE_AGENT_POINT_CONFLICT")
        return {name: frozenset({None, bundle[name]}) for name in COMPONENTS}, bundle, False
    # A lower bundle: the recorded files stay; a missing one comes back only when the bundle carries that build.
    allowed = {
        name: frozenset({recorded[name], None} if recorded[name] == bundle[name] else {recorded[name]})
        for name in COMPONENTS
    }
    return allowed, recorded, False


def survey(agent: Bundled) -> Plan:
    """Read only, before any change: the refusals, then what the run writes."""
    installed_policy(agent)
    layout = layout_current()
    allowed, wanted, record = target(agent, installed_record())
    write = set()
    for name in COMPONENTS:
        found = host_digest(destination(name))
        require(found in allowed[name], "CONVERGE_AGENT_REVIEW_REQUIRED")
        if found != wanted[name]:
            write.add(name)
    return Plan(write=frozenset(write), record=record, layout=layout)


# The change ----------------------------------------------------------------------------------------------------------


def directories() -> None:
    """Each host-converge directory with its owner and mode, created when missing (its parent is converge's)."""
    for path, uid, gid, mode in layout():
        host.directory(path, uid=uid, gid=gid, mode=mode)


def selftest(binary: Path, policy: Path) -> None:
    """`host-agent selftest --policy POLICY` answers SELFTEST_OK for this protocol, with the fixed environment."""
    try:
        result = command([str(binary), "selftest", "--policy", str(policy)], timeout=60, check=False)
        line = json.loads(result.stdout.decode())
    except (BootstrapError, UnicodeError, ValueError):
        raise BootstrapError("CONVERGE_AGENT_SELFTEST_FAILED") from None
    require(
        result.returncode == 0
        and isinstance(line, dict)
        and line.get("code") == SELFTEST_OK
        and line.get("protocol") == PROTOCOL,
        "CONVERGE_AGENT_SELFTEST_FAILED",
    )


def bundle_bytes(agent: Bundled, name: str) -> bytes:
    """A component's bytes, used only while they still have the SHA-256 the manifest lists."""
    content = (agent.directory / COMPONENTS[name][0]).read_bytes()
    require(checksum_bytes(content) == agent.digests[name], "CONVERGE_BUNDLE_CHANGED")
    return content


def checksum_bytes(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def install_agent(agent: Bundled, content: bytes) -> None:
    """The new agent written beside its path, root's and 0755, and moved there in one rename only once it answers
    selftest with the bundle's policy."""
    path = host.real_path(destination("agent"))
    name = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".personal-cloud-", delete=False) as temporary:
            name = temporary.name
            os.fchmod(temporary.fileno(), 0o755)
            os.fchown(temporary.fileno(), ROOT_UID, ROOT_GID)
            temporary.write(content)
            temporary.flush()
            os.fsync(temporary.fileno())
        selftest(Path(name), agent.directory / COMPONENTS["policy"][0])
        os.replace(name, path)
        name = None
        descriptor = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    finally:
        if name is not None:
            Path(name).unlink(missing_ok=True)


def install(agent: Bundled, plan: Plan) -> None:
    """The plan's writes: directories, the agent (selftest first), its policy and units (systemd reloads when a unit
    changed), then installed.json. No unit is enabled, disabled or started."""
    directories()
    for name in sorted(plan.write, key=list(COMPONENTS).index):
        content = bundle_bytes(agent, name)
        if name == "agent":
            install_agent(agent, content)
        else:
            mode = COMPONENTS[name][2]
            host.write_file(destination(name), content, mode=mode, uid=ROOT_UID, gid=ROOT_GID, replace=True)
    if plan.write & set(UNIT_COMPONENTS):
        command([SYSTEMCTL, "daemon-reload"])
    if plan.record:
        record = (json.dumps(agent.record(), sort_keys=True, separators=(",", ":")) + "\n").encode()
        host.write_file(installed_path(), record, mode=0o600, uid=ROOT_UID, gid=ROOT_GID, replace=True)


def armed() -> bool:
    """An armed host: the arm's last write, status/protocol, is there."""
    return host.real_path(marker_path()).exists()


def unit_answer(verb: str, unit: str) -> str:
    return command([SYSTEMCTL, verb, unit], timeout=30, check=False).stdout.decode(errors="replace").strip()


def gate() -> None:
    """After the change: the installed agent answers selftest with the installed policy, and on an armed host the arm's
    units still watch for requests and recover at boot."""
    selftest(destination("agent"), destination("policy"))
    if armed():
        require(
            unit_answer("is-enabled", PATH_UNIT) == "enabled"
            and unit_answer("is-active", PATH_UNIT) == "active"
            and unit_answer("is-enabled", RECOVER_UNIT) == "enabled",
            "CONVERGE_AGENT_INACTIVE",
        )
