"""Owner-run recovery of the registered host transport and current accepted deployment daemon."""

import argparse
import copy
import json
import os
import re
import sqlite3
import time
from pathlib import Path

import binaries
import cluster
import connector_health
import host
import node_address
import observer_policy
from runner import command

from config import BootstrapError, checksum, load_bundle, read_json, require

PROFILE_FIELDS = {
    "namespace",
    "state_root",
    "observer_node_key",
    "fleet_host",
    "runtime_host",
    "repository",
}
RUNTIME_NAMES = {"platform-runtime", "platform-runtime-config", "platform-release"}
# Host files added after a host's original install; its installed bundle has no copy to compare.
LATER_HOST_FILES = {
    "personal-cloud-systemd-observer-v1",
    "cloudflared-platform@.service",
    "cloudflared-platform-upgrade.path",
    "cloudflared-platform-upgrade.service",
    node_address.UNIT,
    node_address.NETWORK_MANAGER,
    node_address.RESOLV_CONF,
}
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
SYSTEMD = Path("/etc/systemd/system")
# A host installed before the A/B slots runs this one connector unit; an A/B host never runs it.
LEGACY_CONNECTOR = "cloudflared-platform.service"
UPGRADE_WATCH = "cloudflared-platform-upgrade.path"
TOKEN = Path("/etc/cloudflared/platform-token")
# The host binaries a bundle pins (versions.json); recovery never installs one.
PINNED = ("k3s", "cloudflared")
# What the owner converge (converge.py) last put in place, by name as SHA-256: the pinned builds, the slot units'
# renderings and its bundle, or a K3s build its rollback kept on the pin. Root's, beside the completion marker.
CONVERGE_MARKER = host.COMPLETION_MARKER.parent / "personal-cloud-converge.json"
SHA256 = re.compile(r"[0-9a-f]{64}")
# The converge marker's point (converge_point): not builds, so never among converge_record's entries.
POINT_KEYS = ("epoch", "sequence", "source_sha")
SOURCE_SHA = re.compile(r"[0-9a-f]{40}")
MAX_SAFE_INTEGER = 2**53 - 1


def accepted_release(profile: dict, public: dict) -> dict[str, str]:
    """Read immutable release metadata only; never open Newsletter state."""
    ledger = host.real_path(Path(profile["state_root"]) / "platform/releases.sqlite3")
    require(ledger.is_file(), "RECOVERY_LEDGER_MISSING")
    database = sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True, timeout=5)
    try:
        # The release daemon writes this file: its schema may run no function with side effects, and this connection
        # changes nothing in it.
        database.setconfig(sqlite3.SQLITE_DBCONFIG_DEFENSIVE, True)
        database.execute("PRAGMA trusted_schema=OFF")
        database.row_factory = sqlite3.Row
        row = database.execute(
            "SELECT identity,body,phase,checkpoint FROM releases "
            "WHERE EXISTS (SELECT 1 FROM json_each(releases.body, '$.targets') AS target "
            "WHERE json_extract(target.value, '$.workload_key')='platform-runtime') "
            "ORDER BY created DESC,rowid DESC LIMIT 1"
        ).fetchone()
    finally:
        database.close()
    require(row is not None and UUID.fullmatch(row["identity"]), "RECOVERY_RELEASE_MISSING")
    require(
        isinstance(row["body"], str) and len(row["body"]) <= 16384,
        "RECOVERY_LEDGER_INVALID",
    )
    body = json.loads(row["body"])
    require(
        isinstance(body, dict)
        and set(body) == {"request_id", "targets"}
        and isinstance(body["request_id"], str)
        and UUID.fullmatch(body["request_id"]),
        "RECOVERY_LEDGER_INVALID",
    )
    targets = body["targets"]
    keys = {item.get("workload_key") for item in targets if isinstance(item, dict)}
    allowed_keys = {"newsletter", "platform-runtime", "codex-gateway", "kv-store"}
    require(
        isinstance(targets, list)
        and len(targets) == len(keys)
        and {"newsletter", "platform-runtime"} <= keys <= allowed_keys,
        "RECOVERY_LEDGER_INVALID",
    )
    for item in targets:
        if item["workload_key"] in {"codex-gateway", "kv-store"}:
            continue
        require(
            set(item) == {"workload_key", "source_sha", "image_digest", "request_id"}
            and item["source_sha"] == public["source_sha"]
            and item["request_id"] == body["request_id"],
            "RECOVERY_BUNDLE_NOT_CURRENT_ACCEPTED",
        )
        image = public["images"]["platform" if item["workload_key"] == "platform-runtime" else "newsletter"]
        require(
            item["image_digest"] == image.split("@", 1)[1],
            "RECOVERY_BUNDLE_NOT_CURRENT_ACCEPTED",
        )
    require(
        row["phase"]
        in {
            "accepted",
            "draining",
            "frozen",
            "applying",
            "verifying",
            "ready",
            "held",
            "failed",
        },
        "RECOVERY_LEDGER_INVALID",
    )
    return {
        "identity": row["identity"],
        "request_id": body["request_id"],
        "phase": row["phase"],
        # `connector` (the host connector's upgrade, between unsuspend and finish) comes after activation too.
        "activation": "activated"
        if row["checkpoint"] in {"resume", "unsuspend", "connector", "finish", "done"}
        else "applying",
    }


