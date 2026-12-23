"""Restore the code backup (tools/code-backup/README.md) as bare mirrors, with nothing but Python 3.10+ and git.

A copy of this file sits in every backup folder, so it travels with the data. Download the namespace from the Dropbox
App folder (`namespaces/code-copies/`, keeping its folders), then run

    python3 restore.py <download folder> <manifest key> <target folder>

with the newest `backups/<month>/<time>/manifest.json` as the key. For each repository the manifest names it builds
`<target>/<name>.git`: each bundle's parts are checked by size and SHA-256 and joined, the bundles are fetched in order
(the week's full bundle, then the day's incremental one), every ref is set exactly as the manifest records it, and
`git fsck` checks the result. Release assets and the exported GitHub metadata are checked the same way and copied to
`<target>/releases/` and `<target>/<name>.github.json.gz`. Nothing is written into an existing target, and a failure
is one fixed code (RestoreError), never a ref name or file content.

The daily backup job imports this module to drill each backup it uploads, reading the objects back from Storage.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable, Mapping
from pathlib import Path

FORMAT = "code-backup-v1"
# A part is at most this large (the job writes 16 MiB parts; Storage takes objects up to 32 MiB).
MAX_PART_BYTES = 32 << 20
MAX_MANIFEST_BYTES = 8 << 20
MAX_METADATA_BYTES = 64 << 20
MAX_ASSET_BYTES = 32 << 20
KEY = re.compile(r"[A-Za-z0-9_.-][A-Za-z0-9_./-]{0,1023}")
NAME = re.compile(r"[a-z][a-z0-9-]{0,31}")
SHA256 = re.compile(r"[0-9a-f]{64}")
OBJECT_ID = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
# Characters git never allows in a ref name (git-check-ref-format), besides control characters.
REF_FORBIDDEN = frozenset(" ~^:?*[\\\x7f")

# Every code a restore can fail with (the backup job declares the same ones for its drill).
CODES: dict[str, str] = {
    "manifest_invalid": "the manifest is not the documented code-backup-v1 shape",
    "part_missing": "a part, an asset or a metadata file the manifest names cannot be read",
    "part_mismatch": "a part, an asset or a metadata file differs from the size or SHA-256 the manifest records",
    "bundle_mismatch": "a joined bundle differs from the size or SHA-256 the manifest records",
    "bundle_invalid": "git refuses a bundle (bad header, or a prerequisite missing from the earlier bundle)",
    "ref_object_missing": "a ref the manifest records points to an object no bundle holds",
    "refs_mismatch": "the restored refs differ from the ones the manifest records",
    "fsck_failed": "git fsck finds a broken or missing object in the restored repository",
    "target_exists": "the restore target is already there",
    "git_failed": "a git command failed",
}

# Fixed non-sensitive fsck failure classes, safe to log (never ref names, SHAs, paths or raw git text).
FSCK_DETAILS: frozenset[str] = frozenset(
    {"signal", "missing_object", "broken_link", "corrupt_object", "bad_ref", "bad_header", "fatal", "unknown"}
)

Reader = Callable[[str, int], bytes]


class RestoreError(Exception):
    """A failure with one of CODES, safe to log."""

    def __init__(self, code: str, *, detail: str | None = None, exit_code: int | None = None) -> None:
        if code not in CODES:
            raise ValueError("undeclared restore code: " + code)
        if detail is not None and detail not in FSCK_DETAILS:
            raise ValueError("undeclared restore detail: " + detail)
        super().__init__(code)
        self.code = code
        self.detail = detail
        self.exit_code = exit_code


def classify_fsck(stdout: str, stderr: str, returncode: int) -> str:
    """Classify git fsck failure into a fixed non-sensitive token without retaining refs, SHAs or paths."""
    if returncode < 0:
        return "signal"
    text = f"{stdout}\n{stderr}".lower()
    if "broken link" in text:
        return "broken_link"
    if "missing " in text:
        return "missing_object"
    if any(token in text for token in ("corrupt ", "hash mismatch", "invalid sha1", "inflate", "bad object")):
        return "corrupt_object"
    if any(
        token in text for token in ("badref", "invalid ref", "badhead", "bad head", "symlinkref", "dangling symref")
    ):
        return "bad_ref"
    if any(
        token in text
        for token in (
            "baddate",
            "badname",
            "bademail",
            "badtimezone",
            "badtree",
            "badtag",
            "badparent",
            "badauthor",
            "badcommitter",
            "error in ",
        )
    ):
        return "bad_header"
    if "fatal:" in text:
        return "fatal"
    return "unknown"


def folder_reader(root: Path) -> Reader:
    """Objects from a downloaded folder that keeps the keys' layout."""

    def read(key: str, limit: int) -> bytes:
        if KEY.fullmatch(key) is None or any(part in ("", ".", "..") for part in key.split("/")):
            raise RestoreError("manifest_invalid")
        try:
            with (root / key).open("rb") as handle:
                data = handle.read(limit + 1)
        except OSError:
            raise RestoreError("part_missing") from None
        if len(data) > limit:
            raise RestoreError("part_mismatch")
        return data

    return read


