"""A move to a new Cloudflare account (or Access team) is a regeneration from config/: this regenerates the staged
repository from a synthetic account and Access team, then refuses any copy of the current identity still left.

Every such copy is a value a rebuild on a new account would miss. The generators are the parent's own
(tools/cloud-config/generate.py, then the service catalog and the account inventory); test fixtures are skipped, and
the two files in KEPT keep a legacy, account-only object for the reason they give.
"""

import hashlib
import json
import re
import sys
import tomllib
from typing import Any

from audit_workspace import stage

root = stage(sys.argv[1])
sys.path[:0] = [str(root / "tools/cloud-config"), str(root / "tools/service-catalog")]
import catalog  # noqa: E402  # the staged copy's tools are importable only from the line above
import generate  # noqa: E402
import inventory  # noqa: E402

IDENTITY = re.compile(r"[0-9a-f]{32}(?:\.access)?|[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
# Files that may keep a current identity, each for its reason. Every one must still hold one (no stale entries).
KEPT = {
    "infra/access.tf": "the legacy Mail Hero backup application's policy reference; a fresh account sets "
    "var.legacy_mail_hero_backup = false, so the resource has no instance there",
    "infra/scripts/infra_state.py": "the frozen legacy application's id, a reviewed constant the apply gate matches "
    "besides its address",
}
TEST_PATH = re.compile(r"(?:^|/)(?:tests?|__tests__)/|(?:^|/)test_[^/]*\.py$|_test\.py$|\.test\.[cm]?[jt]sx?$")
CONFIG = ("config/resources.toml", "config/cloud.toml")


def current_identity() -> tuple[dict[str, str], dict[str, Any]]:
    """Each current identity value → the config field that holds it."""
    values: dict[str, str] = {}

    def walk(value: object, field: str) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                walk(item, field + "." + key)
        elif isinstance(value, str) and IDENTITY.fullmatch(value):
            values[value] = field

    walk(tomllib.loads((root / CONFIG[0]).read_text()), "resources")
    profile = tomllib.loads((root / CONFIG[1]).read_text())
    values[profile["access_issuer"]] = "cloud.access_issuer"
    values[profile["workers_dev_subdomain"] + ".workers.dev"] = "cloud.workers_dev_subdomain"
    return values, profile


def synthetic(value: str) -> str:
    """A different identifier of the same shape."""
    if value.endswith(".access"):  # an Access service token's client ID
        return synthetic(value.removesuffix(".access")) + ".access"
    digest = hashlib.sha256(b"synthetic-account:" + value.encode()).hexdigest() * 2
    if "-" in value:
        return "-".join(
            digest[sum(map(len, value.split("-")[:i])) :][: len(part)] for i, part in enumerate(value.split("-"))
        )
    return digest[: len(value)]


def write_synthetic(values: dict[str, str], profile: dict[str, Any]) -> None:
    resources = (root / CONFIG[0]).read_text()
    for value in values:
        if IDENTITY.fullmatch(value):
            resources = resources.replace('"' + value + '"', '"' + synthetic(value) + '"')
    (root / CONFIG[0]).write_text(resources)
    cloud = (root / CONFIG[1]).read_text()
    cloud = cloud.replace('"' + profile["access_issuer"] + '"', '"https://synthetic-team.cloudflareaccess.com"')
    cloud = cloud.replace('"' + profile["workers_dev_subdomain"] + '"', '"synthetic-subdomain"')
    (root / CONFIG[1]).write_text(cloud)


def regenerate() -> None:
    generate.write(root, generate.generated_files(root))
    loaded = catalog.load_catalog(root)
    for relative, text in catalog.generated_files(loaded).items():
        (root / relative).write_text(text)
    (root / inventory.OUTPUT).write_text(json.dumps(inventory.expected(root), indent=2, ensure_ascii=False) + "\n")


def remaining(values: dict[str, str]) -> dict[str, list[str]]:
    found: dict[str, list[str]] = {}
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root).as_posix()
        if not path.is_file() or path.is_symlink() or relative in CONFIG or TEST_PATH.search(relative):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        fields = sorted({field for value, field in values.items() if value in text})
        if fields:
            found[relative] = fields
    return found


values, profile = current_identity()
# A new account has no legacy application (bootstrap's fresh mode records none): there the KEPT files name only the old
# account's objects, which no configuration reads, so the stale-entry check holds only where it is recorded.
legacy = tomllib.loads((root / CONFIG[0]).read_text()).get("standalone_access_app_ids", {}).get("mail-hero-backup")
write_synthetic(values, profile)
regenerate()
found = remaining(values)
problems = [
    f"{relative}: still names {', '.join(fields)}" for relative, fields in found.items() if relative not in KEPT
]
problems += [
    f"{relative}: in KEPT but names no current identity any more"
    for relative in KEPT
    if legacy and relative not in found
]
if problems:
    print(
        "After regenerating from a synthetic account, these files still hold the current identity. Generate them "
        "from config/ (tools/cloud-config/generate.py) or read config/ at run time:",
        file=sys.stderr,
    )
    print("\n".join("  " + line for line in problems), file=sys.stderr)
    raise SystemExit(1)
print(f"Account regeneration: {len(values)} identities, none left outside generation ({len(KEPT)} kept by reason)")
