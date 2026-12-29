#!/usr/bin/env python3
"""The new-account drill: docs/rebuild.md steps 2 to 4 for a synthetic Cloudflare account, offline, in this checkout.

    bazel run //tools/cloud-bootstrap:account_drill -- --work "$RUNNER_TEMP/account-drill"   # a disposable checkout

`bazel run` changes the checkout it runs in (BUILD_WORKSPACE_DIRECTORY), or the one --checkout names; the installer's
reader needs the generated protobuf modules the Bazel target supplies.

It changes the checkout as a new owner would (account-drill.yml then runs every test whose inputs changed):

1. config/cloud.toml and config/resources.toml for another account, zone id, Access team and workers.dev subdomain,
   the resource tables empty (rebuild.md step 2);
2. the private input from example.private.json with synthetic values; `bootstrap.py prepare` must report nothing
   missing and `check` must answer `input_ready` (step 2);
3. the committed infra/ HCL, rendered as `cloud --mode fresh` renders it, planned from empty state with a local backend
   and no provider call; the bootstrap gate must pass and every change be a create (step 3, as fresh_drill.py does
   daily against the live account);
4. that plan "applied" with made-up identifiers, exported as `cloud` exports it (bootstrap.export_inventory: resources,
   generated configurations, catalogue, account inventory), the dashboard's desired state regenerated as step 3 does,
   and the VPS private file `secrets` would write, checked by the installer's own reader (steps 3 and 5);
5. no identity of the old account left outside the reviewed exceptions (as check_regeneration.py), and no tracked
   file deleted.

Nothing reaches Cloudflare or GitHub, and every value is synthetic. Prints one JSON line; writes the changed files,
one per line, to <work>/changed.txt.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib
import json
import os
import re
import shutil
import subprocess
import sys
import tomllib
import uuid
from pathlib import Path
from typing import Any

DEFAULT_CHECKOUT = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY") or Path(__file__).resolve().parents[2])

IDENTITY = re.compile(r"[0-9a-f]{32}(?:\.access)?|[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
# The two files .github/scripts/check_regeneration.py keeps, each for its reason (a legacy object of the adopted
# account that a new account does not have).
KEPT = ("infra/access.tf", "infra/scripts/infra_state.py")
TEST_PATH = re.compile(r"(?:^|/)(?:tests?|__tests__)/|(?:^|/)test_[^/]*\.py$|_test\.py$|\.test\.[cm]?[jt]sx?$")
TEAM = "drill-team"
SUBDOMAIN = "drill-subdomain"
OWNER = "owner@example.invalid"
# The bootstrap HCL's planned Access applications carry an `aud` only after an apply.
AUDIENCE_TYPES = ("cloudflare_zero_trust_access_application",)
UUID_TYPES = (
    "cloudflare_zero_trust_access_application",
    "cloudflare_zero_trust_access_policy",
    "cloudflare_zero_trust_access_service_token",
    "cloudflare_zero_trust_access_identity_provider",
    "cloudflare_zero_trust_tunnel_cloudflared",
)


class DrillError(RuntimeError):
    """A fixed code, safe for a public log."""


def synthetic(value: str, salt: str = "account-drill") -> str:
    """Another identifier of the same shape, stable for a value."""
    digest = (hashlib.sha256((salt + ":" + value).encode()).hexdigest()) * 2
    return digest[: len(value)]


def current_identities(root: Path) -> dict[str, str]:
    """Each identity value of the account the checkout is configured for → its field."""
    values: dict[str, str] = {}

    def walk(value: object, field: str) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                walk(item, field + "." + key)
        elif isinstance(value, str) and IDENTITY.fullmatch(value):
            values[value] = field

    walk(tomllib.loads((root / "config/resources.toml").read_text()), "resources")
    profile = tomllib.loads((root / "config/cloud.toml").read_text())
    values[profile["access_issuer"]] = "cloud.access_issuer"
    values[profile["workers_dev_subdomain"] + ".workers.dev"] = "cloud.workers_dev_subdomain"
    return values


def new_account(root: Path) -> dict[str, str]:
    """rebuild.md step 2: the public profile and an empty resource file for another account."""
    cloud_path, resources_path = root / "config/cloud.toml", root / "config/resources.toml"
    profile = tomllib.loads(cloud_path.read_text())
    resources = tomllib.loads(resources_path.read_text())
    text = cloud_path.read_text()
    for field, value in (
        ("access_issuer", f"https://{TEAM}.cloudflareaccess.com"),
        ("workers_dev_subdomain", SUBDOMAIN),
    ):
        text = re.sub(rf'(?m)^({field}\s*=\s*)"[^"\n]*"', r"\g<1>" + json.dumps(value), text)
    # A new host runs no legacy SSH tunnel (rebuild.md step 2).
    daemons = [name for name in profile["vps"]["expected_daemons"] if name != "cloudflared"]
    text = re.sub(r"(?m)^expected_daemons\s*=\s*\[[^\]\n]*\]", "expected_daemons = " + json.dumps(daemons), text)
    cloud_path.write_text(text)
    account, zone = synthetic(resources["account_id"]), synthetic(resources["zone_id"])
    resources_path.write_text(
        f'version = 1\naccount_id = "{account}"\nzone_id = "{zone}"\n'
        "[access_audiences]\n[d1_databases]\n[durable_objects]\n"
    )
    return {"account_id": account, "zone_id": zone, "zone": profile["zone"]}


def private_input(root: Path, work: Path, account: dict[str, str]) -> Path:
    """The documented private input (tools/cloud-bootstrap/example.private.json), every placeholder filled."""
    example = json.loads((root / "tools/cloud-bootstrap/example.private.json").read_text())
    token = work / "cloudflare-api-token"
    token.write_text("drill-" + "0" * 40 + "\n")
    token.chmod(0o600)

    def fill(value: object, path: tuple[str, ...]) -> object:
        if isinstance(value, dict):
            return {key: fill(item, (*path, key)) for key, item in value.items()}
        if isinstance(value, list):
            return [fill(item, path) for item in value]
        if isinstance(value, str) and "<" in value:
            if path[-1:] == ("account_id",):
                return account["account_id"]
            if path[-1:] == ("mail_receive_address",):
                return "drill@inbox." + account["zone"]
            if path[-1].endswith("emails"):
                return OWNER
            if path[-1:] == ("WEBSITE_NOTION_DATA_SOURCE_ID",):
                return str(uuid.UUID(int=1))
            return "drill-" + hashlib.sha256("/".join(path).encode()).hexdigest()[:40]
        return value

    document = fill(example, ())
    if not isinstance(document, dict):
        raise DrillError("EXAMPLE_NOT_AN_OBJECT")
    document["cloudflare_api_token_file"] = str(token)
    if any("<" in item for item in re.findall(r'"([^"]*)"', json.dumps(document))):
        raise DrillError("EXAMPLE_PLACEHOLDER_LEFT")
    path = work / "input.json"
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as handle:
        json.dump(document, handle)
    return path


def bootstrap(root: Path, *arguments: str) -> tuple[int, dict[str, Any]]:
    result = subprocess.run(
        [sys.executable, str(root / "tools/cloud-bootstrap/bootstrap.py"), *arguments],
        cwd=root,
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )
    lines = [line for line in result.stdout.splitlines() if line.startswith("{")]
    return result.returncode, json.loads(lines[-1]) if lines else {}


def prepare(root: Path, work: Path, account: dict[str, str]) -> dict[str, Any]:
    """rebuild.md step 2: `prepare` reports nothing missing and `check` answers input_ready."""
    source = private_input(root, work, account)
    prepared = work / "prepared.json"
    code, event = bootstrap(
        root, "prepare", "--mode", "fresh", "--private-file", str(source), "--output", str(prepared)
    )
    if code != 0 or event.get("status") != "prepared" or event.get("missing"):
        raise DrillError("PREPARE_" + (event.get("error_code") or "MISSING_" + ",".join(event.get("missing", []))))
    code, event = bootstrap(root, "check", "--mode", "fresh", "--private-file", str(prepared))
    if code != 0 or event.get("status") != "input_ready":
        raise DrillError("CHECK_" + str(event.get("error_code") or event.get("status")))
    document: dict[str, Any] = json.loads(prepared.read_text())
    from private_input import derived_variables

    derived = derived_variables(document.get("github_secrets", {}))
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", derived.get("OPS_FIX_GRANT_PUBLIC_KEY", "")):
        raise DrillError("OPS_FIX_GRANT_PUBLIC_KEY_MISSING")
    return document


def offline_plan(root: Path, work: Path, private: dict[str, Any], tofu: str) -> dict[str, Any]:
    """rebuild.md step 3's plan, from empty state, with a local backend and no refresh: no provider call is made."""
    import infra_state
    from adopt_metadata import prepare as fresh_values
    from generate import bootstrap_infra_files

    resources = tomllib.loads((root / "config/resources.toml").read_text())
    profile = tomllib.loads((root / "config/cloud.toml").read_text())
    fresh_values(private, resources, profile["zone"], "fresh")
    values = infra_state.parse_values(json.dumps(private["infra_values"]))
    directory = work / "infra"
    directory.mkdir()
    for path in (root / "infra").glob("*.tf"):
        if path.name != "imports.tf":
            shutil.copyfile(path, directory / path.name)
    for relative, text in bootstrap_infra_files(root).items():
        (directory / Path(relative).name).write_text(text)
    shutil.copyfile(root / "infra/.terraform.lock.hcl", directory / ".terraform.lock.hcl")
    versions = directory / "versions.tf"
    text, count = re.subn(r'(?s)backend "s3" \{.*?\n  \}\n', 'backend "local" {}\n', versions.read_text())
    if count != 1:
        raise DrillError("BACKEND_BLOCK_NOT_FOUND")
    versions.write_text(text)
    (directory / "terraform.tfvars.json").write_text(
        json.dumps(
            {
                **values,
                **{name: private["infra_values"][name] for name in ("legacy_mail_hero_backup", "mail_route_ready")},
            }
        )
    )
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(work),
        "TF_IN_AUTOMATION": "1",
        "TF_VAR_state_passphrase": private["infra_state_passphrase"],
        "CLOUDFLARE_API_TOKEN": "drill-" + "0" * 40,
    }
    for arguments in (
        ["init", "-input=false", "-no-color"],
        ["plan", "-input=false", "-no-color", "-refresh=false", "-lock=false", "-out=fresh.tfplan"],
    ):
        result = subprocess.run(
            [tofu, *arguments], cwd=directory, env=env, capture_output=True, timeout=900, check=False
        )
        if result.returncode:
            sys.stderr.write(result.stderr.decode(errors="replace")[-4000:])
            raise DrillError("TOFU_" + arguments[0].upper() + "_FAILED")
    shown = subprocess.run(
        [tofu, "show", "-json", "fresh.tfplan"], cwd=directory, env=env, capture_output=True, timeout=300, check=False
    )
    if shown.returncode:
        raise DrillError("TOFU_SHOW_FAILED")
    plan: dict[str, Any] = json.loads(shown.stdout)
    return plan


