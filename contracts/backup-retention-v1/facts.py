"""The platform's declarations as Lean data (`Contracts.Facts`), appended to Gate.lean on every check.

    facts.py ROOT      prints the block (ROOT: the repository, or a test's runfiles holding every app.toml)

Reads every `*/app.toml` `[platform]` block, Storage's `BACKUP_ROLLING_RETENTION` and this directory's
`implementations.json` and `exceptions.toml`. Writes data only; every rule is in Gate.lean. Nothing it writes is
committed, so it cannot go stale.
"""

import json
import sys
import tomllib
from pathlib import Path

HERE = Path("contracts/backup-retention-v1")
# The apps the repository had when this was written: far fewer app.toml files means the check is reading the wrong tree.
MIN_APPS = 10
PLACES = ("bucket", "copy")


class FactsError(Exception):
    pass


def lean_string(value: str) -> str:
    if not value.isascii() or any(ch in value for ch in '"\\\n'):
        raise FactsError(f"not a plain identifier: {value!r}")
    return f'"{value}"'


def lean_list(items: list[str], indent: str = "  ") -> str:
    if not items:
        return "[]"
    return "[\n" + ",\n".join(indent + item for item in items) + "\n]"


def rolling_namespaces(root: Path) -> set[str]:
    storage = tomllib.loads((root / "storage/wrangler.toml").read_text())
    return set(json.loads(storage.get("vars", {}).get("BACKUP_ROLLING_RETENTION", "[]")))


def app_fact(toml: dict, rolling: set[str]) -> str:
    platform = toml.get("platform", {})
    stateful = platform.get("state") == "stateful"
    backup = platform.get("backup", {})
    source = next(
        (
            name
            for key, name in (
                ("binding", "bucket"),
                ("job", "job"),
                ("archive", "archive"),
            )
            if key in backup
        ),
        "none",
    )
    copy = platform.get("second_copy", {})
    if "namespace" in copy:
        second = f".namespace {'true' if copy['namespace'] in rolling else 'false'}"
    elif copy.get("by") == "storage":
        second = ".storage"
    else:
        second = ".none"
    drill = platform.get("restore_drill", {})
    if drill.get("by") in ("storage", "self"):
        kind = drill["by"]
    elif drill.get("opt_out") == "pending":
        kind = "pending"
    else:
        kind = "none"
    return (
        f"{{ id := {lean_string(toml['id'])}, stateful := {'true' if stateful else 'false'}, backup := .{source}, "
        f"copy := {second}, drill := .{kind} }}"
    )


def apps(root: Path) -> tuple[list[str], set[str]]:
    rolling = rolling_namespaces(root)
    facts, ids = [], set()
    for path in sorted(root.glob("*/app.toml")):
        toml = tomllib.loads(path.read_text())
        ids.add(toml["id"])
        facts.append(app_fact(toml, rolling))
    if len(facts) < MIN_APPS:
        raise FactsError(f"found {len(facts)} app.toml files under {root}; expected at least {MIN_APPS}")
    return facts, ids


def cleanups(root: Path, app_ids: set[str]) -> tuple[list[str], list[str]]:
    registry = json.loads((root / HERE / "implementations.json").read_text())
    facts, keeps, seen = [], set(), set()
    for entry in registry["cleanups"]:
        name = entry["id"]
        if name in seen:
            raise FactsError(f"implementations.json lists {name} twice")
        seen.add(name)
        if entry["place"] not in PLACES:
            raise FactsError(f"{name}: place must be one of {PLACES}")
        unknown = sorted(set(entry["apps"]) - app_ids)
        if not entry["apps"] or unknown:
            raise FactsError(f"{name}: apps must name existing app.toml ids (unknown: {unknown})")
        keep = entry["keep"]
        if not isinstance(keep, int) or keep < 1:
            raise FactsError(f"{name}: keep must be a positive integer")
        by_day = entry.get("by_day", False)
        if not isinstance(by_day, bool):
            raise FactsError(f"{name}: by_day must be true or false")
        keeps.add(f"{keep}d" if by_day else str(keep))
        apps_list = ", ".join(lean_string(app) for app in entry["apps"])
        facts.append(
            f"{{ id := {lean_string(name)}, place := .{entry['place']}, apps := [{apps_list}], keep := {keep}, "
            f"pinsProven := {'true' if entry['pins_proven'] else 'false'}, "
            f"checked := {'false' if entry['test'] is None else 'true'} }}"
        )
    return facts, sorted(keeps)


def waivers(root: Path) -> list[str]:
    listed = tomllib.loads((root / HERE / "exceptions.toml").read_text()).get("waiver", [])
    for waiver in listed:
        if not waiver.get("reason"):
            raise FactsError(f"waiver {waiver.get('rule')} {waiver.get('subject')} has no reason")
    return [
        f"{{ rule := {lean_string(waiver['rule'])}, subject := {lean_string(waiver['subject'])} }}" for waiver in listed
    ]


def facts_source(root: Path) -> str:
    app_facts, app_ids = apps(root)
    impl_facts, _ = cleanups(root, app_ids)
    return "\n".join(
        [
            "",
            "/-! Generated by facts.py from every app.toml, Storage's wrangler.toml, implementations.json and",
            "exceptions.toml on every check; never committed. -/",
            "namespace Contracts.Facts",
            "open Contracts.Platform",
            "",
            f"def apps : List App := {lean_list(app_facts)}",
            "",
            f"def impls : List Impl := {lean_list(impl_facts)}",
            "",
            f"def waivers : List Waiver := {lean_list(waivers(root))}",
            "",
            "end Contracts.Facts",
            "",
        ]
    )


def main() -> int:
    try:
        sys.stdout.write(facts_source(Path(sys.argv[1])))
    except FactsError as error:
        print(f"facts.py: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
