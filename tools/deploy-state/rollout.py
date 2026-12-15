"""The VPS releases Deploy authorizes: `rollout.json` on `deploy-state`, which the VPS release daemon pulls.

Each VPS unit's entry names the release (its identity, source commit and image digests) and carries a MAC under a key
derived from PLATFORM_DEPLOY_TOKEN, the credential the daemon already holds and only main's production jobs get. The
deploy-state branch is public and any workflow run of this repository could write it, so the daemon creates only what
that MAC proves Deploy authorized (platform/src/personal_cloud/deployment/rollout.py checks the same signature).

- `authorize` (Deploy's `vps-authorize` job, production environment, no write access): for every VPS unit this record
  releases, checks that main's CI passed at its source and that a newer verified release has not superseded it, pins
  its images to the profile's repositories, and writes `<unit>_entry` (the signed entry) to the job's outputs.
- `publish --unit <unit>` (that unit's `<unit>-rollout` job, contents write, no secrets): puts the entry from
  ROLLOUT_ENTRY into rollout.json once the unit's predecessors have released, keeping a newer one already there and
  every other file on the branch.

Output is fixed codes, unit names and public commit IDs only: `ROLLOUT_AUTHORIZED <unit> source=… release=…`,
`ROLLOUT_SUPERSEDED <unit> source=…`, `ROLLOUT_PUBLISHED <commit>`, `ROLLOUT_UNCHANGED`, or `ROLLOUT_ERROR <code>`
(exit 2, nothing signed or published).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import sys
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path

import desired
import state
from api import Api, Reader, ReleaseError
from control import forward_source, require_green_ci
from release_identity import release_id, verified_images

ROOT = Path(__file__).resolve().parents[2]
FORMAT = "vps-rollout-v1"
# Each desired.json VPS unit: its rollout.json name and its release identity's standalone kind.
UNITS = {
    "platform": ("runtime", None),
    "codex-gateway": ("codex-gateway", "codex-gateway"),
    "kv-store": ("kv-store", "kv-store"),
}
FIELDS = frozenset({"release_id", "source_sha", "targets", "issued_at", "run", "mac"})
SHA = re.compile(r"[0-9a-f]{40}")
INSTANT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
# The other files on the branch, which a rollout commit carries over unchanged.
KEPT_FILES = desired.OBSERVED_FILES | {desired.FILE}


class RolloutError(ValueError):
    """A fixed code safe for public Actions logs."""


def signature(token: str, unit: str, entry: Mapping[str, object]) -> str:
    """HMAC-SHA256 under a key derived from the deploy credential, over the format, the rollout unit and the entry's
    canonical JSON without its own `mac`: byte for byte what the daemon computes."""
    key = hmac.new(token.encode(), b"personal-cloud-rollout-key-v1", hashlib.sha256).digest()
    body = json.dumps({name: entry[name] for name in entry if name != "mac"}, sort_keys=True, separators=(",", ":"))
    return hmac.new(key, f"{FORMAT}\n{unit}\n{body}".encode(), hashlib.sha256).hexdigest()


def entry_for(
    unit: str, source: str, images: Mapping[str, str], *, token: str, run: str, now: datetime, root: Path = ROOT
) -> dict[str, str | dict[str, str]]:
    """The signed entry of one VPS unit's release: the identity tools/vps-release gives that source, and the images
    pinned to the profile's repositories (verified_images refuses any other)."""
    name, standalone = UNITS[unit]
    if not SHA.fullmatch(source) or not re.fullmatch(r"[1-9][0-9]{0,19}", run) or len(token) < 24:
        raise RolloutError("ROLLOUT_INPUT_INVALID")
    if set(images) != set(desired.UNIT_IMAGES[unit]):
        raise RolloutError("ROLLOUT_IMAGES_INVALID")
    try:
        _, digests = verified_images(root, source, dict(images))
    except ValueError:
        raise RolloutError("ROLLOUT_IMAGES_INVALID") from None
    entry: dict[str, str | dict[str, str]] = {
        "release_id": release_id(source, standalone=standalone),
        "source_sha": source,
        "targets": dict(sorted(digests.items())),
        "issued_at": now.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "run": run,
    }
    entry["mac"] = signature(token, name, entry)
    return entry


def authorize(
    github: Api,
    repository: str,
    record: Mapping[str, str],
    *,
    token: str,
    run: str,
    now: datetime,
    ci_green: Callable[[Api, str, str], None] = require_green_ci,
    forward: Callable[[Api, str, str, str], bool] = forward_source,
) -> tuple[dict[str, str], list[str]]:
    """`<unit>_entry` per VPS unit (the signed entry's JSON, or empty when the record does not release it or a newer
    verified release superseded it) and the log lines. `record` is the record job's outputs."""
    outputs, events = {}, []
    for unit in UNITS:
        key = desired.output_key(unit)
        outputs[key + "_entry"] = ""
        if record.get(key + "_deploy") != "true":
            continue
        source = record.get(key + "_source", "")
        if not SHA.fullmatch(source):
            raise RolloutError("ROLLOUT_INPUT_INVALID")
        ci_green(github, repository, source)
        if not forward(github, repository, unit, source):
            events.append(f"ROLLOUT_SUPERSEDED {unit} source={source[:12]}")
            continue
        images = {
            service: record.get(desired.output_key(service) + "_image", "") for service in desired.UNIT_IMAGES[unit]
        }
        entry = entry_for(unit, source, images, token=token, run=run, now=now)
        outputs[key + "_entry"] = json.dumps(entry, sort_keys=True, separators=(",", ":"))
        events.append(f"ROLLOUT_AUTHORIZED {unit} source={source[:12]} release={entry['release_id']}")
    return outputs, events


