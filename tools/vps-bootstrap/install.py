"""One-time privileged VPS bootstrap; preserves state and retires the authorized old Compose runtime."""

import argparse
import json
import os
import platform
import shutil
from pathlib import Path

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


def preflight(bundle: str | Path) -> None:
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
    unit = host.real_path(Path("/etc/systemd/system/k3s.service"))
    if unit.exists():
        require(
            unit.is_file() and unit.read_bytes() == (Path(bundle) / "units/k3s.service").read_bytes(),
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


def install(bundle: str | Path, private_file: str | Path) -> None:
    public = load_bundle(bundle)
    require(os.geteuid() == 0, "ROOT_REQUIRED_FOR_INITIAL_BOOTSTRAP")
    bundle_sha256 = checksum(Path(bundle) / "manifest.json")
    if host.bootstrap_completed(bundle_sha256):
        event("bootstrap", "already_initialized")
        return
    allowed = read_json(Path(bundle) / "allowedkeys.json")
    private = credentials(private_file, allowed)
    preflight(bundle)
    event("inputs", "verified")
    profile = public["profile"]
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
    restored = cluster.restore_state(bundle, profile["namespace"], lambda code: event("state_restore", code))
    event("state_restore", restored)
    # A live database opens in no other mode: without this the rollout below would only run into its limit.
    live = private["newsletter_env"].get("NEWSLETTER_MODE") == "live"
    require(live or restored != "restored", "RESTORED_NEWSLETTER_NEEDS_LIVE_SETTINGS")
    cluster.runtime(bundle, profile["namespace"])
    node_address.in_cluster_read(profile["namespace"])
    node_address.public_lookup(profile["namespace"], profile["fleet_host"])
    event("runtime", "held")
    cluster.flux(bundle)
    event("flux", "applied")
    host.complete_bootstrap(bundle_sha256)
    event("bootstrap", "complete")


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
