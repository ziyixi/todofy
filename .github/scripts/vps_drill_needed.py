"""Whether a branch push must pass the clean VPS drill before it merges (docs/ci-cd.md, "The clean VPS drill").

    python3 .github/scripts/vps_drill_needed.py --plan bazel-plan.json --ancestor SHA --github-output FILE

It must when the branch changes the image of a VPS service, which CI's plan says (a shared package or a dependency
changes it too), or one of the paths vps-drill.yml runs for on main. A branch commit whose run is green passed the
drill for what it held, so after one only what changed since then counts. It appends `vps_drill=<true|false>` and
prints one line: `VPS_DRILL needed images=<names> paths=<true|false>` or `VPS_DRILL none reason=<not_branch|unchanged>`.

Runs with the runner's own Python: standard library only.
"""

import argparse
import json
import os
from collections.abc import Mapping
from pathlib import Path

import own_changes

WORKFLOW = Path(".github/workflows/vps-drill.yml")


def decide(root: Path, plan: dict, ancestor: str, environment: Mapping[str, str]) -> tuple[bool, str]:
    if environment.get("GITHUB_EVENT_NAME") != "push" or environment.get("GITHUB_REF") == "refs/heads/main":
        return False, "none reason=not_branch"
    images = [item["app"] for item in plan["unproven_releases"] if item["kind"] == "image"]
    paths = own_changes.push_paths((root / WORKFLOW).read_text(encoding="utf-8"))
    changed = own_changes.changed(root, paths) and (not ancestor or own_changes.changed(root, paths, ancestor))
    if not images and not changed:
        return False, "none reason=unchanged"
    return True, f"needed images={','.join(images) or 'none'} paths={str(changed).lower()}"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--ancestor", default="", help="the branch commit whose run is green, or empty")
    parser.add_argument("--github-output", type=Path, required=True)
    arguments = parser.parse_args()
    plan = json.loads(arguments.plan.read_text(encoding="utf-8"))
    needed, line = decide(Path.cwd(), plan, arguments.ancestor, os.environ)
    print("VPS_DRILL " + line)
    with arguments.github_output.open("a", encoding="utf-8") as output:
        output.write(f"vps_drill={str(needed).lower()}\n")


if __name__ == "__main__":
    main()
