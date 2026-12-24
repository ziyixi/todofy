"""Acceptance of tools/new_app.py: a new app is its own directory plus files the generators write.

On a staged copy of the files the generators read and write (audit_workspace.stage), make the app `demo` (or the next
free name), a Worker or a VPS service (`--target`), then:

- new_app.py itself changes nothing outside the app's directory, before or after it runs the generators, so every
  other changed file is a generator's output, written from that directory alone;
- its release (a Worker's job, a VPS service's image job, manifests and Flux release), Home's part of it and
  the registration lists name the app;
- every check of those outputs passes (cloud-config, service catalog, inventory, rebuild plan, drift desired state,
  platform completeness).

Usage (Bazel): test_new_app.py --target cloudflare|vps <staged file>...
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tomllib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from audit_workspace import stage

# The trial app's id: `demo`, or the next free one while a trial of that name is committed.
NAMES = ("demo", "demo-2", "demo-3")
# Outputs a new app must reach: if a generator stops writing one of them, the app would miss that platform feature.
EXPECTED = {
    "cloudflare": (
        ".github/workflows/ci.yml",
        ".github/workflows/deploy.yml",
        ".github/workflows/personal-cloud-reconcile.yml",
        "AGENTS.md",
        "BUILD.bazel",
        "dashboard/worker/src/registry.ts",
        "dashboard/wrangler.toml",
        "infra/access.tf",
        "packages/ui-shell/src/apps.ts",
        "pnpm-workspace.yaml",
        "tools/BUILD.bazel",
        "tools/cloud-config/secrets/{app}.json",
    ),
    "vps": (
        ".github/workflows/ci.yml",
        ".github/workflows/deploy.yml",
        "AGENTS.md",
        "BUILD.bazel",
        "dashboard/worker/src/registry.ts",
        "platform/flux/releases/kustomization.yaml",
        "platform/flux/releases/{app}.yaml",
        "platform/k3s/platform/runtime.json",
        "platform/k3s/{app}/kustomization.yaml",
        "platform/k3s/{app}/release.properties",
        "platform/k3s/{app}/{app}.yaml",
        "tools/BUILD.bazel",
        "tools/flux-release/BUILD.bazel",
    ),
}
CHECKS = (
    ["tools/cloud-config/generate.py", "--check"],
    ["tools/service-catalog/catalog.py", "--check"],
    ["tools/service-catalog/inventory.py", "--check"],
    ["tools/service-catalog/rebuild_order.py", "--check"],
    [".github/scripts/drift_desired.py", "--check"],
    ["tools/service-catalog/completeness.py"],
)


def place_app_sources(root: Path) -> None:
    """What the generators look for in the existing apps' sources, which are not staged: a package.json in each of the
    workspace's app packages and the one source that holds an app's vault-credentials or jobs region. The real ones are
    checked by //.github/scripts:generated_config_test."""
    sys.path.insert(0, str(root / "tools/service-catalog"))
    import catalog

    region = (root / "pnpm-workspace.yaml").read_text().split("service-catalog app-packages")[1]
    for package in re.findall(r'^  - "(.+)"$', region, re.MULTILINE):
        (root / package).mkdir(parents=True, exist_ok=True)
        (root / package / "package.json").write_text(json.dumps({"name": package.replace("/", "-")}))
    marker = f"service-catalog {catalog.VAULT_CREDENTIALS_REGION}"
    loaded = catalog.load_catalog(root)
    jobs = f"  // {{}} service-catalog {catalog.JOBS_REGION}\n"
    for app, data in loaded.apps.items():
        if data["target"] != "vps" and data.get("jobs"):
            (root / app / "jobs.ts").write_text(jobs.format("BEGIN") + jobs.format("END"))
    for row in catalog.vault_checklist(loaded):
        if row["held_in"] in catalog.VAULT_REPORTED and row["app"] not in catalog.VAULT_REPORT_EXEMPT:
            (root / row["app"] / "vault-credentials.ts").write_text(f"// BEGIN {marker}\n// END {marker}\n")


def snapshot(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file() and "__pycache__" not in path.parts
    }


def changed(before: dict[str, bytes], after: dict[str, bytes]) -> list[str]:
    return sorted(path for path in before.keys() | after.keys() if before.get(path) != after.get(path))


