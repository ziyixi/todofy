"""Render public bootstrap resources from one verified commit and immutable images."""

import argparse
import ast
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools/vps-release"))
import bundle_agent
import node_address
from firewall import rules
from release_identity import verified_images
from render import render

from config import BootstrapError, checksum, require

ROOT = Path(__file__).resolve().parents[2]
# Modules that only build the bundle; every other module beside this one is the bundle's installer/.
BUILD_ONLY = {"prepare.py", "bundle_agent.py"}

CONTROLLED = {
    "NEWSLETTER_DATA_DIR",
    "NEWSLETTER_CONTENT_CONFIG_DIR",
    "NEWSLETTER_BOOTSTRAP_DRAIN_KEY",
    "NEWSLETTER_RELEASE_REQUEST_ID",
    # The console listener's port is the manifest's (Service/newsletter:8081); the private Secret cannot move it.
    "NEWSLETTER_CONSOLE_PORT",
}


def allowed_keys(root: Path) -> dict[str, list[str]]:
    tree = ast.parse((root / "newsletter/src/newsletter/settings.py").read_text())
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant):
            function = node.func
            accepted = isinstance(function, ast.Name) and function.id in {
                "_number_env",
                "_boolean_env",
            }
            accepted |= isinstance(function, ast.Attribute) and function.attr == "getenv"
            name = node.args[0].value
            if accepted and isinstance(name, str) and name.isupper():
                names.add(name)
    blocked = {"PATH", "HOME", "PYTHONPATH", "OPENAI_API_KEY"} | CONTROLLED
    names = {name for name in names if name not in blocked and not name.startswith("LD_")}
    return {
        "newsletter": sorted(names),
        "trigger": [
            "NEWSLETTER_EDITOR_TOKEN",
            "NEWSLETTER_SEND_TOKEN",
            "NEWSLETTER_TIME_ZONE",
        ],
        # The operations channel's settings are optional (deployment/ops_commands.py).
        "platform": [
            "PLATFORM_DEPLOY_TOKEN",
            "PLATFORM_OPS_PUBLIC_KEYS",
            "PLATFORM_OPS_TOKEN",
        ],
        "controlled": sorted(CONTROLLED),
    }


def foundation(root: Path, profile: dict) -> dict:
    import yaml

    items = []
    # The admission policy and its binding (../admission) come with the namespace, so every Job and Pod an install
    # creates there, the restore Job first, is admitted under it.
    for name in (
        "namespace.yaml",
        "rbac.yaml",
        "../observer-discovery/rbac.yaml",
        "storage.yaml",
        "../admission/policy.yaml",
        "../admission/binding.yaml",
    ):
        items.extend(yaml.safe_load_all((root / "platform/k3s/bootstrap" / name).read_text()))
    namespace = profile["vps"]["namespace"]
    state_root = profile["vps"]["state_root"]
    for item in items:
        if item["kind"] == "Namespace":
            item["metadata"]["name"] = namespace
        if "namespace" in item["metadata"]:
            item["metadata"]["namespace"] = namespace
        for subject in item.get("subjects", []):
            subject["namespace"] = namespace
        if item["kind"] == "ValidatingAdmissionPolicyBinding":
            labels = item["spec"]["matchResources"]["namespaceSelector"]["matchLabels"]
            require(set(labels) == {"kubernetes.io/metadata.name"}, "ADMISSION_BINDING_INVALID")
            labels["kubernetes.io/metadata.name"] = namespace
        if item["kind"] == "PersistentVolume":
            item["spec"]["claimRef"]["namespace"] = namespace
            item["spec"]["hostPath"]["path"] = item["spec"]["hostPath"]["path"].replace(
                "/srv/todofy/", state_root + "/", 1
            )
    return {"apiVersion": "v1", "kind": "List", "items": items}


