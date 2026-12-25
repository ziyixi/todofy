"""Whether Deploy's infra job still holds the newest commit to apply, asked once it has the infrastructure lock.

Deploy chooses the commit before the job gets the lock. While it waited, or before somebody re-ran its failed job, a
newer commit can have been applied, and the older one would undo that: bring back a removed object, empty, or an old
setting. So the job applies only when the last record of desired.json is still this run's own, and when its commit
holds the one of the newest "Infra apply" dispatch, whatever became of that. Otherwise it applies nothing, and the next
record decides again.

`infra_newest.py --source <commit> --github-output <file>` writes `newest=true|false` and prints it on one
`INFRA_NEWEST` line, with the reason of a refusal.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path

import desired
import state
from api import Api, Reader
from deployments import ReleaseError


def overtaken(api: Reader, repository: str, source: str, run: str) -> str | None:
    """Why this run's commit is not to be applied any more, or None."""
    if str((desired.read_previous(api, repository) or {}).get("run")) != run:
        return "LATER_DEPLOY"
    path = f"/repos/{repository}/actions/workflows/infra-apply.yml/runs?branch=main&per_page={state.RUN_PAGE}"
    listed = state.read_list(api, path, "workflow_runs")
    newest = next((found.get("head_sha") for found in listed if found.get("event") == "workflow_dispatch"), None)
    if newest is not None and not desired.compare_ancestry(api, repository)(str(newest), source):
        return "NEWER_INFRA_APPLY"
    return None


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--source", required=True, help="the commit the job checked out")
    parser.add_argument("--github-output", type=Path, required=True)
    arguments = parser.parse_args(argv)
    try:
        api = Api("github", environ.get("GITHUB_TOKEN", ""))
        reason = overtaken(api, environ["GITHUB_REPOSITORY"], arguments.source, environ["GITHUB_RUN_ID"])
    except (desired.DesiredError, state.StateError, ReleaseError) as error:
        print(f"INFRA_NEWEST_ERROR {error}", flush=True)
        return 2
    print(f"INFRA_NEWEST newest={str(reason is None).lower()}" + (f" reason={reason}" if reason else ""), flush=True)
    with arguments.github_output.open("a", encoding="utf-8") as output:
        output.write(f"newest={str(reason is None).lower()}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