def check(root: Path, command: list[str]) -> str | None:
    result = subprocess.run([sys.executable, *command], cwd=root, capture_output=True, text=True, check=False)
    return f"{' '.join(command)} failed:\n{result.stdout}{result.stderr}" if result.returncode else None


def main(target: str, files: list[str]) -> int:
    manifest = Path(os.environ["TEST_TMPDIR"]) / "files.json"
    manifest.write_text(json.dumps(files))
    root = stage(str(manifest))
    app = next(name for name in NAMES if not (root / name).exists())
    # The generators run as scripts that import their neighbours; rules_python's safe path would drop the script's own
    # directory from their import path.
    os.environ.pop("PYTHONSAFEPATH", None)
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    place_app_sources(root)
    sys.path.insert(0, str(root / "tools"))
    import new_app

    # new_app.py writes the app's directory and then calls regenerate(): the tree just before and just after that call.
    states = []
    generators = new_app.regenerate

    def regenerate(staged: Path, lock: bool) -> None:
        states.append(snapshot(staged))
        generators(staged, lock)
        states.append(snapshot(staged))

    new_app.regenerate = regenerate
    before = snapshot(root)
    arguments = ["--name", "示例", "--description", "tools/new_app.py 的示例应用", "--domain", "work", "--no-lock"]
    if new_app.main([app, *arguments, "--target", target], root=root):
        return 1
    after = snapshot(root)
    written, generated = states
    sys.path.insert(0, str(root / "tools/service-catalog"))
    import catalog

    problems = [] if tuple(catalog.DOMAINS) == new_app.DOMAINS else ["new_app.py DOMAINS is not the catalog's"]
    problems += [
        f"{path}: new_app.py changes it, not a generator (edited by hand?)"
        for path in changed(before, written) + changed(generated, after)
        if not path.startswith(app + "/")
    ]
    removed = sorted(before.keys() - after.keys())
    if removed:
        problems.append(f"new_app.py removed {removed}")
    outside = [path for path in changed(before, after) if not path.startswith(app + "/")]
    expected = [path.format(app=app) for path in EXPECTED[target]]
    problems += [f"{path} is not among the changed files" for path in expected if path not in outside]
    if target == "cloudflare":
        bundle = root / app / "index.js"
        bundle.write_text("export {\n  Ops\n};\n")
        command = [
            "tools/service-catalog/service_check.py",
            f"{app}/app.toml",
            "--wrangler",
            f"{app}/wrangler.toml",
            "--bundle",
            str(bundle),
            "--out",
            f"{app}/service.ok",
        ]
        for package in ("edge-auth", "ops-kit", "tracing"):
            command.extend(["--needs", f"packages/{package}/{package}.needs.json"])
        if problem := check(root, command):
            problems.append(problem)
        # test_ui_shell_apps.py's rule for every page: it asks Home for the switcher's private rows.
        services = tomllib.loads((root / app / "wrangler.toml").read_text()).get("services", [])
        if {"binding": "SHELL", "service": "home", "entrypoint": "ShellApps"} not in services:
            problems.append(f"{app}/wrangler.toml does not bind Home's ShellApps")
        if "shellAssets(" not in (root / app / "worker/src/index.ts").read_text():
            problems.append(f"{app}'s page never writes Home's rows into it")
        # A call no fault test expects fails it, and every page load is one.
        faults = (root / app / "faults/service.fault.test.ts").read_text()
        if faults.count("expectCall(binding('SHELL'))") < faults.count(".fetch('/'") + faults.count("loginFaults("):
            problems.append(f"{app}'s fault tests load its page without expecting the call to Home")
    with ThreadPoolExecutor(2) as pool:
        problems += filter(None, pool.map(lambda command: check(root, command), CHECKS))

    print(f"{app}/ plus {len(outside)} generated files:", *outside, sep="\n  ")
    for problem in problems:
        print(f"FAIL: {problem}", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    if sys.argv[1] != "--target":
        raise SystemExit("usage: test_new_app.py --target cloudflare|vps <staged file>...")
    raise SystemExit(main(sys.argv[2], sys.argv[3:]))
