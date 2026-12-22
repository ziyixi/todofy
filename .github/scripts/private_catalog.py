"""Generate a private catalogue from the selected private revision, without public output.

The parent then adds each entry's domain (tools/service-catalog/completeness.py `private_domains`: its app.toml's), the
private applications' capability reports (`private_capabilities`), from their app.toml `[platform]` and the catalogue's
entries, which Home's `capability_unreported` follows, their places in the shared app switcher (`private_switcher`, from
`[platform.switcher]`), from which Home makes the private rows every owner page's switcher lists, and each entry's
app directory (`private_fix_roots`), which Home gives the ops round as the root of a code change's scope, and each
such directory split around the private ops policy's guarded paths (tools/service-catalog/fix_splits.py), which Home
serves as the paths a code change may name and Home still approve itself, and which app each private caller of the
Model Router is (tools/service-catalog/model_callers.py), which the Router's page names it by, and the private apps'
scheduled jobs (tools/service-catalog/private_jobs.py), which Home lists with the public ones.

The revision is the selected parent's exact gitlink (`--source gitlink`, the default), the newest released private
source on the parent's history (`--source released`, see private_source.py), or an exact `--revision` a repair
restores from its receipt.
"""

import argparse
import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

import private_source

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools/service-catalog"))
import completeness
import fix_splits
import model_callers
import private_jobs

SOURCE_ERROR = "PRIVATE_CATALOG_SOURCE_INVALID"
GENERATION_ERROR = "PRIVATE_CATALOG_GENERATION_FAILED"
SHA = re.compile(r"[0-9a-f]{40}")
HEX64 = re.compile(r"[0-9a-f]{64}")
SOURCES = ("gitlink", "released")


def git(root: str | Path, *arguments: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(root), *arguments],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        raise ValueError(SOURCE_ERROR)
    return result.stdout.strip()


def revision(root: str | Path) -> str:
    entry = git(root, "ls-tree", "HEAD", "private")
    match = re.fullmatch(r"160000 commit ([0-9a-f]{40})\tprivate", entry)
    if match is None:
        raise ValueError(SOURCE_ERROR)
    return match[1]


def selected(
    root: str | Path,
    source: str = "gitlink",
    source_sha: str = "",
    exact: str = "",
    *,
    api: private_source.Api | None = None,
    repository: str | None = None,
) -> str:
    """The private revision to generate from. A non-empty `source_sha` must be the checked source's HEAD; an `exact`
    revision (a repair's recorded one) wins over `source`."""
    if (
        source not in SOURCES
        or (source_sha and not SHA.fullmatch(source_sha))
        or (exact and not SHA.fullmatch(exact))
        or (source == "released" and not source_sha)
    ):
        raise ValueError(SOURCE_ERROR)
    if source_sha and git(root, "rev-parse", "HEAD") != source_sha:
        raise ValueError(SOURCE_ERROR)
    if exact:
        return exact
    if source == "gitlink":
        return revision(root)
    api = api or private_source.GitHub(os.environ.get("GH_TOKEN", ""))
    repository = repository if repository is not None else os.environ.get("GITHUB_REPOSITORY", "")
    return private_source.released(api, repository, source_sha)[0]


def generate(root: str | Path, output: str | Path, expected: str | None = None) -> None:
    """Run the checked private revision's catalogue entry; that revision must be `expected`, by default the gitlink."""
    root, output = Path(root).resolve(), Path(output).resolve()
    if expected is not None and not SHA.fullmatch(expected):
        raise ValueError(SOURCE_ERROR)
    if git(root / "private", "rev-parse", "HEAD") != (expected or revision(root)):
        raise ValueError(SOURCE_ERROR)
    if output.exists():
        raise ValueError(GENERATION_ERROR)
    try:
        result = subprocess.run(
            [
                sys.executable,
                str(root / "private/ci/release.py"),
                "--operation",
                "catalog",
                "--output",
                str(output),
            ],
            cwd=root,
            capture_output=True,
            check=False,
        )
        if result.returncode or not output.is_file() or (output.stat().st_mode & 0o777) != 0o600:
            raise ValueError(GENERATION_ERROR)
        add_capabilities(root / "private", output)
    except Exception:  # noqa: BLE001  # any failure maps to one code, so no private output leaks
        output.unlink(missing_ok=True)
        raise ValueError(GENERATION_ERROR) from None