def git(*args: str, cwd: Path | None = None, data: bytes | None = None, code: str = "git_failed") -> str:
    """One git command with no user or system configuration; its output is returned, never printed."""
    environment = {
        **os.environ,
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "LC_ALL": "C",
    }
    result = subprocess.run(
        ["git", "-c", "gc.auto=0", "-c", "maintenance.auto=false", *args],
        cwd=cwd,
        input=data,
        capture_output=True,
        env=environment,
        check=False,
        timeout=1800,
    )
    if result.returncode != 0:
        if code == "fsck_failed":
            detail = classify_fsck(
                result.stdout.decode("utf-8", "replace"),
                result.stderr.decode("utf-8", "replace"),
                result.returncode,
            )
            raise RestoreError(code, detail=detail, exit_code=result.returncode)
        raise RestoreError(code)
    return result.stdout.decode("utf-8", "replace")


def valid_ref(ref: object) -> bool:
    """A full ref name git accepts (git-check-ref-format), at most 1,000 characters."""
    return (
        isinstance(ref, str)
        and ref.startswith("refs/")
        and len(ref) <= 1000
        and not any(char in REF_FORBIDDEN or ord(char) < 32 for char in ref)
        and ".." not in ref
        and "@{" not in ref
        and "//" not in ref
        and not ref.endswith(("/", ".", ".lock"))
        and not any(part.startswith(".") for part in ref.split("/"))
    )


def _file(value: object) -> dict:
    if (
        not isinstance(value, dict)
        or not isinstance(value.get("key"), str)
        or KEY.fullmatch(value["key"]) is None
        or not isinstance(value.get("bytes"), int)
        or isinstance(value["bytes"], bool)
        or value["bytes"] <= 0
        or not isinstance(value.get("sha256"), str)
        or SHA256.fullmatch(value["sha256"]) is None
    ):
        raise RestoreError("manifest_invalid")
    return value


def _bundle(value: object) -> dict:
    if not isinstance(value, dict) or value.get("kind") not in ("full", "incremental"):
        raise RestoreError("manifest_invalid")
    parts = value.get("parts")
    if not isinstance(parts, list) or not parts:
        raise RestoreError("manifest_invalid")
    for part in parts:
        if _file(part)["bytes"] > MAX_PART_BYTES:
            raise RestoreError("manifest_invalid")
    whole = value.get("bytes")
    if (
        not isinstance(whole, int)
        or whole != sum(part["bytes"] for part in parts)
        or not isinstance(value.get("sha256"), str)
        or SHA256.fullmatch(value["sha256"]) is None
    ):
        raise RestoreError("manifest_invalid")
    return value