def gate(plan: dict[str, Any]) -> int:
    from fresh_drill import problems

    found = problems(plan)
    if found:
        raise DrillError("PLAN_" + found[0])
    return sum(item.get("change", {}).get("actions") == ["create"] for item in plan.get("resource_changes", []))


def applied(plan: dict[str, Any]) -> dict[str, Any]:
    """The plan as the verify plan after `cloud`'s apply reads: each object with an id, each application an AUD."""

    def fill(module: dict[str, Any]) -> None:
        for item in module.get("resources", []):
            if item.get("mode") != "managed":
                continue
            address = item["address"]
            values = item.setdefault("values", {})
            values["id"] = (
                str(uuid.uuid5(uuid.NAMESPACE_URL, address))
                if item["type"] in UUID_TYPES
                else synthetic("0" * 32, address)
            )
            if item["type"] in AUDIENCE_TYPES:
                values["aud"] = synthetic("0" * 64, address)
        for child in module.get("child_modules", []):
            fill(child)

    fill(plan["planned_values"]["root_module"])
    changes = plan["output_changes"]
    plan["planned_values"]["outputs"] = {
        "access_aud": {"value": {name: synthetic("0" * 64, name) for name in changes["access_aud"]["after_unknown"]}},
        "d1_database_ids": {
            "value": {
                name: str(uuid.uuid5(uuid.NAMESPACE_URL, "d1/" + name))
                for name in changes["d1_database_ids"]["after_unknown"]
            }
        },
        # A handoff output, of which the inventory keeps the client ID alone.
        "owner_agent_bootstrap": {"value": {"client_id": synthetic("0" * 32, "owner_agent") + ".access"}},
    }
    return plan


