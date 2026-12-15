#!/usr/bin/env python3
"""Copies each 1Password item that config/github-secrets.toml names into its GitHub secret (README.md).

.github/workflows/secrets-sync.yml runs it on main with a read-only 1Password service account. The ledger, the previous
run's artifact, says which item version and which GitHub edit time each secret had when this sync last wrote it, so a
run reads only the items that changed. A secret changed or deleted on GitHub since is put back from 1Password and fails
the run; a secret GitHub has that the file does not name fails it too and is left alone; a retired one is deleted.

Modes: `sync` (the default) writes what changed; `full` writes every secret; `check` writes nothing and says what
`sync` would do; `adopt` copies GitHub's current values (GITHUB_SECRET_<NAME>, the workflow's adopt job) into items
that do not exist yet, never replacing one. Output names secrets only; the exit code is 1 when anything failed.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import subprocess
import sys
import zipfile
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

from secrets_store import (
    REPOSITORY,
    ROOT,
    SCOPES,
    GitHub,
    Item,
    Manifest,
    OnePassword,
    Run,
    SecretsError,
    call,
    load_manifest,
    without,
)

WORKFLOW = ".github/workflows/secrets-sync.yml"
ARTIFACT = "secrets-sync-ledger"
LEDGER = "ledger.json"
MAX_LEDGER = 1024 * 1024


@dataclass(frozen=True)
class Finding:
    code: str
    name: str
    # A failing finding makes the run red; the others are only listed.
    fails: bool = True


@dataclass(frozen=True)
class Write:
    name: str
    scope: str
    item: Item
    why: str


@dataclass
class Plan:
    writes: list[Write] = field(default_factory=list)
    deletes: list[tuple[str, str]] = field(default_factory=list)
    findings: list[Finding] = field(default_factory=list)
    # Ledger entries carried over unchanged, by name.
    kept: dict[str, dict[str, str]] = field(default_factory=dict)


def other(scope: str) -> str:
    return SCOPES[1] if scope == SCOPES[0] else SCOPES[0]


def plan_secret(
    plan: Plan, manifest: Manifest, name: str, state: tuple[dict, dict, dict], *, full: bool = False
) -> None:
    """What to do with one named secret, from its items, GitHub's secrets and its ledger entry."""
    items, github, ledger = state
    scope = manifest.secrets[name]
    entry = ledger.get(name)
    if (other(scope), name) in github:
        plan.findings.append(Finding("SECRETS_SYNC_WRONG_SCOPE", name))
    found = items.get(manifest.title(name), [])
    if not found and name in manifest.optional and (scope, name) not in github:
        return
    if len(found) != 1:
        plan.findings.append(Finding("SECRETS_SYNC_MISSING_ITEM" if not found else "SECRETS_SYNC_DUPLICATE_ITEM", name))
        if entry is not None:
            plan.kept[name] = entry
        return
    item, edited = found[0], github.get((scope, name))
    if edited is None:
        if entry is not None:
            plan.findings.append(Finding("SECRETS_SYNC_DELETED_ON_GITHUB", name))
        plan.writes.append(Write(name, scope, item, "restored" if entry is not None else "created"))
    elif full or entry is None or entry.get("item") != item.id:
        plan.writes.append(Write(name, scope, item, "written"))
    elif entry.get("github") and entry["github"] != edited:
        plan.findings.append(Finding("SECRETS_SYNC_EDITED_ON_GITHUB", name))
        plan.writes.append(Write(name, scope, item, "restored"))
    elif entry.get("stamp") != item.stamp:
        plan.writes.append(Write(name, scope, item, "updated"))
    else:
        plan.kept[name] = {**entry, "github": edited}


def plan(
    manifest: Manifest,
    items: dict[str, list[Item]],
    github: dict[tuple[str, str], str],
    ledger: dict[str, dict[str, str]],
    *,
    full: bool = False,
) -> Plan:
    result = Plan()
    for name in sorted(manifest.secrets):
        plan_secret(result, manifest, name, (items, github, ledger), full=full)
    for scope, name in sorted(github):
        if name == ROOT:
            if scope != "production":
                result.findings.append(Finding("SECRETS_SYNC_WRONG_SCOPE", name))
        elif name in manifest.retired:
            result.deletes.append((name, scope))
        elif name not in manifest.secrets:
            result.findings.append(Finding("SECRETS_SYNC_UNMANAGED", name))
    for title in sorted(items):
        name = title.removeprefix(manifest.prefix)
        if title.startswith(manifest.prefix) and name not in manifest.secrets and name not in manifest.retired:
            result.findings.append(Finding("SECRETS_SYNC_UNUSED_ITEM", name, fails=False))
    return result