def _repository(value: object) -> dict:
    if not isinstance(value, dict) or not isinstance(value.get("name"), str) or NAME.fullmatch(value["name"]) is None:
        raise RestoreError("manifest_invalid")
    refs = value.get("refs")
    if not isinstance(refs, dict) or not refs:
        raise RestoreError("manifest_invalid")
    for ref, target in refs.items():
        if not valid_ref(ref) or not isinstance(target, str) or not OBJECT_ID.fullmatch(target):
            raise RestoreError("manifest_invalid")
    head = value.get("head")
    if head is not None and not valid_ref(head):
        raise RestoreError("manifest_invalid")
    bundles = value.get("bundles")
    if not isinstance(bundles, list) or not bundles or len(bundles) > 2:
        raise RestoreError("manifest_invalid")
    for index, bundle in enumerate(bundles):
        if _bundle(bundle)["kind"] != ("full" if index == 0 else "incremental"):
            raise RestoreError("manifest_invalid")
    if value.get("metadata") is not None:
        _file(value["metadata"])
    return value


def parse_manifest(data: bytes) -> dict:
    """A manifest checked against the documented shape (README "The manifest")."""
    try:
        manifest = json.loads(data)
    except ValueError:
        raise RestoreError("manifest_invalid") from None
    if not isinstance(manifest, dict) or manifest.get("format") != FORMAT:
        raise RestoreError("manifest_invalid")
    repositories = manifest.get("repositories")
    if not isinstance(repositories, list) or not repositories:
        raise RestoreError("manifest_invalid")
    names = [_repository(entry)["name"] for entry in repositories]
    if len(set(names)) != len(names):
        raise RestoreError("manifest_invalid")
    assets = manifest.get("assets", [])
    if not isinstance(assets, list):
        raise RestoreError("manifest_invalid")
    for asset in assets:
        _file(asset)
        if not all(isinstance(asset.get(field), str) and asset[field] for field in ("repository", "tag", "name")):
            raise RestoreError("manifest_invalid")
    return manifest


def checked(read: Reader, entry: Mapping[str, object], limit: int) -> bytes:
    """One object the manifest names, checked by size and SHA-256."""
    key, size, digest = str(entry["key"]), int(str(entry["bytes"])), str(entry["sha256"])
    if size > limit:
        raise RestoreError("part_mismatch")
    data = read(key, limit)
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        raise RestoreError("part_mismatch")
    return data


def join_bundle(read: Reader, bundle: Mapping[str, object], path: Path) -> None:
    """A bundle's parts, each checked, joined into `path`; the whole is checked again."""
    whole = hashlib.sha256()
    size = 0
    with path.open("wb") as handle:
        for part in bundle["parts"]:  # type: ignore[attr-defined]
            data = checked(read, part, MAX_PART_BYTES)
            whole.update(data)
            size += len(data)
            handle.write(data)
    if size != bundle["bytes"] or whole.hexdigest() != bundle["sha256"]:
        raise RestoreError("bundle_mismatch")


def restored_refs(repository: Path) -> dict[str, str]:
    lines = git("for-each-ref", "--format=%(objectname) %(refname)", cwd=repository).splitlines()
    return {ref: target for target, ref in (line.split(" ", 1) for line in lines if line)}


