"""Which drills a branch push must pass before it merges (docs/ci-cd.md, "The clean VPS drill" and the next section).

    python3 .github/scripts/drills_needed.py --plan bazel-plan.json --ancestor SHA --github-output FILE

The clean VPS drill: when the branch changes the image of a VPS service, which CI's plan says (a shared package or a
dependency changes it too), or one of the paths vps-drill.yml runs for on main. The new account drill: when it changes
one of ACCOUNT_PATHS. A branch commit whose run is green passed the drills for what it held, so after one only what
changed since then counts. It appends `vps_drill=<true|false>` and `account_drill=<true|false>` and prints one line for
each: `VPS_DRILL needed images=<names> paths=<true|false>`, `ACCOUNT_DRILL needed`, or
`<name> none reason=<not_branch|unchanged>`.

Runs with the runner's own Python: standard library only.
"""

import argparse
import json
import os
from collections.abc import Mapping
from pathlib import Path

import own_changes

VPS_WORKFLOW = Path(".github/workflows/vps-drill.yml")
# What a rebuild on another Cloudflare account reads, and what plans and runs its tests. account-drill.yml has no push
# trigger to hold this list, since main does not run it: a new input of account_drill.py belongs here.
ACCOUNT_PATHS = [
    ".github/workflows/account-drill.yml",
    ".opentofu-version",
    "MODULE.bazel",
    "config/**",
    "infra/**",
    "**/app.toml",
    "**/wrangler.toml",
    "dashboard/worker/src/registry.ts",
    "tools/bazel/ci/drill_shards.py",
    "tools/bazel/ci/plan.py",
    "tools/bazel/ci/run.py",
    "tools/cloud-bootstrap/**",
    "tools/cloud-config/**",
    "tools/cloud-release/**",
    "tools/service-catalog/**",
    "tools/vps-bootstrap/config.py",
    "tools/vps-bootstrap/prepare.py",
]


def changed(root: Path, paths: list[str], ancestor: str) -> bool:
    return own_changes.changed(root, paths) and (not ancestor or own_changes.changed(root, paths, ancestor))


def decide(root: Path, plan: dict, ancestor: str, environment: Mapping[str, str]) -> dict[str, tuple[bool, str]]:
    """Each drill's output name with whether this push needs it and the rest of its line."""
    if environment.get("GITHUB_EVENT_NAME") != "push" or environment.get("GITHUB_REF") == "refs/heads/main":
        return dict.fromkeys(("vps_drill", "account_drill"), (False, "none reason=not_branch"))
    unchanged = (False, "none reason=unchanged")
    images = [item["app"] for item in plan["unproven_releases"] if item["kind"] == "image"]
    paths = changed(root, own_changes.push_paths((root / VPS_WORKFLOW).read_text(encoding="utf-8")), ancestor)
    vps = (True, f"needed images={','.join(images) or 'none'} paths={str(paths).lower()}")
    return {
        "vps_drill": vps if images or paths else unchanged,
        "account_drill": (True, "needed") if changed(root, ACCOUNT_PATHS, ancestor) else unchanged,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--ancestor", default="", help="the branch commit whose run is green, or empty")
    parser.add_argument("--github-output", type=Path, required=True)
    arguments = parser.parse_args()
    plan = json.loads(arguments.plan.read_text(encoding="utf-8"))
    with arguments.github_output.open("a", encoding="utf-8") as output:
        for drill, (needed, line) in decide(Path.cwd(), plan, arguments.ancestor, os.environ).items():
            print(f"{drill.upper()} {line}")
            output.write(f"{drill}={str(needed).lower()}\n")


if __name__ == "__main__":
    main()
