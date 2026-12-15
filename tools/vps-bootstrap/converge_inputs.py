"""What the host agent gives converge v2 besides the bundle (contracts/host-converge-v1 "Converge"): the arm marker
(`--arm`, root's state/armed.json) and the intent (`--intent`, the signed intent's bytes the agent staged).

On this path converge never opens the release daemon's ledger. The arm marker stands in for the install bundle: its
configuration must still be the bundle profile's (CONVERGE_PROFILE_CHANGED), the install's completion marker must
still be the file the first arm saw (CONVERGE_BOOTSTRAP_MARKER_CHANGED), and its baseline (each host file's digest
when the host was first armed) names the builds a converge may replace beside the converge marker's. The intent is
read as strictly as the agent reads it, and must name the bundle's own place in `main`'s order, commit and repository
(CONVERGE_INTENT_MISMATCH): the agent checked the token and the bundle's bytes against it, so a stage whose files do
not agree with it is refused rather than trusted.
"""

import json
import os
import re
import stat
from pathlib import Path

import cluster
import converge_agent
import host

from config import BootstrapError, checksum, require

PROTOCOL = converge_agent.PROTOCOL
MAX_ARMED_BYTES = 16 * 1024
MAX_INTENT_BYTES = 1024
MAX_BUNDLE_BYTES = 128 * 1024 * 1024
ARMED_KEYS = frozenset(
    {
        "baseline",
        "completion_marker_sha256",
        "config",
        "epoch",
        "floor_epoch",
        "floor_sequence",
        "install_source_sha",
        "mode",
        "protocol",
        "sequence",
        "source_sha",
        "unverified",
    }
)
CONFIG_KEYS = frozenset({"namespace", "node_key", "state_root"})
MODES = frozenset({"first", "repair"})
# The arm's file categories (fixtures/arm-cases.json "categories").
CATEGORIES = frozenset(
    {
        "agent_binary",
        "connector_copy",
        "k3s_binary",
        "k3s_config",
        "k3s_unit",
        "legacy_unit",
        "observer_profile",
        "slot_unit",
        "upgrade_path_unit",
        "upgrade_service_unit",
    }
)
# The builds converge replaces by name (converge.RECORDED) and the arm category each one's baseline digest has.
BASELINE_BUILDS = {
    "cloudflared": "connector_copy",
    "k3s": "k3s_binary",
    cluster.SLOT_UNITS[0]: "slot_unit",
    cluster.SLOT_UNITS[1]: "upgrade_path_unit",
    cluster.SLOT_UNITS[2]: "upgrade_service_unit",
}
LEGACY_UNIT = "legacy_unit"
INTENT_KEYS = frozenset(
    {"bundle_bytes", "bundle_sha256", "epoch", "repository_id", "schema_version", "sequence", "source_sha"}
)
SHA256 = re.compile(r"[0-9a-f]{64}")
SOURCE_SHA = re.compile(r"[0-9a-f]{40}")
REPOSITORY_ID = re.compile(r"[1-9][0-9]{0,19}")