def restore_repository(read: Reader, entry: Mapping[str, object], target: Path, work: Path) -> dict[str, int]:
    """One repository as a bare mirror at `target`, its refs exactly the manifest's."""
    if target.exists():
        raise RestoreError("target_exists")
    git("init", "--quiet", "--bare", str(target))
    bundles: list[Mapping[str, object]] = entry["bundles"]  # type: ignore[assignment]
    for index, bundle in enumerate(bundles):
        path = work / f"{entry['name']}-{index}.bundle"
        join_bundle(read, bundle, path)
        git("bundle", "verify", "--quiet", str(path), cwd=target, code="bundle_invalid")
        git(
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            str(path),
            f"+refs/*:refs/restore/{index}/*",
            cwd=target,
            code="bundle_invalid",
        )
        path.unlink()
    refs: dict[str, str] = entry["refs"]  # type: ignore[assignment]
    # The bundles' own refs only carried objects: the manifest's refs are the repository's refs.
    temporary = restored_refs(target)
    commands = "".join(f"delete {ref}\n" for ref in temporary)
    commands += "".join(f"create {ref} {target_id}\n" for ref, target_id in sorted(refs.items()))
    git("update-ref", "--stdin", cwd=target, data=commands.encode(), code="ref_object_missing")
    head = entry.get("head")
    if isinstance(head, str) and head in refs:
        git("symbolic-ref", "HEAD", head, cwd=target)
    if restored_refs(target) != refs:
        raise RestoreError("refs_mismatch")
    git("fsck", "--no-dangling", "--no-progress", cwd=target, code="fsck_failed")
    objects = git("count-objects", "-v", cwd=target)
    counts = dict(line.split(": ", 1) for line in objects.splitlines() if ": " in line)
    return {
        "refs": len(refs),
        "objects": int(counts.get("count", "0")) + int(counts.get("in-pack", "0")),
        "bundles": len(bundles),
    }


def _safe(name: str) -> str:
    """One path segment of a release tag or asset name, never leaving its folder."""
    cleaned = "".join(char if char.isprintable() and char not in "/\\\0" else "_" for char in name)
    return "_" if cleaned in ("", ".", "..") else cleaned


def restore(
    read: Reader,
    manifest_key: str,
    target: Path,
    *,
    assets: bool = True,
) -> dict[str, int]:
    """Every repository of the manifest into `target` (a new folder), with its metadata and, when asked, the assets."""
    manifest = parse_manifest(read(manifest_key, MAX_MANIFEST_BYTES))
    if target.exists():
        raise RestoreError("target_exists")
    target.mkdir(parents=True)
    counts = {"repositories": 0, "refs": 0, "objects": 0, "bundles": 0, "metadata": 0, "assets": 0}
    with tempfile.TemporaryDirectory(prefix="code-restore-") as scratch:
        for entry in manifest["repositories"]:
            name = entry["name"]
            restored = restore_repository(read, entry, target / f"{name}.git", Path(scratch))
            counts["repositories"] += 1
            for field in ("refs", "objects", "bundles"):
                counts[field] += restored[field]
            if entry.get("metadata") is not None:
                data = checked(read, entry["metadata"], MAX_METADATA_BYTES)
                (target / f"{name}.github.json.gz").write_bytes(data)
                counts["metadata"] += 1
    if assets:
        for asset in manifest.get("assets", []):
            data = checked(read, asset, MAX_ASSET_BYTES)
            folder = target / "releases" / _safe(asset["repository"]) / _safe(asset["tag"])
            folder.mkdir(parents=True, exist_ok=True)
            (folder / _safe(asset["name"])).write_bytes(data)
            counts["assets"] += 1
    return counts


def main(argv: list[str]) -> int:
    if len(argv) != 4:
        print("usage: restore.py <download folder> <manifest key> <target folder>", file=sys.stderr)
        return 2
    folder, manifest_key, target = Path(argv[1]), argv[2], Path(argv[3])
    if shutil.which("git") is None:
        print("restore.py needs git on PATH", file=sys.stderr)
        return 2
    try:
        counts = restore(folder_reader(folder), manifest_key, target)
    except RestoreError as error:
        payload: dict[str, object] = {"event": "failed", "code": error.code}
        if error.detail is not None:
            payload["detail"] = error.detail
        if error.exit_code is not None:
            payload["exit_code"] = error.exit_code
        print(json.dumps(payload), file=sys.stderr)
        return 1
    print(json.dumps({"event": "restored", **counts}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
