"""Put a release's Workers back on the versions they served before it when a check after the deploy fails.

Before each Worker deploy, the release notes the Worker in the release's ledger file (`note`, run in the Worker's
directory): its name, that directory in the release source, its Wrangler config, the one version it serves at 100%
and whether this release applied a D1 migration just before. When any later step of the release job fails (the
identity check, the Access probe, an app's own probe, the provider identities), the release workflow's last step runs
`rollback`: the noted Workers, the last deployed first, go back to their previous versions through `wrangler rollback`,
and each is read again until that version serves 100%. A Worker is left on the new version when this release migrated
its D1 database (the old code may not read the new schema, so it is fixed forward), when it served no single version
before (a first deploy, or a split deployment), when its previous version was deployed with an owner's switch that
allows more than the GitHub variable does now (a version keeps the variables it was deployed with, so going back would
end the owner's pause) or when Cloudflare refuses the rollback (a Durable Object class change); every Worker deployed
before it then stays too, since the deploy order is the order the Workers may depend on each other. A Worker that
still serves its previous version (its deploy never went through) needs nothing; Cloudflare can keep answering with
that version for a while after a deploy that did go through, so only the same answer after every wait counts.

Wrangler's answers name the token's account, so they are parsed and never printed; only version ids, Worker names and
fixed codes are: WORKER_PREVIOUS, WORKER_ROLLED_BACK, WORKER_ROLLBACK_SKIPPED, WORKER_ROLLBACK_FAILED and
WORKER_ROLLBACK_NONE (docs/ci-cd.md "Rollback").
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

WORKER = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
VERSION = re.compile(r"[a-zA-Z0-9-]{1,64}")
DIRECTORY = re.compile(r"[a-z0-9][a-z0-9-]*(?:/[a-z0-9][a-z0-9-]*)*")
CONFIG = re.compile(r"(?:\.\./)?(?:[a-z0-9][a-z0-9-]*/)*wrangler\.toml")
# Cloudflare can still answer with the version it served before a deploy or a rollback, for a few seconds or, once, in
# turn with the new one for more than 30 s (tools/deploy-probes/production.sh).
WAITS = (5, 10, 15, 30, 30)
MESSAGE = "Automatic rollback: a check after the release failed"
# The owner's switches (GitHub variables <APP>_<name> that the deploy wrappers inject), each value from the one that
# stops the most to the one that allows the most. Home's registration window is an instant, or `closed` (allowance).
WINDOW = "PASSKEY_REGISTRATION_UNTIL"
SWITCHES = {
    "CANARY_ENABLED": ("false", "true"),
    "FORCE_SEND_PAUSED": ("true", "false"),
    "MAINTENANCE_MODE": ("true", "false"),
    "MODE": ("off", "shadow", "live"),
    "NATIVE_BACKUP_ENABLED": ("false", "true"),
    "PASSKEY_RECOVERY": ("off", "reset"),
    "PROCESSING_PAUSED": ("true", "false"),
    WINDOW: ("closed",),
}

Run = Callable[[Sequence[str], Path], str | None]
Sleep = Callable[[float], None]


class RollbackError(Exception):
    """A malformed ledger file or argument."""


@dataclass(frozen=True)
class Released:
    worker: str
    directory: str
    config: str
    previous: str
    migrated: bool

    def valid(self) -> bool:
        return (
            WORKER.fullmatch(self.worker) is not None
            and DIRECTORY.fullmatch(self.directory) is not None
            and CONFIG.fullmatch(self.config) is not None
            and (not self.previous or VERSION.fullmatch(self.previous) is not None)
        )

    def line(self) -> str:
        fields = (self.worker, self.directory, self.config, self.previous, "1" if self.migrated else "0")
        return "\t".join(fields) + "\n"


def run_wrangler(arguments: Sequence[str], cwd: Path) -> str | None:
    """`npx --no-install wrangler <arguments>` in the Worker's directory: its stdout, or None when it failed."""
    try:
        done = subprocess.run(
            ["npx", "--no-install", "wrangler", *arguments],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return done.stdout if done.returncode == 0 else None


def serving_version(answer: str | None) -> str:
    """The one version a `wrangler deployments status --json` answer serves at 100%; "" for anything else."""
    if answer is None:
        return ""
    try:
        versions = json.loads(answer).get("versions")
    except (ValueError, AttributeError):
        return ""
    if not isinstance(versions, list) or len(versions) != 1 or not isinstance(versions[0], dict):
        return ""
    entry = versions[0]
    version = entry.get("version_id")
    if entry.get("percentage") != 100 or not isinstance(version, str) or not VERSION.fullmatch(version):
        return ""
    return version


def serving(cwd: Path, config: str, run: Run = run_wrangler) -> str:
    return serving_version(run(["deployments", "status", "--json", "--config", config], cwd))


def settled[T](read: Callable[[], T], sleep: Sleep) -> T:
    """The first truthy answer of `read`, asked again after each of WAITS; its last answer when none is."""
    for wait in WAITS:
        if answer := read():
            return answer
        sleep(wait)
    return read()


def plain_vars(answer: str | None) -> dict[str, str]:
    """The plain-text variables of a `wrangler versions view --json` answer; none for anything else."""
    try:
        bindings = json.loads(answer or "")["resources"]["bindings"]
        return {item["name"]: item["text"] for item in bindings if item["type"] == "plain_text"}
    except (ValueError, KeyError, TypeError):
        return {}


def allowance(name: str, value: str) -> float:
    """How much a switch's value allows: its place in SWITCHES, or for an open window the time it closes. Unset or empty
    is the first place, an unknown value above the last."""
    if name == WINDOW and value:
        try:
            closes = datetime.fromisoformat(value)
            return closes.timestamp() if closes > datetime.now(UTC) else 0
        except (ValueError, TypeError):
            pass
    known = SWITCHES[name]
    return known.index(value) if value in known else len(known) if value else 0


def ends_a_stop(released: Released, cwd: Path, run: Run, sleep: Sleep, variables: Mapping[str, str]) -> bool | None:
    """Whether the previous version allows more than the owner's variables, which this release was deployed with; None
    when it cannot be read. A Worker whose switches all allow the most now is not read."""
    prefix = released.directory.split("/")[0].upper().replace("-", "_") + "_"
    now = {name: allowance(name, variables[prefix + name]) for name in SWITCHES if prefix + name in variables}
    if all(name != WINDOW and allowed >= len(SWITCHES[name]) - 1 for name, allowed in now.items()):
        return False
    view = ["versions", "view", released.previous, "--json", "--config", released.config]
    before = settled(lambda: plain_vars(run(view, cwd)), sleep)
    if not before:
        return None
    return any(name in before and allowance(name, before[name]) > allowed for name, allowed in now.items())


def read_ledger(path: Path) -> list[Released]:
    """The Workers a release noted, in the order it deployed them; none when the file does not exist."""
    if not path.exists():
        return []
    noted = []
    for line in path.read_text().splitlines():
        fields = line.split("\t")
        if len(fields) != 5 or fields[4] not in {"0", "1"}:
            raise RollbackError("ROLLBACK_LEDGER_INVALID")
        worker, directory, config, previous, migrated = fields
        released = Released(worker, directory, config, previous, migrated=migrated == "1")
        if not released.valid():
            raise RollbackError("ROLLBACK_LEDGER_INVALID")
        noted.append(released)
    return noted


def note(ledger: Path, released: Released) -> str:
    """Add a Worker about to be deployed to the release's ledger file; the line the log gets."""
    read_ledger(ledger)
    if not released.valid():
        raise RollbackError("ROLLBACK_NOTE_INVALID")
    with ledger.open("a") as file:
        file.write(released.line())
    return (
        f"WORKER_PREVIOUS {released.worker} version={released.previous or 'none'}"
        f" migrated={'yes' if released.migrated else 'no'}"
    )


def roll_back(
    released: Released,
    root: Path,
    run: Run = run_wrangler,
    sleep: Sleep = time.sleep,
    variables: Mapping[str, str] = os.environ,
) -> str:
    """One Worker back on its previous version; the line the log gets."""
    cwd = root / released.directory
    if released.previous and not settled(lambda: serving(cwd, released.config, run) != released.previous, sleep):
        return f"WORKER_ROLLBACK_SKIPPED {released.worker} reason=already_previous"
    if released.migrated:
        return f"WORKER_ROLLBACK_SKIPPED {released.worker} reason=d1_migrated"
    if not released.previous:
        return f"WORKER_ROLLBACK_SKIPPED {released.worker} reason=no_previous_version"
    stop = ends_a_stop(released, cwd, run, sleep, variables)
    if stop is None:
        return f"WORKER_ROLLBACK_FAILED {released.worker} reason=previous_not_readable"
    if stop:
        return f"WORKER_ROLLBACK_SKIPPED {released.worker} reason=owner_stop"
    arguments = ["rollback", released.previous, "--message", MESSAGE, "--config", released.config]
    if run(arguments, cwd) is None:
        return f"WORKER_ROLLBACK_FAILED {released.worker} reason=rollback_refused"
    if settled(lambda: serving(cwd, released.config, run) == released.previous, sleep):
        return f"WORKER_ROLLED_BACK {released.worker} version={released.previous}"
    return f"WORKER_ROLLBACK_FAILED {released.worker} reason=previous_not_serving"


def roll_back_all(
    ledger: Path,
    root: Path,
    run: Run = run_wrangler,
    sleep: Sleep = time.sleep,
    variables: Mapping[str, str] = os.environ,
) -> tuple[list[str], bool]:
    """Every noted Worker, the last deployed first, until one stays on its new version: the log lines, and whether
    no rollback failed (a Worker rightly left on its new version, and those deployed before it, are not failures)."""
    lines: list[str] = []
    kept = False
    for released in reversed(read_ledger(ledger)):
        if kept:
            lines.append(f"WORKER_ROLLBACK_SKIPPED {released.worker} reason=later_worker_kept")
            continue
        line = roll_back(released, root, run, sleep, variables)
        # The Workers deployed before this one may go back only when this one is on its previous version.
        kept = not (line.startswith("WORKER_ROLLED_BACK ") or line.endswith(" reason=already_previous"))
        lines.append(line)
    return lines, not any(line.startswith("WORKER_ROLLBACK_FAILED") for line in lines)


def main(argv: Sequence[str] | None = None, run: Run = run_wrangler) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    noted = commands.add_parser("note", help="read the version this directory's Worker serves and note it")
    noted.add_argument("--ledger", type=Path, required=True)
    noted.add_argument("--worker", required=True)
    noted.add_argument("--directory", required=True, help="this directory, relative to the release source")
    noted.add_argument("--config", required=True, help="the Worker's Wrangler config, relative to this directory")
    noted.add_argument("--migrated", choices=("0", "1"), required=True)
    back = commands.add_parser("rollback", help="put the noted Workers back on their previous versions")
    back.add_argument("--ledger", type=Path, required=True)
    back.add_argument("--root", type=Path, required=True, help="the release source")
    args = parser.parse_args(argv)
    try:
        if args.command == "note":
            if not CONFIG.fullmatch(args.config):
                raise RollbackError("ROLLBACK_NOTE_INVALID")
            previous = serving(Path.cwd(), args.config, run)
            print(note(args.ledger, Released(args.worker, args.directory, args.config, previous, args.migrated == "1")))
            return 0
        lines, settled = roll_back_all(args.ledger, args.root, run)
    except RollbackError as error:
        print(f"::error::{error}", file=sys.stderr)
        return 2
    for line in lines or ["WORKER_ROLLBACK_NONE: this release deployed no Worker"]:
        print(line)
    return 0 if settled else 1


if __name__ == "__main__":
    sys.exit(main())
