#!/usr/bin/env python3
"""The daily fresh-account drill: the committed infra/ HCL planned from empty state, as a new account's first
`bootstrap.py cloud --mode fresh` starts, against the live account but under a state key nothing ever writes.

    python3 tools/cloud-bootstrap/fresh_drill.py        # in "Personal cloud reconcile", under the infrastructure lock

It reads CLOUDFLARE_API_TOKEN, INFRA_STATE_PASSPHRASE and INFRA_TFVARS (the reconcile's own inputs), renders the same
bootstrap files as a fresh bootstrap (tofu_bootstrap.run), plans, and requires every managed change to be a create
(none imports, none touches an existing object, none falls outside infra_state's allowed types) and the drill key to
stay absent before and after. It never applies, never writes state and never checks name collisions (the live account
holds every name). One JSON line: {"event": "fresh_drill", "status": "ok", "creates": N} or "failed" with a fixed
code; tofu's own output stays in the run's private log, as for every infra_state run.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
from collections.abc import Callable
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(REPO / "infra/scripts"), str(REPO / "tools/cloud-config")]

import infra_state  # noqa: E402
from generate import bootstrap_infra_files  # noqa: E402
from private_input import BootstrapError  # noqa: E402
from tofu_bootstrap import bootstrap_gate  # noqa: E402

DRILL = infra_state.DRILL_ENVIRONMENT


def problems(plan: dict) -> list[str]:
    """Fixed codes for a plan a new account could not start from."""
    try:
        bootstrap_gate(plan, "fresh")
    except BootstrapError as error:
        return [str(error.args[0]) if error.args else "FRESH_DRILL_GATE"]
    managed = [item for item in plan.get("resource_changes", []) if item.get("mode") == "managed"]
    if any(item.get("change", {}).get("actions") != ["create"] for item in managed):
        return ["FRESH_DRILL_NOT_EMPTY"]
    return []


def run(
    env: dict[str, str], parent: Path, *, session_factory: Callable[..., infra_state.Session] = infra_state.Session
) -> dict:
    values = infra_state.read_values_argument(None, env)
    work = infra_state.new_work_dir(parent, env, prefix="fresh-drill-")
    config = work / "config"
    config.mkdir(mode=0o700)
    session_work = work / "session"
    session_work.mkdir(mode=0o700)
    session = None
    try:
        for path in infra_state.INFRA.glob("*.tf"):
            if path.name != "imports.tf":
                shutil.copyfile(path, config / path.name)
        for relative, text in bootstrap_infra_files(REPO).items():
            (config / Path(relative).name).write_text(text)
        shutil.copyfile(infra_state.INFRA / ".terraform.lock.hcl", config / ".terraform.lock.hcl")
        session = session_factory(environment=DRILL, values=values, work=session_work, env=env, directory=config)
        key = infra_state.state_key(DRILL)
        if session.s3("HEAD", key)[0] != 404:
            return {"status": "failed", "code": "FRESH_DRILL_STATE_EXISTS"}
        session.tofu.init(DRILL)
        _, summary, _, plan = session.plan_full("fresh-drill")
        if session.s3("HEAD", key)[0] != 404:
            return {"status": "failed", "code": "FRESH_DRILL_STATE_WRITTEN"}
        found = problems(plan)
        if found:
            return {"status": "failed", "code": found[0]}
        return {"status": "ok", "creates": infra_state.counts(summary).get("create", 0)}
    except infra_state.Refused:
        return {
            "status": "failed",
            "code": "FRESH_DRILL_TOFU_FAILED",
            "headlines": session.tofu.headlines() if session else [],
        }
    finally:
        if session is not None:
            session.cleanup()
        shutil.rmtree(work, ignore_errors=True)


def main(argv: list[str] | None = None, env: dict[str, str] | None = None) -> int:
    env = dict(os.environ if env is None else env)
    parent = Path(env.get("RUNNER_TEMP") or Path.home() / ".cache/todofy-infra")
    parent.mkdir(parents=True, exist_ok=True)
    try:
        result = run(env, parent)
    except (infra_state.Refused, BootstrapError, OSError):
        result = {"status": "failed", "code": "FRESH_DRILL_INPUT_INVALID"}
    print(json.dumps({"event": "fresh_drill", **result}, sort_keys=True), flush=True)
    return 0 if result["status"] == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