def apply(result: Plan, onepassword: OnePassword, github: GitHub, findings: list[Finding]) -> dict[str, dict[str, str]]:
    """Writes and deletes; answers the ledger entries of what was written (GitHub's edit time filled in after)."""
    written: dict[str, dict[str, str]] = {}
    for write in result.writes:
        try:
            github.set(write.name, write.scope, onepassword.read(write.item))
        except SecretsError as error:
            findings.append(Finding(f"SECRETS_SYNC_WRITE_FAILED_{error}", write.name))
            continue
        written[write.name] = {"item": write.item.id, "stamp": write.item.stamp, "github": ""}
    for name, scope in result.deletes:
        try:
            github.delete(name, scope)
        except SecretsError as error:
            findings.append(Finding(f"SECRETS_SYNC_DELETE_FAILED_{error}", name))
    return written


def ledger_of(document: object) -> dict[str, dict[str, str]]:
    """A ledger read back; anything else is no ledger (the next sync writes every secret)."""
    if not isinstance(document, dict) or document.get("version") != 1 or not isinstance(document.get("secrets"), dict):
        return {}
    return {
        name: entry
        for name, entry in document["secrets"].items()
        if isinstance(entry, dict) and all(isinstance(entry.get(key), str) for key in ("item", "stamp", "github"))
    }


def previous_ledger(run: Run, repository: str, environ: Mapping[str, str]) -> dict[str, dict[str, str]]:
    """The newest ledger a run of this workflow on main uploaded, through the job's own token (actions: read)."""
    if REPOSITORY.fullmatch(repository) is None:
        raise SecretsError("GITHUB_REPOSITORY_INVALID")
    env = without(environ, ROOT, "GH_TOKEN") | {"GH_TOKEN": environ.get("GITHUB_TOKEN", "")}
    root = "repos/" + repository + "/actions"
    try:
        listed = json.loads(call(run, ["gh", "api", f"{root}/artifacts?name={ARTIFACT}&per_page=20"], env=env))
        artifacts = sorted(listed["artifacts"], key=lambda artifact: str(artifact["created_at"]), reverse=True)
        for artifact in artifacts:
            origin = artifact.get("workflow_run") or {}
            if artifact.get("expired") or origin.get("head_branch") != "main":
                continue
            source = json.loads(call(run, ["gh", "api", f"{root}/runs/{int(origin['id'])}"], env=env))
            if source.get("path") != WORKFLOW or source.get("head_branch") != "main":
                continue
            archive = call(run, ["gh", "api", f"{root}/artifacts/{int(artifact['id'])}/zip"], env=env)
            with zipfile.ZipFile(io.BytesIO(archive)) as opened:
                if opened.getinfo(LEDGER).file_size > MAX_LEDGER:
                    return {}
                return ledger_of(json.loads(opened.read(LEDGER)))
    except (ValueError, KeyError, TypeError, zipfile.BadZipFile):
        raise SecretsError("LEDGER_ANSWER_INVALID") from None
    return {}


def report(findings: list[Finding], lines: list[str], summary: Path | None) -> None:
    """Names only: on stdout as annotations, and as a table in the job summary."""
    for finding in findings:
        level = "error" if finding.fails else "notice"
        print(f"::{level}::{finding.code} {finding.name}")
    for line in lines:
        print(line)
    if summary is not None:
        rows = [f"| {finding.name} | {finding.code} |" for finding in findings]
        table = ["| Secret | Finding |", "| --- | --- |", *rows] if rows else ["No findings."]
        with summary.open("a") as handle:
            handle.write("\n".join(["## Secrets sync", "", *lines, "", *table, ""]))