def export(root: Path, plan: dict[str, Any]) -> dict[str, Any]:
    """`cloud`'s export of the applied plan (bootstrap.export_inventory), as a new account has it before finalize, then
    the dashboard's desired state that docs/rebuild.md step 3 regenerates after it: a Worker added before its first
    Infra apply gains its ACCESS_AUDIENCE binding only now, so the desired state names one binding more."""
    import bootstrap as command
    from bootstrap_inventory import exported_resources

    previous = tomllib.loads((root / "config/resources.toml").read_text())
    inventory: dict[str, Any] = exported_resources(previous, applied(plan), fresh=True)
    command.export_inventory(root / "config/resources.toml", inventory)
    desired = subprocess.run(
        [sys.executable, str(root / ".github/scripts/drift_desired.py")],
        cwd=root,
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )
    if desired.returncode:
        sys.stderr.write(desired.stderr[-2000:])
        raise DrillError("DESIRED_STATE_FAILED")
    return inventory


def vps_file(root: Path, work: Path, private: dict[str, Any]) -> None:
    """The VPS private file `secrets` writes (private_input.vps_credentials), read by the installer's own reader."""
    import cloud_profile
    from github_secrets import worker_secret_values
    from private_input import generated_secrets, vps_credentials

    scalar = generated_secrets(private, generate=False)
    maps, _ = worker_secret_values(
        private,
        scalar,
        cloud_profile.worker_secret_specs(root),
        complete=True,
        owner_machine=cloud_profile.owner_machine_secrets(root),
    )
    value = vps_credentials(private, {**scalar, **maps}, "drill-connector-" + "0" * 32)
    path = work / "vps.json"
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as handle:
        json.dump(value, handle)
    # The installer's modules are another tool's (their bare names would clash here): loaded by name, at run time.
    sys.path.insert(0, str(root / "tools/vps-bootstrap"))
    sys.modules.pop("config", None)
    installer, bundle = importlib.import_module("config"), importlib.import_module("prepare")
    installer.credentials(path, bundle.allowed_keys(root))