def private_bytes(path: Path, limit: int, code: str) -> bytes:
    """A root file only root reads or writes (0600), not a link, at most `limit` bytes, read through the descriptor
    it was checked on."""
    try:
        descriptor = os.open(host.real_path(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except (OSError, BootstrapError):
        raise BootstrapError(code) from None
    try:
        found = os.fstat(descriptor)
        require(
            stat.S_ISREG(found.st_mode)
            and found.st_uid == converge_agent.ROOT_UID
            and stat.S_IMODE(found.st_mode) == 0o600
            and found.st_size <= limit,
            code,
        )
        raw = os.read(descriptor, limit + 1)
    except OSError:
        raise BootstrapError(code) from None
    finally:
        os.close(descriptor)
    require(len(raw) <= limit, code)
    return raw


def is_integer(value: object, low: int) -> bool:
    return type(value) is int and low <= value <= converge_agent.MAX_SAFE_INTEGER


def is_digest(value: object) -> bool:
    return isinstance(value, str) and SHA256.fullmatch(value) is not None


def armed(path: Path) -> dict:
    """The arm marker at the contract's path (converge_agent.armed_path), root's 0600 file with exactly its keys: the
    protocol, the configuration the arm compared, the completion marker's digest and a baseline of digests by
    category (CONVERGE_ARM_INVALID). The floor is the agent's to check, not converge's."""
    code = "CONVERGE_ARM_INVALID"
    require(Path(path) == converge_agent.armed_path(), code)
    try:
        value = json.loads(private_bytes(path, MAX_ARMED_BYTES, code))
    except (UnicodeError, ValueError):
        raise BootstrapError(code) from None
    require(isinstance(value, dict) and set(value) == ARMED_KEYS, code)
    config, baseline = value["config"], value["baseline"]
    require(
        value["protocol"] == PROTOCOL
        and value["mode"] in MODES
        and isinstance(config, dict)
        and set(config) == CONFIG_KEYS
        and all(isinstance(item, str) for item in config.values())
        and is_digest(value["completion_marker_sha256"])
        and isinstance(baseline, dict)
        and set(baseline) <= CATEGORIES
        and all(is_digest(item) for item in baseline.values())
        and all(is_integer(value[key], 0) for key in ("epoch", "floor_epoch", "floor_sequence", "sequence"))
        and all(isinstance(value[key], str) for key in ("install_source_sha", "source_sha"))
        and isinstance(value["unverified"], list),
        code,
    )
    return value


def same_host(marker: dict, profile: dict) -> None:
    """The bundle is for the host the arm saw: its configuration (state root, namespace, node key) and the install's
    completion marker, byte for byte."""
    config = {
        "namespace": profile["namespace"],
        "node_key": profile["observer_node_key"],
        "state_root": profile["state_root"],
    }
    require(marker["config"] == config, "CONVERGE_PROFILE_CHANGED")
    try:
        completed = host.completion_marker()
    except BootstrapError:
        raise BootstrapError("CONVERGE_BOOTSTRAP_MARKER_CHANGED") from None
    require(
        completed is not None and checksum(host.COMPLETION_MARKER) == marker["completion_marker_sha256"],
        "CONVERGE_BOOTSTRAP_MARKER_CHANGED",
    )


def baseline_builds(marker: dict) -> tuple[dict[str, set[str]], set[str]]:
    """What the arm saw, as the builds a converge may replace by name (the install's builds on the legacy path), and
    the single connector unit's digest, when there was one."""
    baseline = marker["baseline"]
    builds = {
        name: {baseline[category]} if category in baseline else set() for name, category in BASELINE_BUILDS.items()
    }
    legacy = {baseline[LEGACY_UNIT]} if LEGACY_UNIT in baseline else set()
    return builds, legacy


def intent(path: Path) -> dict:
    """The intent as the agent's strict decoder reads it: root's private file of at most 1 KiB holding exactly the
    canonical bytes of the seven keys, each of its type and range (CONVERGE_INTENT_INVALID)."""
    code = "CONVERGE_INTENT_INVALID"
    raw = private_bytes(path, MAX_INTENT_BYTES, code)
    try:
        value = json.loads(raw)
    except (UnicodeError, ValueError):
        raise BootstrapError(code) from None
    require(isinstance(value, dict) and set(value) == INTENT_KEYS, code)
    require(
        type(value["schema_version"]) is int
        and value["schema_version"] == 1
        and is_integer(value["epoch"], 1)
        and is_integer(value["sequence"], 1)
        and is_integer(value["bundle_bytes"], 1)
        and value["bundle_bytes"] <= MAX_BUNDLE_BYTES
        and isinstance(value["repository_id"], str)
        and REPOSITORY_ID.fullmatch(value["repository_id"]) is not None
        and isinstance(value["source_sha"], str)
        and SOURCE_SHA.fullmatch(value["source_sha"]) is not None
        and is_digest(value["bundle_sha256"]),
        code,
    )
    require(json.dumps(value, sort_keys=True, separators=(",", ":")).encode() == raw, code)
    return value


def agrees(value: dict, agent: converge_agent.Bundled) -> None:
    """The intent names the bundle: its sequence file's epoch, sequence and commit (the manifest's, which bundled
    checked) and its trust policy's repository."""
    require(
        (value["epoch"], value["sequence"], value["source_sha"]) == (agent.epoch, agent.sequence, agent.source_sha)
        and value["repository_id"] == agent.repository_id,
        "CONVERGE_INTENT_MISMATCH",
    )
