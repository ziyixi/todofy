"""Render public bootstrap resources from one verified commit and immutable images."""

import argparse
import ast
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cloud-config"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "flux-release"))
import k3s_files
from cloud_profile import load_profile
from manifests import objects, render

from config import BootstrapError, checksum, require

ROOT = Path(__file__).resolve().parents[2]
# Modules that only build the bundle; every other module beside this one is the bundle's installer/.
BUILD_ONLY = {"prepare.py", "k3s_files.py"}
# The services an install starts itself, to restore and check them; Flux releases the others.
SERVICES = ("newsletter", "platform")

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


def runtime(root: Path, sha: str, images: dict[str, str]) -> dict:
    """The services' own manifests at this commit, with the daily send suspended until Flux applies its release."""
    items = [item for service in SERVICES for item in render(root, service, sha, images[service])]
    for item in items:
        if item["kind"] == "CronJob" and item["metadata"]["name"] == "newsletter-daily":
            item["spec"]["suspend"] = True
    return {"apiVersion": "v1", "kind": "List", "items": items}


def prepare(root: Path, sha: str, images: dict[str, str], output: Path) -> None:
    """The bundle of one commit and its two images."""
    profile = load_profile(root)
    require(not output.exists(), "OUTPUT_ALREADY_EXISTS")
    resources = runtime(root, sha, images)
    output.mkdir(parents=True)
    (output / "units").mkdir()

    def write(name: str, value: object) -> None:
        (output / name).write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")

    write("foundation.json", foundation(root, profile))
    write("runtime.json", resources)
    for name in ("controllers", "releases"):
        write(
            f"flux-{name}.json",
            {"apiVersion": "v1", "kind": "List", "items": objects(root / "platform/flux" / name)},
        )
    write("allowedkeys.json", allowed_keys(root))
    shutil.copyfile(root / "platform/versions.json", output / "versions.json")
    for name, content in k3s_files.files(profile["vps"]["observer_node_key"]).items():
        (output / "units" / name).write_bytes(content)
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
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        prepare(
            ROOT,
            args.sha,
            {
                "newsletter": args.newsletter_image,
                "platform": args.platform_image,
            },
            args.output,
        )
    except (BootstrapError, OSError, ValueError, KeyError):
        print(json.dumps({"event": "bootstrap_prepare", "status": "failed"}))
        return 1
    print(json.dumps({"event": "bootstrap_prepare", "status": "prepared"}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