def runtime_resources(bundle: str | Path, public: dict, release: dict[str, str]) -> list[dict]:
    selected = []
    for source in read_json(Path(bundle) / "runtime.json")["items"]:
        name = source["metadata"]["name"]
        if name not in RUNTIME_NAMES:
            continue
        item = copy.deepcopy(source)
        require(
            item["metadata"]["namespace"] == public["profile"]["namespace"],
            "RECOVERY_RUNTIME_INVALID",
        )
        if item["kind"] == "Deployment":
            container = item["spec"]["template"]["spec"]["containers"][0]
            require(
                container["image"] == public["images"]["platform"],
                "RECOVERY_RUNTIME_INVALID",
            )
            for variable in container["env"]:
                if variable["name"] == "PLATFORM_RELEASE_REQUEST_ID":
                    variable["value"] = release["request_id"]
            item["spec"]["template"].setdefault("metadata", {}).setdefault("annotations", {})[
                "personal-cloud/request-id"
            ] = release["request_id"]
        elif item["kind"] == "ConfigMap" and name == "platform-release":
            item["data"]["request_id"] = release["request_id"]
            item["data"].pop("phase", None)
        selected.append(item)
    require(
        {(item["kind"], item["metadata"]["name"]) for item in selected}
        == {
            ("Deployment", "platform-runtime"),
            ("Service", "platform-runtime"),
            ("ConfigMap", "platform-runtime-config"),
            ("ConfigMap", "platform-release"),
        },
        "RECOVERY_RUNTIME_INVALID",
    )
    return selected


def active_slot() -> str | None:
    """The A/B host's active connector slot, or None on a host installed before the slots.

    The marker is the one an A/B install writes (cluster.py), the upgrade helper switches (connector-upgrade) and
    the observer reads; an unreadable one stops recovery before any host change."""
    marker = host.real_path(connector_health.ACTIVE_SLOT_FILE)
    if not marker.exists():
        return None
    require(marker.is_file() and marker.stat().st_size <= 8, "RECOVERY_CONNECTOR_SLOT_INVALID")
    slot = marker.read_text().strip()
    require(slot in connector_health.SLOT_PORTS, "RECOVERY_CONNECTOR_SLOT_INVALID")
    return slot


def start_connector(slot: str | None) -> None:
    """Restart the registered connector: a pre-A/B host's one unit, or the active slot with its upgrade watch.

    On an A/B host the legacy unit would run the compatibility binary beside the slot, and the observer hashes only
    the slot's binary, so it is never written or started there; one left from an earlier install or recovery is
    stopped and disabled after the slot runs."""
    if slot is None:
        command(["systemctl", "enable", LEGACY_CONNECTOR], timeout=30)
        command(["systemctl", "restart", LEGACY_CONNECTOR], timeout=45)
        return
    unit = "cloudflared-platform@" + slot + ".service"
    command(["systemctl", "enable", unit], timeout=30)
    command(["systemctl", "restart", unit], timeout=45)
    command(["systemctl", "enable", "--now", UPGRADE_WATCH], timeout=30)
    if host.real_path(SYSTEMD / LEGACY_CONNECTOR).exists():
        command(["systemctl", "disable", "--now", LEGACY_CONNECTOR], timeout=45)