def _salted_endpoint_keys(salt: Path, entries: list[dict]) -> dict[str, str]:
    """Compute salted 64-hex HMAC keys for enabled `/healthz` probes (matches `private/ci/obfuscation.py`)."""
    salt_hex = salt.read_text(encoding="utf-8").strip().lower()
    if not HEX64.fullmatch(salt_hex):
        raise ValueError(GENERATION_ERROR)
    key = bytes.fromhex(salt_hex)
    urls: set[str] = set()
    for entry in entries:
        status = entry.get("status") if isinstance(entry, dict) else None
        if not isinstance(status, dict) or status.get("type") != "public_http" or status.get("enabled") is not True:
            continue
        raw_url = status.get("url")
        if not isinstance(raw_url, str):
            continue
        parts = urllib.parse.urlsplit(raw_url)
        if (
            parts.scheme == "https"
            and parts.hostname
            and parts.netloc == parts.hostname
            and parts.path in ("/healthz", "/healthz/ops")
            and not parts.query
            and not parts.fragment
        ):
            urls.add(f"https://{parts.hostname}/healthz")
    return {url: hmac.new(key, f"endpoint:{url}".encode(), hashlib.sha256).hexdigest() for url in sorted(urls)}


def _private_obfuscation_maps(private_root: Path, entries: list[dict]) -> dict[str, object]:
    """Ask the checked private obfuscation module (when present) for salted release-unit, workflow and endpoint maps."""
    module = private_root / "ci" / "obfuscation.py"
    salt = private_root / "ci" / "obfuscation_salt.hex"
    if not module.is_file() or not salt.is_file():
        return {}
    result = subprocess.run(
        [sys.executable, str(module), "catalog", "--parent", str(private_root.parent)],
        cwd=private_root.parent,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise ValueError(GENERATION_ERROR)
    parsed = json.loads(result.stdout)
    if not isinstance(parsed, dict):
        raise TypeError(GENERATION_ERROR)
    entry_ids = {entry.get("id") for entry in entries if isinstance(entry, dict)}
    out: dict[str, object] = {}
    units = parsed.get("release_units")
    if isinstance(units, list):
        filtered = [row for row in units if isinstance(row, dict) and row.get("entry") in entry_ids]
        if filtered:
            out["release_units"] = filtered
    workflows = parsed.get("workflows")
    if isinstance(workflows, list) and workflows:
        out["workflows"] = workflows
    endpoint_keys = _salted_endpoint_keys(salt, entries)
    if endpoint_keys:
        out["endpoint_keys"] = endpoint_keys
    return out


def add_capabilities(private_root: Path, output: Path) -> None:
    """Adds each entry's domain, the private applications' capability reports, their places in the shared app switcher,
    their entries' app directories, those directories' splits, their callers of the Model Router, their scheduled jobs
    and salted release and workflow maps to the written catalogue, when it has any (a new 0600 file replaces it; nothing
    is printed)."""
    value = json.loads(output.read_text(encoding="utf-8"))
    entries = value.get("registry", {}).get("entries") if isinstance(value, dict) else None
    if not isinstance(entries, list):
        return
    domains = completeness.private_domains(private_root, entries)
    for entry in entries:
        entry["domain"] = domains[entry["id"]]
    roots = completeness.private_fix_roots(private_root, entries)
    added = {
        "capabilities": completeness.private_capabilities(private_root, entries),
        "switcher": completeness.private_switcher(private_root, entries),
        "fix_roots": roots,
        "fix_splits": fix_splits.private_fix_splits(private_root, roots),
        "callers": model_callers.private_callers(private_root, entries),
        "jobs": private_jobs.private_jobs(private_root, entries),
        **_private_obfuscation_maps(private_root, entries),
    }
    added = {key: rows for key, rows in added.items() if rows}
    if not entries and not added:
        return
    staged = output.with_name(output.name + ".capabilities")
    descriptor = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump({**value, **added}, handle, ensure_ascii=False, separators=(",", ":"))
        os.replace(staged, output)
    finally:
        staged.unlink(missing_ok=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("revision", "generate"))
    parser.add_argument("--source-root", required=True)
    parser.add_argument("--output")
    # Only for revision: which private revision the catalogue comes from.
    parser.add_argument("--source", default="gitlink")
    parser.add_argument("--source-sha", default="")
    # revision: a repair's recorded revision; generate: the revision the private checkout must be.
    parser.add_argument("--revision", default="")
    args = parser.parse_args()
    if args.operation == "revision":
        if args.output:
            raise ValueError(SOURCE_ERROR)
        print("revision=" + selected(args.source_root, args.source, args.source_sha, args.revision))
    else:
        if not args.output:
            raise ValueError(GENERATION_ERROR)
        if args.source != "gitlink" or args.source_sha:
            raise ValueError(SOURCE_ERROR)
        generate(args.source_root, args.output, args.revision or None)


def exit_code(error: BaseException) -> str:
    """The fixed code a failure exits with; anything unexpected is a generation failure."""
    code = str(error)
    if isinstance(error, ValueError) and code in {SOURCE_ERROR, GENERATION_ERROR}:
        return code
    if isinstance(error, private_source.Refused) and code in private_source.CODES:
        return code
    return GENERATION_ERROR


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # noqa: BLE001  # any failure maps to an exit code without private output
        sys.exit(exit_code(error))