def git(root: Path, *arguments: str) -> str:
    return subprocess.run(["git", *arguments], cwd=root, capture_output=True, text=True, check=True, timeout=120).stdout


def leftovers(root: Path, values: dict[str, str]) -> list[str]:
    tracked = git(root, "ls-files", "-z").split("\0")
    found = []
    for relative in tracked:
        path = root / relative
        if not relative or relative in KEPT or relative.startswith("config/") or TEST_PATH.search(relative):
            continue
        if not path.is_file() or path.is_symlink():
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        if any(value in text for value in values):
            found.append(relative)
    return found


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--work", type=Path, required=True, help="an empty or absent directory outside the checkout")
    parser.add_argument("--checkout", type=Path, default=DEFAULT_CHECKOUT, help="the disposable checkout to change")
    parser.add_argument("--tofu", default=shutil.which("tofu") or "tofu")
    args = parser.parse_args(argv)
    work, root = args.work.resolve(), args.checkout.resolve()
    # The commands this runs (bootstrap.py and the generators it starts) see the owner's plain interpreter, not the
    # Bazel launcher's module path, which would import the target's copies and write outside the checkout.
    for name in ("PYTHONPATH", "PYTHONSAFEPATH", "RUNFILES_DIR", "RUNFILES_MANIFEST_FILE"):
        os.environ.pop(name, None)
    # The checkout's own tools, ahead of any copy the Bazel target carries.
    sys.path[:0] = [
        str(root / "tools/cloud-bootstrap"),
        str(root / "infra/scripts"),
        str(root / "tools/cloud-config"),
        str(root / "tools/service-catalog"),
    ]
    if root in work.parents or work == root:
        print(json.dumps({"event": "account_drill", "status": "failed", "code": "WORK_INSIDE_CHECKOUT"}))
        return 1
    work.mkdir(parents=True, exist_ok=True, mode=0o700)
    if any(work.iterdir()):
        print(json.dumps({"event": "account_drill", "status": "failed", "code": "WORK_NOT_EMPTY"}))
        return 1
    try:
        old = current_identities(root)
        account = new_account(root)
        private = prepare(root, work, account)
        plan = offline_plan(root, work, private, args.tofu)
        creates = gate(plan)
        inventory = export(root, plan)
        vps_file(root, work, private)
        left = leftovers(root, old)
        if left:
            sys.stderr.write("Still naming the old account: " + ", ".join(left) + "\n")
            raise DrillError("OLD_IDENTITY_LEFT")
        # Regeneration rewrites files; it never removes one a new account still needs (such as a secret manifest).
        deleted = git(root, "ls-files", "--deleted").split()
        if deleted:
            sys.stderr.write("Deleted by regeneration: " + ", ".join(deleted) + "\n")
            raise DrillError("TRACKED_FILE_DELETED")
    except DrillError as error:
        print(json.dumps({"event": "account_drill", "status": "failed", "code": str(error)}))
        return 1
    changed = git(root, "diff", "--name-only")
    (work / "changed.txt").write_text(changed)
    print(
        json.dumps(
            {
                "event": "account_drill",
                "status": "ok",
                "creates": creates,
                "audiences": len(inventory["access_audiences"]),
                "databases": len(inventory["d1_databases"]),
                "changed_files": len(changed.split()),
            },
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
