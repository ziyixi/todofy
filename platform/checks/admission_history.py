"""This commit's admission policy against the platform-namespace workloads of the main commit it is released over.

Today only a fresh install applies the policy. Once later changes deliver it with each release, before the release
replaces the running workloads, the policy must also admit the ones it replaces (a Pod restarted from an old template
meanwhile). So a relaxation lands with or before the change that needs it, and a tightening only after the change that
dropped the use is on main.

CI's Changes job runs this with its comparison base (`bazel run //platform/checks:admission_history -- "$BASE"`): on a
branch the merge base with main, on main the last commit main released from. Without a base it compares with HEAD~1
on main (main always checks) and with the merge base elsewhere, and skips, saying so, only when a branch's checkout
holds neither. A base older than the policy is skipped too: no Pod there ever ran under it, and the first policy
reaches a running host only by a later change that releases over a base that has it.

The base's workloads are its own platform/k3s tree rendered with `kubectl kustomize`, never this commit's.
"""

import argparse
import io
import os
import subprocess
import tarfile
import tempfile
from pathlib import Path

import admission

TREE = "platform/k3s"
MARKER = TREE + "/admission/kustomization.yaml"


class HistoryError(Exception):
    """A fixed code: the comparison could not be made where it must be."""


def git(workspace: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(workspace), *args], capture_output=True, text=True, timeout=120, check=False
    )


def revision(workspace: Path, base: str, ref: str) -> str | None:
    """The commit to compare with, or None when a branch's checkout has none."""
    on_main = ref in {"", "refs/heads/main"}
    if base:
        candidate = base
    elif on_main:
        print("note: no base commit was given; comparing with HEAD~1")
        candidate = "HEAD~1"
    else:
        found = git(workspace, "merge-base", "origin/main", "HEAD")
        candidate = found.stdout.strip() if found.returncode == 0 else ""
    resolved = git(workspace, "rev-parse", "--verify", "--quiet", candidate + "^{commit}") if candidate else None
    if resolved is not None and resolved.returncode == 0:
        return resolved.stdout.strip()
    if on_main or base:
        raise HistoryError("ADMISSION_HISTORY_BASE_UNAVAILABLE")
    return None


def extract(workspace: Path, commit: str, destination: Path) -> Path:
    """The commit's platform/k3s tree, written below `destination`."""
    archive = subprocess.run(
        ["git", "-C", str(workspace), "archive", commit, TREE], capture_output=True, timeout=120, check=True
    ).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as source:
        source.extractall(destination, filter="data")
    return destination / TREE


def check(workspace: Path, base: str, ref: str, policy: admission.Policy, kubectl: str) -> list[str]:
    """The lines to print; the first starts with `denied` when the policy refuses one of the base's workloads."""
    commit = revision(workspace, base, ref)
    if commit is None:
        return ["skipped: this checkout has no merge base with origin/main to compare with"]
    if git(workspace, "cat-file", "-e", commit + ":" + MARKER).returncode != 0:
        return [f"skipped: {commit} predates the admission policy ({MARKER})"]
    with tempfile.TemporaryDirectory(prefix="admission-history-") as temporary:
        items = admission.rendered(extract(workspace, commit, Path(temporary)), kubectl)
    workloads = admission.workloads(policy, items)
    refused = admission.refused(policy, items)
    if refused:
        return [f"denied: this policy refuses {len(refused)} workload(s) of {commit}"] + [
            f"  {kind}/{name}: {', '.join(codes)}" for kind, name, codes in refused
        ]
    return [f"admitted: every one of the {len(workloads)} platform-namespace workloads of {commit}"]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--kubectl", default="kubectl")
    parser.add_argument(
        "--policy", type=Path, default=admission.DIRECTORY, help="the admission kustomization directory"
    )
    parser.add_argument("base", nargs="?", default="", help="the base commit; empty: see the module's text")
    args = parser.parse_args(argv)
    workspace = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY", "."))
    kubectl = str(Path(args.kubectl).absolute()) if os.sep in args.kubectl else args.kubectl
    try:
        lines = check(workspace, args.base, os.environ.get("GITHUB_REF", ""), admission.load(args.policy), kubectl)
    except HistoryError as error:
        print(f"failed: {error}")
        return 1
    print("\n".join(lines))
    return 1 if lines[0].startswith("denied") else 0


if __name__ == "__main__":
    raise SystemExit(main())