def well_formed(value: object, name: str) -> bool:
    """The entry's shape (the daemon alone can check its MAC)."""
    return (
        isinstance(value, dict)
        and set(value) == FIELDS
        and all(isinstance(value[field], str) for field in FIELDS - {"targets"})
        and isinstance(value["targets"], dict)
        and bool(value["targets"])
        and INSTANT.fullmatch(value["issued_at"]) is not None
        and SHA.fullmatch(value["source_sha"]) is not None
        and name in {named for named, _ in UNITS.values()}
    )


def read_ledger(api: Reader, repository: str, held: Mapping[str, str]) -> dict:
    """rollout.json at the branch commit `held` lists, or an empty document when it has none or another shape."""
    empty: dict = {"format": FORMAT, "releases": {}}
    if state.ROLLOUT_FILE not in held:
        return empty
    blob = api.call(f"/repos/{repository}/git/blobs/{held[state.ROLLOUT_FILE]}")
    try:
        if not isinstance(blob, dict):
            raise TypeError(blob)
        found = json.loads(base64.b64decode(blob["content"]))
    except (KeyError, TypeError, ValueError):
        return empty
    if not isinstance(found, dict) or found.get("format") != FORMAT or not isinstance(found.get("releases"), dict):
        return empty
    return {
        "format": FORMAT,
        "releases": {name: item for name, item in found["releases"].items() if well_formed(item, name)},
    }


def with_entry(document: dict, name: str, entry: dict) -> dict:
    """The document with `entry` as `name`'s release, unless the one there was issued later (a newer authorization
    reached the ledger first)."""
    current = document["releases"].get(name)
    if current is not None and current["issued_at"] > entry["issued_at"]:
        return document
    return {"format": FORMAT, "releases": {**document["releases"], name: entry}}


def publish(api: Api, repository: str, unit: str, entry: dict, source: str) -> str | None:
    name = UNITS[unit][0]
    if not well_formed(entry, name):
        raise RolloutError("ROLLOUT_ENTRY_INVALID")

    def change(held: dict[str, str]) -> dict[str, str]:
        return {state.ROLLOUT_FILE: state.render(with_entry(read_ledger(api, repository, held), name, entry))}

    message = f"Authorize the {unit} VPS release (main {source[:12]})\n\nDeploy-State-Source: {source}\n"
    return state.publish(api, repository, change, message, keep=KEPT_FILES)


def main(argv: list[str] | None = None, environ: dict[str, str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    commands = parser.add_subparsers(dest="command", required=True)
    signing = commands.add_parser("authorize", help="sign the VPS releases this record releases")
    signing.add_argument("--github-output", type=Path, required=True)
    writing = commands.add_parser("publish", help="put one unit's signed entry into rollout.json")
    writing.add_argument("--unit", choices=sorted(UNITS), required=True)
    arguments = parser.parse_args(sys.argv[1:] if argv is None else argv)
    environ = dict(os.environ) if environ is None else environ
    repository = environ.get("GITHUB_REPOSITORY", "")
    try:
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository):
            raise RolloutError("REPOSITORY_INVALID")
        api = Api("github", environ.get("GITHUB_TOKEN", ""))
        if arguments.command == "authorize":
            record = {
                name.removeprefix("ROLLOUT_").lower(): value
                for name, value in environ.items()
                if name.startswith("ROLLOUT_")
            }
            outputs, events = authorize(
                api,
                repository,
                record,
                token=environ.get("PLATFORM_DEPLOY_TOKEN", ""),
                run=environ.get("GITHUB_RUN_ID", ""),
                now=datetime.now(UTC),
            )
            for line in events:
                print(line, flush=True)
            with arguments.github_output.open("a", encoding="utf-8") as handle:
                handle.writelines(f"{key}={value}\n" for key, value in sorted(outputs.items()))
        else:
            try:
                entry = json.loads(environ.get("ROLLOUT_ENTRY", ""))
            except ValueError:
                raise RolloutError("ROLLOUT_ENTRY_INVALID") from None
            commit = publish(api, repository, arguments.unit, entry, environ.get("GITHUB_SHA", ""))
            print("ROLLOUT_PUBLISHED " + commit if commit else "ROLLOUT_UNCHANGED", flush=True)
    except (RolloutError, state.StateError, ReleaseError) as error:
        print("ROLLOUT_ERROR " + str(error), flush=True)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