def transport_credential() -> None:
    """The connector's token, root's and private, that every connector unit loads."""
    token = host.real_path(TOKEN)
    require(
        token.is_file() and token.stat().st_uid == 0 and token.stat().st_mode & 0o077 == 0,
        "RECOVERY_TRANSPORT_CREDENTIAL_MISSING",
    )


def converge_marker() -> dict | None:
    """The converge marker as it parses (None on a host never converged): root's and 0600, as the completion marker
    beside it, schema 1 with its bundle; every entry a SHA-256 but its point (POINT_KEYS), which a converge of a
    sequenced bundle (contracts/host-converge-v1) adds and the host agent's arm reads as its floor: `epoch` and
    `sequence` positive integers, `source_sha` the commit, all three or none."""
    marker = host.real_path(CONVERGE_MARKER)
    if not marker.exists():
        return None
    attributes = marker.stat()
    require(
        marker.is_file() and attributes.st_uid == 0 and attributes.st_mode & 0o777 == 0o600,
        "CONVERGE_MARKER_INVALID",
    )
    recorded = read_json(marker, private=True)
    entries = {name: value for name, value in recorded.items() if name != "schema_version" and name not in POINT_KEYS}
    point = {name: recorded[name] for name in POINT_KEYS if name in recorded}
    require(
        type(recorded.get("schema_version")) is int
        and recorded["schema_version"] == 1
        and "bundle_sha256" in entries
        and all(isinstance(value, str) and SHA256.fullmatch(value) for value in entries.values())
        and (not point or point_valid(point)),
        "CONVERGE_MARKER_INVALID",
    )
    return recorded


def point_valid(point: dict) -> bool:
    return (
        set(point) == set(POINT_KEYS)
        and all(type(point[name]) is int and 1 <= point[name] <= MAX_SAFE_INTEGER for name in ("epoch", "sequence"))
        and isinstance(point["source_sha"], str)
        and SOURCE_SHA.fullmatch(point["source_sha"]) is not None
    )


def converge_record() -> dict[str, str]:
    """The converge marker's builds, by name ({} on a host never converged): its bundle and any of the names a converge
    records, each a SHA-256. A name it lacks (one a later bundle added) has no recorded build, and a name the caller
    does not know (one a later bundle dropped) is the caller's to ignore. Neither its schema nor its point is one."""
    recorded = converge_marker() or {}
    return {name: value for name, value in recorded.items() if name != "schema_version" and name not in POINT_KEYS}


def converge_point() -> dict[str, object] | None:
    """The (epoch, sequence) and commit the last converge of a sequenced bundle recorded, or None (a host never
    converged, or last converged by a bundle from before contracts/host-converge-v1)."""
    recorded = converge_marker() or {}
    point = {name: recorded[name] for name in POINT_KEYS if name in recorded}
    return point or None


def host_build(path: Path) -> str | None:
    found = host.real_path(path)
    return checksum(found) if found.is_file() else None


def committed_connectors() -> set[str]:
    """The connector builds root's committed history names (contracts/connector-upgrade-v1): each one the upgrade
    bridge's helper switched to once a release confirmed it, or an install or converge put in place. Only root's own
    0600 file counts, as the helper writes it; any other, or one not in the contract's form, names none."""
    path = cluster.committed_history()
    if not path.exists() and not path.is_symlink():
        return set()
    path = host.real_path(path)
    if not path.is_file():
        return set()
    attributes = path.stat()
    if attributes.st_uid != 0 or attributes.st_mode & 0o777 != 0o600:
        return set()
    return {build["sha256"] for build in cluster.read_history()}


