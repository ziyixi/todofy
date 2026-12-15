"""One-time privileged VPS bootstrap; preserves state and retires the authorized old Compose runtime."""

import argparse
import json
import os
import platform
import shutil
from pathlib import Path

import binaries
import cluster
import firewall
import host
import node_address
import observer_policy

from config import (
    BootstrapError,
    checksum,
    credentials,
    load_bundle,
    read_json,
    require,
)


def event(phase: str, status: str) -> None:
    print(
        json.dumps({"event": "vps_bootstrap", "phase": phase, "status": status}),
        flush=True,
    )


def preflight(bundle: str | Path) -> str:
    require(os.geteuid() == 0, "ROOT_REQUIRED_FOR_INITIAL_BOOTSTRAP")
    require(
        platform.system() == "Linux" and platform.machine() == "x86_64",
        "PLATFORM_UNSUPPORTED",
    )
    distribution = platform.freedesktop_os_release()
    require(
        distribution.get("ID") == "ubuntu" and distribution.get("VERSION_ID") == "24.04",
        "DISTRIBUTION_UNSUPPORTED",
    )
    for binary in (
        "systemctl",
        "iptables",
        "ip6tables",
        "iptables-restore",
        "ip6tables-restore",
    ):
        require(shutil.which(binary) is not None, "SYSTEM_PREREQUISITE_MISSING")
    cloudflared = binaries.connector_preflight(read_json(Path(bundle) / "versions.json"))
    for name in (
        "k3s.service",
        "cloudflared-platform.service",
        "cloudflared-platform@.service",
        "cloudflared-platform-upgrade.path",
        "cloudflared-platform-upgrade.service",
    ):
        unit_source = Path(bundle) / "units" / name
        if not unit_source.exists():
            continue
        destination = host.real_path(Path("/etc/systemd/system") / name)
        desired = unit_source.read_text().replace("@CLOUDFLARED@", cloudflared).encode()
        if destination.exists():
            require(
                destination.is_file() and destination.read_bytes() == desired,
                "SYSTEM_UNIT_CONFLICT",
            )
    configuration = host.real_path(Path("/etc/rancher/k3s/config.yaml"))
    if configuration.exists():
        require(
            configuration.is_file()
            and configuration.read_bytes() == (Path(bundle) / "units/k3s-config.yaml").read_bytes(),
            "K3S_CONFIGURATION_CONFLICT",
        )
    node_address.preflight(bundle)
    observer_policy.preflight(bundle)
    return cloudflared


def install(bundle: str | Path, private_file: str | Path) -> None:
    public = load_bundle(bundle)
    require(os.geteuid() == 0, "ROOT_REQUIRED_FOR_INITIAL_BOOTSTRAP")
    bundle_sha256 = checksum(Path(bundle) / "manifest.json")
    if host.bootstrap_completed(bundle_sha256):
        event("bootstrap", "already_initialized")
        return
    allowed = read_json(Path(bundle) / "allowedkeys.json")
    private = credentials(private_file, allowed)
    cloudflared = preflight(bundle)
    event("inputs", "verified")
    # The shared host lock for every change from here (contracts/connector-upgrade-v1): the upgrade helper, the converge
    # and recovery hold it for theirs, so none of them runs while the install lays the host down.
    host.ensure_host_lock()
    with host.host_lock("BOOTSTRAP_HOST_BUSY"):
        install_host(bundle, public, private, cloudflared, bundle_sha256)


def install_host(bundle: str | Path, public: dict, private: dict, cloudflared: str, bundle_sha256: str) -> None:
    """The install's changes, in order, once its inputs are verified."""
    profile = public["profile"]
    binaries.install_connector(read_json(Path(bundle) / "versions.json"))
    event("connector_binary", "verified")
    host.migrate(profile["state_root"], private["old_paths"], public["source_sha"])
    event("state", "preserved")
    host.retire_legacy_runtime()
    event("legacy_runtime", "stopped")
    observer_policy.install(bundle)
    event("observer_policy", "enforcing")
    firewall.install()
    node_address.install(bundle)
    event("node_address", "ready")
    cluster.start(bundle)
    node_address.wait_cluster(profile["observer_node_key"])
    node_address.upstream_dns()
    event("cluster", "ready")
    cluster.foundation(read_json(Path(bundle) / "foundation.json"))
    cluster.secrets(profile, private)
    event("state_restore", cluster.restore_state(bundle, profile["namespace"]))
    cluster.held_runtime(
        bundle, profile["namespace"], services_tunnel_enabled=bool(private.get("services_connector_token"))
    )
    node_address.in_cluster_read(profile["namespace"])
    node_address.public_lookup(profile["namespace"], profile["fleet_host"])
    event("runtime", "held")
    cluster.services(bundle, private, cloudflared)
    host.complete_bootstrap(bundle_sha256)
    event("bootstrap", "complete_held")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--credentials", type=Path, required=True)
    parser.add_argument("--grant-reader", action="store_true")
    args = parser.parse_args()
    try:
        install(args.bundle, args.credentials)
        if args.grant_reader:
            from reader import install_reader

            expiry = install_reader(load_bundle(args.bundle)["profile"]["namespace"])
            print(json.dumps({"event": "namespace_reader", "expires_at": expiry}))
    except BootstrapError as error:
        print(
            json.dumps(
                {
                    "event": "vps_bootstrap",
                    "phase": "bootstrap",
                    "status": "failed",
                    "code": str(error),
                }
            ),
            flush=True,
        )
        return 1
    except (OSError, ValueError, KeyError, TypeError):
        event("bootstrap", "failed")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
