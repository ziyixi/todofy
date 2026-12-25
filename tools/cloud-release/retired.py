"""Refuses a change that renames or removes a Worker's binding or variable without saying so.

The preflight of a release (control.py) stops at a live name nobody declares: it may be something set by hand. A name
this repository gave up on purpose is listed in control.RETIRED_BINDINGS. Forgotten there, it stops the Worker's next
release after the merge; this finds it in the change itself, by the names every Worker declares at the base commit.

CI's Changes job runs it with its comparison base (docs/ci-cd.md). Secrets are not compared here: a deploy keeps
unnamed secrets, so a retired secret is listed in control.RETIRED_SECRETS for the next release to delete.
"""

import argparse
import json
import subprocess
import sys

from control import RETIRED_BINDINGS, ROOT

DESIRED = "dashboard/worker/src/drift-desired.json"


def declared(text: str) -> dict[str, set[str]]:
    """Each Worker's declared names but its secrets, from the generated list Home compares with the live Workers."""
    return {
        script: {item["name"] for item in worker["bindings"] if item["type"] != "secret_text"}
        for script, worker in json.loads(text)["workers"].items()
    }


def forgotten(before: dict[str, set[str]], now: dict[str, set[str]], retired: dict[str, set[str]]) -> list[str]:
    """`<worker> <name>` of every name a Worker that stays no longer declares and nobody retired."""
    return [
        f"{script} {name}"
        for script in sorted(before.keys() & now.keys())
        for name in sorted(before[script] - now[script] - retired.get(script, set()))
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="the commit to compare with; empty means the one before")
    base = parser.parse_args().base or "HEAD~1"
    shown = subprocess.run(
        ["git", "-C", str(ROOT), "show", f"{base}:{DESIRED}"], capture_output=True, text=True, timeout=60, check=False
    )
    if shown.returncode != 0:
        print("::error::RETIRED_BASE_UNAVAILABLE")
        return 1
    found = forgotten(declared(shown.stdout), declared((ROOT / DESIRED).read_text()), RETIRED_BINDINGS)
    for name in found:
        print(f"::error::RETIRED_NAME_UNLISTED {name}")
    if found:
        print("Add each to RETIRED_BINDINGS in tools/cloud-release/control.py, or the Worker's next release stops.")
        return 1
    print("Every name a Worker gave up since the base is retired.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