def accepted_builds(installed: str | Path, bundle: str | Path) -> dict[str, frozenset[str]]:
    """Each host binary's builds recovery accepts, by name as SHA-256; recovery never installs one, so each binary on
    its own may be the bundle's pin or the build the last converge (converge.py) put in place or kept, as its record
    names it. The install's own build stays accepted for the connector (a converge whose rollback kept K3s on its new
    pin leaves the connector on it), and so does each build root's committed history names: on a host the converge
    moved to the upgrade bridge, a release's connector upgrade commits a build no converge recorded, and one that
    rolled back or was refused leaves the host on such a build while its release still goes ready. K3s's install build
    stays accepted only while no converge recorded a K3s build (Kubernetes supports no downgrade, so once a converge
    moved K3s past it recovery refuses it), or when it is also this bundle's pin. The pin is taken without the record,
    since no tool writes a build older than the recorded one over the binary: the record and the history are read only
    when the K3s binary is not the bundle's pin or the connector is neither the bundle's nor the install's, and a host
    at those builds never depends on them. A bundle whose pins are not the install's (a later release) is taken only
    when the host's binaries are such builds."""
    versions = read_json(Path(bundle) / "versions.json")
    original = read_json(Path(installed) / "versions.json")
    accepted = {name: {versions[name]["linux_amd64_sha256"]} for name in PINNED}
    accepted["cloudflared"].add(original["cloudflared"]["linux_amd64_sha256"])
    found = {"k3s": host_build(cluster.BINARY), "cloudflared": host_build(binaries.CONNECTOR)}
    if any(found[name] not in accepted[name] for name in PINNED):
        recorded = converge_record()
        accepted["k3s"].add(recorded.get("k3s", original["k3s"]["linux_amd64_sha256"]))
        accepted["cloudflared"] |= {recorded["cloudflared"]} if "cloudflared" in recorded else set()
        accepted["cloudflared"] |= committed_connectors()
    if original != versions:
        require(all(found[name] in accepted[name] for name in PINNED), "RECOVERY_HOST_VERSION_REVIEW_REQUIRED")
    return {name: frozenset(builds) for name, builds in accepted.items()}


def converged_slot_unit(bundle: str | Path, name: str) -> bool:
    """A slot unit whose file on the host is already this bundle's rendering (cluster.slot_units), as the converge puts
    it in place: an A/B host installed with an earlier rendering is recovered once the converge moved it."""
    if name not in cluster.SLOT_UNITS:
        return False
    found = host.real_path(SYSTEMD / name)
    return found.is_file() and found.read_bytes() == cluster.unit_text(Path(bundle), name, str(binaries.CONNECTOR))


def host_services(installed: str | Path, bundle: str | Path) -> None:
    accepted = accepted_builds(installed, bundle)
    versions = read_json(Path(bundle) / "versions.json")
    listed = read_json(Path(installed) / "manifest.json")["files"]
    for name in (
        "k3s-config.yaml",
        "firewall.v4",
        "firewall.v6",
        "k3s.service",
        "cloudflared-platform.service",
        *sorted(LATER_HOST_FILES),
    ):
        if name in LATER_HOST_FILES and "units/" + name not in listed:
            continue
        current = (Path(installed) / "units" / name).read_bytes()
        desired = (Path(bundle) / "units" / name).read_bytes()
        # The fixed node address and DNS are the one reviewed change to a host's K3s files; the installed observer
        # profile may be an earlier release that this bundle's supersedes; a slot unit the owner's converge already
        # moved to this bundle's rendering is the host's own (recovery never rewrites a slot unit).
        require(
            observer_policy.accepted(current, desired)
            if name == observer_policy.PROFILE
            else node_address.accepted(name, current, desired) or converged_slot_unit(bundle, name),
            "RECOVERY_HOST_CONFIGURATION_REVIEW_REQUIRED",
        )
    require(host_build(cluster.BINARY) in accepted["k3s"], "RECOVERY_HOST_BINARY_REVIEW_REQUIRED")
    connector = binaries.connector_preflight(versions, accepted["cloudflared"])
    slot = active_slot()
    transport_credential()
    node_address.preflight(bundle, restore=True)
    node_address.install(bundle, restore=True)
    for name in ("k3s.service",) if slot else ("k3s.service", LEGACY_CONNECTOR):
        host.write_file(SYSTEMD / name, cluster.unit_text(Path(bundle), name, connector), mode=0o644, replace=True)
    for name in ("k3s-config.yaml", "firewall.v4", "firewall.v6"):
        destination = "config.yaml" if name == "k3s-config.yaml" else name
        host.write_file(
            Path("/etc/rancher/k3s") / destination,
            (Path(bundle) / "units" / name).read_bytes(),
            replace=True,
        )
    observer_policy.install(bundle)
    command(["systemctl", "daemon-reload"])
    command(["systemctl", "enable", "k3s.service"], timeout=30)
    command(["systemctl", "restart", "k3s.service"], timeout=120)
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        if cluster.kubectl(["get", "--raw=/readyz"], check=False, timeout=10).returncode == 0:
            break
        time.sleep(2)
    else:
        raise BootstrapError("RECOVERY_CLUSTER_UNAVAILABLE")
    node_address.wait_cluster(load_bundle(bundle)["profile"]["observer_node_key"])
    node_address.upstream_dns()
    start_connector(slot)