def prepare(
    root: Path,
    sha: str,
    images: dict[str, str],
    output: Path,
    *,
    helper: Path | None = None,
    agent: Path | None = None,
    agent_units: Path | None = None,
    policy: Path | None = None,
    sequence: int = 0,
) -> None:
    """The bundle; `helper` is the host connector's upgrade helper, the static binary Bazel builds
    (//tools/vps-bootstrap/connector-upgrade), copied to installer/connector-upgrade. `agent`, `agent_units` and
    `policy` are root's host converge agent (//tools/vps-bootstrap/host-agent), the directory of its three units and
    the trust policy it installs, and `sequence` the commit's place on main's first-parent chain (0: none); all or
    none of the agent's inputs, and a sequence only with them (bundle_agent.add_agent). Without them (tests) the
    bundle carries no agent."""
    agent_inputs = (agent, agent_units, policy)
    require(
        all(value is not None for value in agent_inputs)
        or (all(value is None for value in agent_inputs) and sequence == 0),
        "HOST_AGENT_INPUTS_PARTIAL",
    )
    profile, _ = verified_images(root, sha, images)
    require(not output.exists(), "OUTPUT_ALREADY_EXISTS")
    runtime = render(root, sha, images)
    for item in runtime["items"]:
        if item["kind"] == "CronJob" and item["metadata"]["name"] == "newsletter-daily":
            item["spec"]["suspend"] = True
    output.mkdir(parents=True)
    (output / "units").mkdir()

    def write(name: str, value: object) -> None:
        (output / name).write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")

    write("foundation.json", foundation(root, profile))
    write("runtime.json", runtime)
    write("allowedkeys.json", allowed_keys(root))
    shutil.copyfile(root / "platform/versions.json", output / "versions.json")
    templates = {
        "k3s.service": """[Unit]
Description=Personal cloud K3s server
Wants=network-online.target
After=network-online.target
"""
        + node_address.K3S_DEPENDENCY
        + """[Service]
Type=notify
ExecStartPre=-/usr/sbin/iptables -w 5 -D INPUT -j PCLOUD-K3S
ExecStartPre=/usr/sbin/iptables-restore --noflush --wait 5 /etc/rancher/k3s/firewall.v4
ExecStartPre=-/usr/sbin/ip6tables -w 5 -D INPUT -j PCLOUD-K3S
ExecStartPre=/usr/sbin/ip6tables-restore --noflush --wait 5 /etc/rancher/k3s/firewall.v6
ExecStart=/usr/local/bin/k3s server --config /etc/rancher/k3s/config.yaml
Restart=always
RestartSec=5
Delegate=yes
KillMode=process
LimitNOFILE=1048576
TasksMax=infinity
[Install]
WantedBy=multi-user.target
""",
        "k3s-config.yaml": json.dumps(
            {
                "disable": ["traefik", "servicelb"],
                "secrets-encryption": True,
                "write-kubeconfig-mode": "0600",
                "node-name": profile["vps"]["observer_node_key"],
                "cluster-cidr": "10.42.0.0/16",
                "bind-address": "0.0.0.0",
                # Never DHCP: K3s would freeze the default route's address at startup, and CoreDNS
                # the DNS servers the host had when its Pod was created.
                **node_address.SETTINGS,
            },
            indent=2,
        )
        + "\n",
        "cloudflared-platform.service": """[Unit]
Description=Personal cloud runtime Cloudflare Tunnel
Wants=network-online.target
After=network-online.target k3s.service
[Service]
Type=notify
TimeoutStartSec=15
DynamicUser=true
LoadCredential=connector-token:/etc/cloudflared/platform-token
ExecStart=@CLOUDFLARED@ --no-autoupdate tunnel run --token-file %d/connector-token
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
""",
        "cloudflared-platform@.service": """[Unit]
Description=Personal cloud runtime Cloudflare Tunnel (slot %i)
Wants=network-online.target
After=network-online.target k3s.service
[Service]
Type=notify
TimeoutStartSec=15
DynamicUser=true
LoadCredential=connector-token:/etc/cloudflared/platform-token
EnvironmentFile=/usr/local/libexec/personal-cloud/slots/%i/slot.env
ExecStart=/usr/local/libexec/personal-cloud/slots/%i/cloudflared \
  --no-autoupdate tunnel --metrics ${METRICS_ADDR} run --token-file %d/connector-token
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
""",
        # The upgrade bridge (contracts/connector-upgrade-v1): the release daemon's request starts root's helper,
        # which may run for its health gates and the daemon's confirmation, never past TimeoutStartSec. A helper
        # started more than StartLimitBurst times in StartLimitIntervalSec is refused and fails its watch until the
        # owner's converge or `systemctl reset-failed` on both units (README "Connector upgrade bridge"); one release's
        # request starts the helper at most three times (contracts/connector-upgrade-v1 rule 7), so two releases in a
        # row stay within the limit. The helper runs systemctl by its absolute path with this fixed PATH alone, and
        # holds the shared host lock (/var/lib/personal-cloud/host.lock) for its run: it opens it read-only, which the
        # read-only view ProtectSystem=strict gives it allows, and flock needs no write access.
        "cloudflared-platform-upgrade.path": """[Unit]
Description=Watch the personal cloud connector upgrade request
[Path]
PathChanged=/var/lib/personal-cloud/connector-upgrade/request/request.json
Unit=cloudflared-platform-upgrade.service
[Install]
WantedBy=multi-user.target
""",
        "cloudflared-platform-upgrade.service": """[Unit]
Description=Personal cloud connector A/B slot upgrade (connector-upgrade-v1)
After=network-online.target
StartLimitIntervalSec=600
StartLimitBurst=6
[Service]
Type=oneshot
ExecStart=/usr/local/libexec/personal-cloud/connector-upgrade
Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin
TimeoutStartSec=480
UMask=0022
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/usr/local/libexec/personal-cloud
ReadWritePaths=/var/lib/personal-cloud/connector-upgrade/status /var/lib/personal-cloud/connector-upgrade/state
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
RestrictNamespaces=true
LockPersonality=true
RestrictRealtime=true
SystemCallArchitectures=native
""",
        node_address.UNIT: node_address.UNIT_TEXT,
        node_address.NETWORK_MANAGER: node_address.NETWORK_MANAGER_TEXT,
        node_address.RESOLV_CONF: node_address.RESOLV_CONF_TEXT,
    }
    for name, text in templates.items():
        (output / "units" / name).write_text(text)
    for name, ipv6 in (("firewall.v4", False), ("firewall.v6", True)):
        (output / "units" / name).write_bytes(rules(ipv6, include_jump=True))
    shutil.copyfile(
        root / "platform/apparmor/personal-cloud-systemd-observer-v1",
        output / "units/personal-cloud-systemd-observer-v1",
    )
    shutil.copyfile(
        root / "platform/apparmor/LICENSE",
        output / "units/observer-apparmor-license.txt",
    )
    (output / "installer").mkdir()
    for path in Path(__file__).parent.glob("*.py"):
        if path.name not in BUILD_ONLY:
            shutil.copyfile(path, output / "installer" / path.name)
    if helper is not None:
        require(helper.is_file() and helper.stat().st_size > 0, "CONNECTOR_UPGRADE_HELPER_MISSING")
        shutil.copyfile(helper, output / "installer" / "connector-upgrade")
        (output / "installer" / "connector-upgrade").chmod(0o755)
    if agent is not None and agent_units is not None and policy is not None:
        bundle_agent.add_agent(
            output,
            agent=agent,
            units=agent_units,
            policy=policy,
            sequence=sequence,
            sha=sha,
            repository=profile["repository"],
        )
    files = {
        path.relative_to(output).as_posix(): checksum(path) for path in sorted(output.rglob("*")) if path.is_file()
    }
    write(
        "manifest.json",
        {
            "schema_version": 1,
            "source_sha": sha,
            "images": images,
            "files": files,
            "profile": {
                **{key: profile["vps"][key] for key in ("namespace", "state_root", "observer_node_key")},
                "fleet_host": profile["platform_hostname"],
                "runtime_host": profile["vps"]["platform_runtime_host"],
                "repository": profile["repository"],
            },
        },
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--newsletter-image", required=True)
    parser.add_argument("--platform-image", required=True)
    parser.add_argument("--codex-gateway-image")
    parser.add_argument("--kv-store-image")
    parser.add_argument("--output", type=Path, required=True)
    # Required here: every bundle the CLI renders ships the upgrade bridge and the host converge agent (prepare()
    # without them is for tests).
    parser.add_argument("--connector-upgrade", type=Path, required=True, help="the upgrade helper Bazel builds")
    parser.add_argument("--host-agent", type=Path, required=True, help="the host converge agent Bazel builds")
    parser.add_argument("--host-agent-units", type=Path, required=True, help="the directory of the agent's units")
    parser.add_argument("--trust-policy", type=Path, required=True, help="the trust policy the agent installs")
    parser.add_argument("--sequence", required=True, help="the commit's place on main's first-parent chain, or ''")
    args = parser.parse_args()
    try:
        prepare(
            ROOT,
            args.sha,
            {
                "newsletter": args.newsletter_image,
                "platform": args.platform_image,
                **({"codex-gateway": args.codex_gateway_image} if args.codex_gateway_image else {}),
                **({"kv-store": args.kv_store_image} if args.kv_store_image else {}),
            },
            args.output,
            helper=args.connector_upgrade,
            agent=args.host_agent,
            agent_units=args.host_agent_units,
            policy=args.trust_policy,
            sequence=bundle_agent.parse_sequence(args.sequence),
        )
    except (BootstrapError, OSError, ValueError, KeyError):
        print(json.dumps({"event": "bootstrap_prepare", "status": "failed"}))
        return 1
    print(json.dumps({"event": "bootstrap_prepare", "status": "prepared"}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
