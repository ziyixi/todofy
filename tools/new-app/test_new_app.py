"""Acceptance of tools/new_app.py: a new app is its own directory plus files the generators write.

On a staged copy of the public sources and documents (audit_workspace.stage), make the app `demo` (or the next free
name), then:

- every changed file outside its directory is a generator's output: put back as it was, the generators write it again
  byte for byte from that directory alone, and nothing else changes;
- the release action, the CI release job, Home's binding and the registration lists name the app;
- every check of those outputs passes (cloud-config, service catalog, inventory, rebuild plan, drift desired state,
  platform completeness).

Usage (Bazel): test_new_app.py <repository_sources manifest> <repository_docs manifest>
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

from audit_workspace import stage

# The trial app's id: `demo`, or the next free one while a trial of that name is committed.
NAMES = ("demo", "demo-2", "demo-3")
# Outputs a new app must reach: if a generator stops writing one of them, the app would miss that platform feature.
EXPECTED = (
    ".github/actions/release-{app}/action.yml",
    ".github/workflows/ci.yml",
    ".github/workflows/deploy.yml",
    ".github/workflows/personal-cloud-reconcile.yml",
    ".github/workflows/worker-release.yml",
    "BUILD.bazel",
    "dashboard/worker/src/registry.ts",
    "dashboard/wrangler.toml",
    "packages/ui-shell/src/apps.ts",
    "pnpm-workspace.yaml",
    "tools/BUILD.bazel",
    "tools/cloud-config/secrets/{app}.json",
)
CHECKS = (
    ["tools/cloud-config/generate.py", "--check"],
    ["tools/service-catalog/catalog.py", "--check"],
    ["tools/service-catalog/inventory.py", "--check"],
    ["tools/service-catalog/rebuild_order.py", "--check"],
    [".github/scripts/drift_desired.py", "--check"],
    ["tools/service-catalog/completeness.py"],
)


def snapshot(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file() and "__pycache__" not in path.parts
    }


def changed(before: dict[str, bytes], after: dict[str, bytes]) -> list[str]:
    return sorted(path for path in before.keys() | after.keys() if before.get(path) != after.get(path))


def main(manifests: list[str]) -> int:
    root = stage(*manifests)
    app = next(name for name in NAMES if not (root / name).exists())
    # The generators run as scripts that import their neighbours; rules_python's safe path would drop the script's own
    # directory from their import path.
    os.environ.pop("PYTHONSAFEPATH", None)
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    sys.path.insert(0, str(root / "tools"))
    import new_app

    before = snapshot(root)
    arguments = ["--name", "示例", "--description", "tools/new_app.py 的示例应用", "--domain", "work", "--no-lock"]
    if new_app.main([app, *arguments], root=root):
        return 1
    after = snapshot(root)
    problems = []
    sys.path.insert(0, str(root / "tools/service-catalog"))
    import catalog

    if tuple(catalog.DOMAINS) != new_app.DOMAINS:
        problems.append("new_app.py DOMAINS is not the catalog's")
    diff = changed(before, after)
    removed = [path for path in diff if path not in after]
    if removed:
        problems.append(f"new_app.py removed {removed}")
    outside = [path for path in diff if not path.startswith(app + "/") and path in after]
    expected = [path.format(app=app) for path in EXPECTED]
    problems += [f"{path} is not among the changed files" for path in expected if path not in outside]

    # Put every file outside the app's directory back, then let the generators write them again.
    for path in outside:
        if path in before:
            (root / path).write_bytes(before[path])
        else:
            (root / path).unlink()
    new_app.regenerate(root, lock=False)
    again = snapshot(root)
    problems += [
        f"{path}: the generators do not write it as new_app.py left it (edited by hand?)"
        for path in changed(after, again)
    ]

    for command in CHECKS:
        result = subprocess.run([sys.executable, *command], cwd=root, capture_output=True, text=True, check=False)
        if result.returncode:
            problems.append(f"{' '.join(command)} failed:\n{result.stdout}{result.stderr}")

    print(f"{app}/ plus {len(outside)} generated files:", *outside, sep="\n  ")
    for problem in problems:
        print(f"FAIL: {problem}", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