def recover(installed: str | Path, bundle: str | Path) -> dict[str, str]:
    require(os.geteuid() == 0, "ROOT_REQUIRED_FOR_OWNER_RECOVERY")
    original, public = load_bundle(installed), load_bundle(bundle)
    require(
        host.bootstrap_completed(checksum(Path(installed) / "manifest.json")),
        "RECOVERY_BOOTSTRAP_MARKER_MISSING",
    )
    require(
        {key: original["profile"][key] for key in PROFILE_FIELDS}
        == {key: public["profile"][key] for key in PROFILE_FIELDS},
        "RECOVERY_PROFILE_CHANGED",
    )
    require(
        Path(__file__).resolve() == (Path(bundle) / "installer/recover.py").resolve(),
        "RECOVERY_SCRIPT_NOT_IN_BUNDLE",
    )
    expected = accepted_release(public["profile"], public)
    # The shared host lock while recovery rewrites K3s's files and restarts K3s and the connector: the upgrade helper,
    # the converge and the install hold it for theirs (contracts/connector-upgrade-v1).
    host.ensure_host_lock()
    with host.host_lock("RECOVERY_HOST_BUSY"):
        host_services(installed, bundle)
    namespace = public["profile"]["namespace"]
    for kind, names in (
        (
            "persistentvolumeclaim",
            (
                "platform-state",
                "newsletter-data",
                "newsletter-auth",
                "newsletter-config",
                "observer-state",
            ),
        ),
        (
            "secret",
            (
                "platform-settings",
                "newsletter-settings",
                "newsletter-trigger",
                "fleet-observer-settings",
            ),
        ),
    ):
        for name in names:
            cluster.kubectl(["-n", namespace, "get", kind, name, "-o", "name"])
    deployment = cluster.kubectl(
        [
            "-n",
            namespace,
            "get",
            "deployment/platform-runtime",
            "--ignore-not-found",
            "-o",
            "name",
        ]
    )
    if deployment.stdout.strip():
        # Use the existing runtime field manager so restoring replicas does not add
        # a foreign Scale manager that would block the controller's normal SSA.
        cluster.kubectl(
            [
                "-n",
                namespace,
                "patch",
                "deployment/platform-runtime",
                "--type=merge",
                "--field-manager=personal-cloud",
                "-p",
                '{"spec":{"replicas":0}}',
            ]
        )
    cluster.kubectl(
        [
            "-n",
            namespace,
            "wait",
            "--for=delete",
            "pod",
            "-l",
            "app=platform-runtime",
            "--timeout=120s",
        ],
        timeout=130,
    )
    release = accepted_release(public["profile"], public)
    require(release["identity"] == expected["identity"], "RECOVERY_ACCEPTED_RELEASE_CHANGED")
    for item in runtime_resources(bundle, public, release):
        cluster.apply(item)
    cluster.kubectl(
        [
            "-n",
            namespace,
            "apply",
            "--server-side",
            "--field-manager=personal-cloud-runtime-status",
            "--force-conflicts",
            "-f",
            "-",
        ],
        data=json.dumps(
            {
                "apiVersion": "v1",
                "kind": "ConfigMap",
                "metadata": {"name": "platform-release", "namespace": namespace},
                "data": {"phase": release["activation"]},
            }
        ).encode(),
    )
    cluster.kubectl(
        [
            "-n",
            namespace,
            "rollout",
            "status",
            "deployment/platform-runtime",
            "--timeout=300s",
        ],
        timeout=330,
    )
    node_address.in_cluster_read(namespace)
    node_address.public_lookup(namespace, public["profile"]["fleet_host"])
    return {
        "event": "vps_owner_recovery",
        "status": "runtime_restored",
        "release": "releases/" + release["identity"],
        "phase": release["phase"],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--installed-bundle", type=Path, required=True)
    parser.add_argument("--bundle", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(recover(args.installed_bundle, args.bundle)))
        return 0
    except BootstrapError as error:
        code = str(error)
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        code = "RECOVERY_INPUT_OR_STATE_INVALID"
    print(json.dumps({"event": "vps_owner_recovery", "status": "failed", "error_code": code}))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