def adopt(manifest: Manifest, onepassword: OnePassword, environ: Mapping[str, str]) -> tuple[list[Finding], list[str]]:
    """GitHub's current values into items that do not exist yet. An existing item is never replaced."""
    items, findings, lines = onepassword.items(), [], []
    for name in sorted(manifest.secrets):
        value = environ.get("GITHUB_SECRET_" + name, "")
        if items.get(manifest.title(name)):
            lines.append(f"{name}: already in 1Password")
        elif not value and name in manifest.optional:
            lines.append(f"{name}: unset (optional)")
        elif not value:
            findings.append(Finding("SECRETS_SYNC_NOT_ON_GITHUB", name))
        else:
            try:
                onepassword.put(manifest.title(name), value, None)
            except SecretsError as error:
                findings.append(Finding(f"SECRETS_SYNC_ADOPT_FAILED_{error}", name))
                continue
            lines.append(
                f"{name}: copied into 1Password" + (" (trailing line break dropped)" if value[-1:] in "\r\n" else "")
            )
    return findings, lines


def token(onepassword: OnePassword, items: dict[str, list[Item]], manifest: Manifest) -> str:
    found = items.get(manifest.token_item, [])
    if len(found) != 1:
        raise SecretsError("SECRETS_SYNC_TOKEN_ITEM_MISSING")
    return onepassword.read(found[0])


def sync(args: argparse.Namespace, run: Run, environ: Mapping[str, str]) -> tuple[list[Finding], list[str], dict]:
    manifest = load_manifest(args.manifest)
    onepassword = OnePassword(run, manifest, environ)
    items = onepassword.items()
    github = GitHub(run, args.repository, token(onepassword, items, manifest), environ)
    ledger = {} if args.mode == "full" else previous_ledger(run, args.repository, environ)
    result = plan(manifest, items, github.secrets(), ledger, full=args.mode == "full")
    findings = list(result.findings)
    if args.mode == "check":
        lines = [f"would write {write.name} ({write.why})" for write in result.writes]
        lines += [f"would delete {name} ({scope})" for name, scope in result.deletes]
        return findings, lines, {}
    written = apply(result, onepassword, github, findings)
    try:
        after = github.secrets() if written else {}
    except SecretsError as error:
        # Unknown edit times are taken as they are next run rather than read as hand edits.
        findings.append(Finding(f"SECRETS_SYNC_RELIST_FAILED_{error}", "-"))
        after = {}
    entries = dict(result.kept)
    for name, entry in written.items():
        entries[name] = {**entry, "github": after.get((manifest.secrets[name], name), "")}
    lines = [f"{write.name}: {write.why}" for write in result.writes if write.name in written]
    lines += [f"{name}: deleted ({scope})" for name, scope in result.deletes]
    return findings, lines, {"version": 1, "secrets": dict(sorted(entries.items()))}


def main(argv: list[str] | None = None, *, run: Run = subprocess.run, environ: Mapping[str, str] | None = None) -> int:
    environ = os.environ if environ is None else environ
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("--mode", choices=("sync", "full", "check", "adopt"), default="sync")
    parser.add_argument("--repository", default=environ.get("GITHUB_REPOSITORY", ""))
    parser.add_argument("--manifest", type=Path, default=None)
    parser.add_argument("--ledger-out", type=Path, help="where to write the ledger for the next run")
    args = parser.parse_args(argv)
    args.manifest = args.manifest or Path(__file__).resolve().parents[2] / "config" / "github-secrets.toml"
    summary = Path(environ["GITHUB_STEP_SUMMARY"]) if environ.get("GITHUB_STEP_SUMMARY") else None
    try:
        if args.mode == "adopt":
            manifest = load_manifest(args.manifest)
            findings, lines = adopt(manifest, OnePassword(run, manifest, environ), environ)
            ledger: dict = {}
        else:
            findings, lines, ledger = sync(args, run, environ)
    except SecretsError as error:
        report([Finding(str(error), "-")], [], summary)
        return 1
    if ledger and args.ledger_out is not None:
        args.ledger_out.parent.mkdir(parents=True, exist_ok=True)
        args.ledger_out.write_text(json.dumps(ledger, indent=1, sort_keys=True) + "\n")
    report(findings, lines, summary)
    return 1 if any(finding.fails for finding in findings) else 0


if __name__ == "__main__":
    sys.exit(main())
