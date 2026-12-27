"""The clean-host drill's Flux phase (README.md): the install left Flux's controllers running and every release named.

The drill bundle suspends the releases: what they would apply is production's, not this commit's. Instead every
release's manifests of this commit are applied in a server dry run as the ServiceAccount its Kustomization names: a
kind its Role lacks, or a Pod a policy refuses, fails here. Flux takes over the installer's fields (its
--override-manager), so the dry run applies as the installer's field manager: under another name, a field that the
drill's bundle changed would stay beside this commit's.

Standard library only: clean_host.py runs it with the host's own Python.
"""

import contextlib
import json
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
NAMESPACE = "flux-system"
# The Kustomizations of platform/flux/releases, and the directory each one's artifact holds.
RELEASES = {
    path.parent.name: f"platform/k3s/{path.parent.name}"
    for path in (ROOT / "platform/k3s").glob("*/release.properties")
}
RELEASES["k3s"] = "platform/k3s/platform/host-upgrade"
RELEASES["settings-newsletter"] = "platform/flux/settings-newsletter"
SETTINGS_RELEASES = frozenset({"settings-newsletter"})

Kubectl = Callable[..., subprocess.CompletedProcess]


class FluxDrillError(Exception):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise FluxDrillError(code)


def suspend(releases: dict) -> dict:
    """The bundle's Flux releases with every source and Kustomization suspended."""
    return {**releases, "items": [{**item, "spec": {**item["spec"], "suspend": True}} for item in releases["items"]]}


@contextlib.contextmanager
def _manifest_dir(name: str) -> Iterator[Path]:
    source = ROOT / RELEASES[name]
    if name not in SETTINGS_RELEASES:
        yield source
        return
    with tempfile.TemporaryDirectory() as temporary:
        staged = Path(temporary)
        shutil.copy2(source / "kustomization.yaml", staged / "kustomization.yaml")
        (staged / "bundle.json").write_text(
            json.dumps({"schema_version": 1, "revision": "0" * 40, "files": {}}) + "\n",
            encoding="utf-8",
        )
        yield staged


def run(kubectl: Kubectl) -> dict:
    result = kubectl("-n", NAMESPACE, "get", "deployments,kustomizations.kustomize.toolkit.fluxcd.io", "-o", "json")
    require(result.returncode == 0, "FLUX_DRILL_KUBECTL_FAILED")
    items = json.loads(result.stdout)["items"]
    controllers = [item for item in items if item["kind"] == "Deployment"]
    require(
        len(controllers) == 2 and all(item.get("status", {}).get("availableReplicas") for item in controllers),
        "FLUX_CONTROLLERS_NOT_AVAILABLE",
    )
    releases = {item["metadata"]["name"]: item["spec"] for item in items if item["kind"] == "Kustomization"}
    require(set(releases) == set(RELEASES), "FLUX_RELEASES_CHANGED")
    require(all(spec.get("suspend") is True for spec in releases.values()), "FLUX_RELEASE_NOT_SUSPENDED")
    for name, spec in sorted(releases.items()):
        with _manifest_dir(name) as directory:
            answer = kubectl(
                "apply",
                "--server-side",
                "--force-conflicts",
                "--field-manager=personal-cloud",
                "--dry-run=server",
                f"--as=system:serviceaccount:{NAMESPACE}:{spec['serviceAccountName']}",
                "-k",
                str(directory),
            )
        if answer.returncode:
            print(json.dumps({"release": name, "refused": answer.stderr.decode(errors="replace")[-2000:]}), flush=True)
            raise FluxDrillError("FLUX_RELEASE_REFUSED")
    return {"controllers": len(controllers), "releases": len(releases)}
