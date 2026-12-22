"""`code-backup`: both code repositories, off GitHub, once a day (tools/code-backup/README.md).

The workflow `.github/workflows/code-backup.yml` runs it. For each repository (this one, and the private one its
`.gitmodules` names) it makes a mirror clone, then writes into Storage's namespace `code-copies` (Dropbox):

- a full `git bundle` of every ref (branches, tags, pull request heads, orphan branches such as `published`) when the
  newest full one is older than FULL_AGE, else an incremental bundle of what is new since that full one, or nothing
  when no ref moved; bundles go up in PART_BYTES parts;
- for this repository, its GitHub records (pull requests, issues, comments, releases, labels, milestones,
  environments and rulesets) as gzip JSON, and each release asset not stored yet;
- a copy of restore.py, then `backups/<month>/<time>/manifest.json` alone and last: the refs as they are now and the
  bundles, metadata and assets that rebuild them. A run without its manifest is incomplete.

Then it drills that manifest: restore.py rebuilds every repository from the objects read back from Storage and checks
the refs and `git fsck`; a passed drill writes `drills/<year>/<time>.json`. Storage reports `code_backup_age_hours`,
`code_drill_age_hours` and their stale warnings from those two commits (storage/docs/code-backup.md).

CODE_BACKUP_MODE=dry-run (every run but a scheduled or dispatched one on main) writes the same objects into a local
folder and drills from there, with no Storage key. Logs carry counts and fixed codes only: never a ref name, a
commit, a key or a URL. A repository that cannot be read keeps its previous entry in the manifest and fails the run
once the manifest is written, so the other one is still backed up. So does one whose upload Storage refuses: each step
sends what it queued before its entry is taken, so a manifest never names an object that was not stored.
"""

from __future__ import annotations

import base64
import datetime as dt
import gzip
import hashlib
import hmac
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

sys.path.insert(0, str(Path(__file__).resolve().parent))

import github_export
import restore as restore_tool
from jobkit import JobError, StorageObjects, declare_codes, emit, run, secret

JOB = "code-backup"
FORMAT = restore_tool.FORMAT
DRILL_FORMAT = "code-drill-v1"
PART_BYTES = 16 << 20
# A new full bundle once the newest is older than this: weekly, with room for a late scheduled run.
FULL_AGE = dt.timedelta(days=6, hours=12)
INFO = b"todofy storage code-backup v1"
REPORT_KEY = re.compile(r"[0-9a-fA-F]{64}")
MANIFEST = re.compile(r"backups/\d{4}-\d{2}/(\d{4}-\d{2}-\d{2}T\d{6}Z)/manifest\.json")
STAMP = "%Y-%m-%dT%H%M%SZ"
# GitHub's test merge of an open pull request: recomputed by GitHub, never anyone's work.
SYNTHETIC_REF = re.compile(r"refs/pull/\d+/merge")
# GitHub's published Ed25519 host key (api.github.com/meta), as .github/actions/private-checkout pins it.
KNOWN_HOSTS = """\
github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
"""

declare_codes(
    {
        "mode_invalid": "CODE_BACKUP_MODE is neither upload nor dry-run",
        "report_key_invalid": "the Fleet report key is not 64 hex digits",
        "repository_invalid": "GITHUB_REPOSITORY or the private submodule's URL is not a GitHub repository",
        "mirror_failed": "a repository could not be cloned",
        "refs_empty": "a mirror clone has no refs",
        "bundle_failed": "git could not write a bundle",
        "object_conflict": "a dry run's folder already holds other bytes under a key",
        "git_failed": "a git command failed",
        **{"drill_" + code: "the restore drill: " + meaning for code, meaning in restore_tool.CODES.items()},
    }
)


class Store(Protocol):
    """Storage's create-only object routes (jobkit StorageObjects) or a dry run's folder (LocalStore)."""

    def put(self, key: str, data: bytes, *, alone: bool = False) -> None: ...
    def flush(self) -> None: ...
    def keys(self, prefix: str) -> list[str]: ...
    def read(self, key: str, limit: int) -> bytes: ...


class LocalStore:
    """A dry run's Storage: the same keys as files under one folder, create-only like Storage."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.objects = 0
        self.bytes = 0

    def put(self, key: str, data: bytes, *, alone: bool = False) -> None:
        path = self.root / key
        if path.exists():
            if path.read_bytes() != data:
                raise JobError("object_conflict")
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        self.objects += 1
        self.bytes += len(data)

    def flush(self) -> None:
        return None

    def keys(self, prefix: str) -> list[str]:
        if not self.root.exists():
            return []
        found = (path.relative_to(self.root).as_posix() for path in self.root.rglob("*") if path.is_file())
        return sorted(key for key in found if key.startswith(prefix))

    def read(self, key: str, limit: int) -> bytes:
        return restore_tool.folder_reader(self.root)(key, limit)


def storage_key(report_key: str) -> str:
    """HKDF-SHA256 (RFC 5869, empty salt) of the hex Fleet report key, as a Storage application key: Storage's deploy
    derives the same one (storage/deploy/deploy-vars.mjs)."""
    if REPORT_KEY.fullmatch(report_key) is None:
        raise JobError("report_key_invalid")
    prk = hmac.new(b"\0" * 32, bytes.fromhex(report_key), hashlib.sha256).digest()
    okm = hmac.new(prk, INFO + b"\x01", hashlib.sha256).digest()
    return "sto_" + base64.urlsafe_b64encode(okm).decode().rstrip("=")


@dataclass(frozen=True)
class Repository:
    """One repository: its label in keys and logs, its clone URL, and its API name when its records are exported."""

    name: str
    url: str
    api: str | None = None


def repositories(environ: Mapping[str, str], root: Path) -> list[Repository]:
    """This repository (anonymous HTTPS with the workflow token) and the private one `.gitmodules` names (SSH)."""
    repository = environ.get("GITHUB_REPOSITORY", "")
    if re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9._-]+", repository) is None:
        raise JobError("repository_invalid")
    server = environ.get("GITHUB_SERVER_URL", "https://github.com").rstrip("/")
    found = [Repository(repository.split("/")[1].lower(), f"{server}/{repository}.git", repository)]
    private = environ.get("CODE_BACKUP_PRIVATE_URL") or _submodule_url(root)
    if private:
        match = re.fullmatch(r"https://github\.com/([A-Za-z0-9-]+/[A-Za-z0-9._-]+?)(?:\.git)?", private)
        if match is None and not private.startswith(("/", "file://")):
            raise JobError("repository_invalid")
        found.append(Repository("private", f"git@github.com:{match.group(1)}.git" if match else private))
    return found


def _submodule_url(root: Path) -> str:
    result = subprocess.run(
        ["git", "config", "-f", str(root / ".gitmodules"), "--get", "submodule.private.url"],
        capture_output=True,
        check=False,
    )
    return result.stdout.decode().strip() if result.returncode == 0 else ""


class Git:
    """git with no user or system configuration and its output kept from the log; credentials only in its env."""

    def __init__(self, environment: Mapping[str, str]) -> None:
        self.environment = {
            **os.environ,
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "LC_ALL": "C",
            **environment,
        }

    def __call__(self, *args: str, cwd: Path | None = None, data: bytes | None = None, code: str = "git_failed") -> str:
        result = subprocess.run(
            ["git", *args], cwd=cwd, input=data, capture_output=True, env=self.environment, check=False, timeout=1800
        )
        if result.returncode != 0:
            raise JobError(code)
        return result.stdout.decode("utf-8", "replace")


@contextmanager
def credentials(environ: Mapping[str, str], work: Path) -> Iterator[dict[str, Git]]:
    """A Git per kind of URL: HTTPS with the workflow token as Actions' checkout sends it, SSH with the deploy key.
    The key lives only in a 0700 folder this removes however the run ends."""
    folder = Path(tempfile.mkdtemp(prefix="code-backup-key-", dir=work))
    try:
        https: dict[str, str] = {}
        token = environ.get("GITHUB_TOKEN", "")
        if token:
            basic = base64.b64encode(b"x-access-token:" + token.encode()).decode()
            https = {
                "GIT_CONFIG_COUNT": "1",
                "GIT_CONFIG_KEY_0": "http.https://github.com/.extraheader",
                "GIT_CONFIG_VALUE_0": "AUTHORIZATION: basic " + basic,
            }
        ssh: dict[str, str] = {}
        key = environ.get("CODE_BACKUP_SSH_KEY", "").replace("\r", "")
        if key:
            (folder / "key").write_text(key.rstrip("\n") + "\n")
            (folder / "key").chmod(0o600)
            (folder / "known_hosts").write_text(KNOWN_HOSTS)
            ssh = {
                "GIT_SSH_COMMAND": (
                    f"ssh -F /dev/null -i {folder / 'key'} -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes"
                    f" -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null"
                    f" -o UserKnownHostsFile={folder / 'known_hosts'} -o LogLevel=ERROR"
                )
            }
        yield {"https": Git(https), "ssh": Git(ssh), "local": Git({})}
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def git_for(repository: Repository, gits: Mapping[str, Git]) -> Git:
    if repository.url.startswith("https://"):
        return gits["https"]
    return gits["ssh"] if repository.url.startswith("git@") else gits["local"]


def mirror(git: Git, repository: Repository, work: Path, *, sleep: Callable[[float], None] = time.sleep) -> Path:
    """A fresh mirror clone (every ref GitHub serves), tried three times."""
    path = work / f"{repository.name}.git"
    for attempt in range(3):
        shutil.rmtree(path, ignore_errors=True)
        try:
            git("clone", "--quiet", "--mirror", "--no-hardlinks", repository.url, str(path), code="mirror_failed")
            return path
        except JobError:
            if attempt == 2:
                raise
            sleep(10 * (attempt + 1))
    raise JobError("mirror_failed")


def current_refs(git: Git, path: Path) -> tuple[dict[str, str], str | None]:
    """Every ref but GitHub's synthetic test merges, and the ref HEAD names."""
    lines = git("for-each-ref", "--format=%(objectname) %(refname)", cwd=path).splitlines()
    listed = {ref: target for target, ref in (line.split(" ", 1) for line in lines if line)}
    refs = {ref: target for ref, target in listed.items() if SYNTHETIC_REF.fullmatch(ref) is None}
    unusual = [ref for ref in refs if not restore_tool.valid_ref(ref)]
    if unusual:
        # A name restore.py would refuse: left out, and counted so the run's log shows it.
        emit("refs_skipped", job=JOB, count=len(unusual))
        refs = {ref: target for ref, target in refs.items() if ref not in unusual}
    if not refs:
        raise JobError("refs_empty")
    try:
        head: str | None = git("symbolic-ref", "--quiet", "HEAD", cwd=path).strip() or None
    except JobError:
        head = None
    return refs, head if head in refs else None


def stamp(value: dt.datetime) -> str:
    return value.astimezone(dt.UTC).strftime(STAMP)


def iso(value: dt.datetime) -> str:
    return value.astimezone(dt.UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_time(value: object) -> dt.datetime | None:
    try:
        # Not redundant: fromisoformat alone refuses a date-only value such as "2024-01-02Z".
        return dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))  # noqa: FURB162  # see above
    except ValueError:
        return None


def latest_manifest(store: Store, now: dt.datetime) -> tuple[str, dict] | None:
    """The newest committed manifest of this month or the last one, or None (a full backup follows)."""
    first = now.astimezone(dt.UTC).replace(day=1)
    for month in (first, first - dt.timedelta(days=1)):
        keys = [key for key in store.keys(f"backups/{month:%Y-%m}/") if MANIFEST.fullmatch(key)]
        if keys:
            # One month's keys differ only in their time, which sorts as text.
            key = max(keys)
            try:
                return key, restore_tool.parse_manifest(store.read(key, restore_tool.MAX_MANIFEST_BYTES))
            except (JobError, restore_tool.RestoreError):
                emit("previous_manifest_unreadable", job=JOB)
                return None
    return None


def write_bundle(git: Git, path: Path, lines: list[str], work: Path) -> Path:
    bundle = work / (path.name + ".bundle")
    bundle.unlink(missing_ok=True)
    git(
        "bundle",
        "create",
        "--quiet",
        str(bundle),
        "--stdin",
        cwd=path,
        data="".join(lines).encode(),
        code="bundle_failed",
    )
    return bundle


def upload_parts(store: Store, bundle: Path, key_prefix: str) -> tuple[list[dict], int, str]:
    """The bundle in PART_BYTES parts under `key_prefix`, each with its size and SHA-256."""
    parts: list[dict] = []
    whole = hashlib.sha256()
    size = 0
    with bundle.open("rb") as handle:
        while data := handle.read(PART_BYTES):
            key = f"{key_prefix}-{len(parts):04d}.part"
            store.put(key, data)
            parts.append({"key": key, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
            whole.update(data)
            size += len(data)
    bundle.unlink()
    return parts, size, whole.hexdigest()


def present(git: Git, path: Path, objects: list[str]) -> list[str]:
    """The objects of `objects` this mirror holds (a force-push can leave a full bundle's tips out of a new clone)."""
    if not objects:
        return []
    answer = git("cat-file", "--batch-check=%(objectname)", cwd=path, data="".join(o + "\n" for o in objects).encode())
    return sorted({line for line in answer.splitlines() if restore_tool.OBJECT_ID.fullmatch(line)})


@dataclass(frozen=True)
class Plan:
    bundles: list[dict]
    mode: str
    bytes: int


def plan_bundles(
    git: Git,
    path: Path,
    refs: Mapping[str, str],
    previous: Mapping[str, Any] | None,
    *,
    now: dt.datetime,
    prefix: str,
    store: Store,
    full: bool = False,
) -> Plan:
    """Nothing new (the previous bundles), an incremental bundle over the week's full one, or a new full one."""
    previous_bundles = list(previous["bundles"]) if previous is not None else []
    if previous is not None and previous["refs"] == refs and not full:
        return Plan(previous_bundles, "unchanged", 0)
    base = previous_bundles[0] if previous_bundles else None
    created = parse_time(base.get("created")) if base is not None else None
    lines = [ref + "\n" for ref in sorted(refs)]
    if base is not None and created is not None and now - created < FULL_AGE and not full:
        prerequisites = present(git, path, list(base.get("tips", [])))
        exclude = ["^" + target + "\n" for target in prerequisites]
        counted = git("rev-list", "--objects", "--count", "--stdin", cwd=path, data="".join(lines + exclude).encode())
        if int(counted.strip() or "0") == 0:
            return Plan([base], "unchanged", 0)
        bundle = write_bundle(git, path, lines + exclude, path.parent)
        parts, size, digest = upload_parts(store, bundle, f"{prefix}incremental")
        entry = {"kind": "incremental", "created": iso(now), "bytes": size, "sha256": digest, "parts": parts}
        return Plan([base, {**entry, "prerequisites": prerequisites}], "incremental", size)
    bundle = write_bundle(git, path, lines, path.parent)
    parts, size, digest = upload_parts(store, bundle, f"{prefix}full")
    tips = sorted(set(refs.values()))
    entry = {"kind": "full", "created": iso(now), "bytes": size, "sha256": digest, "parts": parts, "tips": tips}
    return Plan([entry], "full", size)


def put_file(store: Store, key: str, data: bytes) -> dict:
    store.put(key, data)
    return {"key": key, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def sync_assets(
    store: Store,
    repository: str,
    releases: list[dict],
    known: list[dict],
    *,
    download: Callable[[Mapping[str, Any]], tuple[bytes, str]] = github_export.download_asset,
) -> tuple[list[dict], int]:
    """Every published release asset as `assets/<sha256>`: one already stored (by digest) is not fetched again."""
    stored = {asset["sha256"]: asset for asset in known}
    found: list[dict] = []
    uploaded = 0
    for release in releases:
        if release.get("draft") or not isinstance(release.get("tag_name"), str):
            continue
        for asset in release.get("assets") or []:
            if not isinstance(asset, dict) or not isinstance(asset.get("name"), str):
                continue
            digest = github_export.asset_digest(asset)
            if digest is None or digest not in stored:
                data, digest = download(asset)
                if digest not in stored:
                    stored[digest] = put_file(store, f"assets/{digest}", data)
                    uploaded += 1
            entry = stored[digest]
            found.append(
                {
                    "repository": repository,
                    "tag": release["tag_name"],
                    "name": asset["name"],
                    "key": entry["key"],
                    "bytes": entry["bytes"],
                    "sha256": entry["sha256"],
                }
            )
    return found, uploaded


def export_records(
    store: Store, repository: Repository, environ: Mapping[str, str], *, now: dt.datetime, prefix: str
) -> tuple[dict, list[dict]]:
    """The repository's GitHub records as `<prefix><name>/github.json.gz`, and its releases for the assets."""
    api = github_export.Api(
        environ.get("GITHUB_API_URL", "https://api.github.com"), repository.api or "", secret("GITHUB_TOKEN", environ)
    )
    document, releases = github_export.export(api, exported=iso(now))
    data = gzip.compress(json.dumps(document, ensure_ascii=False, sort_keys=True).encode(), mtime=0)
    emit("records", job=JOB, name=repository.name, pulls=len(document["pulls"]), requests=api.requests)
    return put_file(store, f"{prefix}{repository.name}/github.json.gz", data), releases


def drill(store: Store, manifest_key: str, work: Path) -> dict[str, int]:
    """restore.py over the objects read back from the store: every repository rebuilt, refs and fsck checked."""
    target = work / "drill"
    shutil.rmtree(target, ignore_errors=True)
    try:
        return restore_tool.restore(store.read, manifest_key, target, assets=False)
    except restore_tool.RestoreError as error:
        raise JobError("drill_" + error.code) from None
    finally:
        shutil.rmtree(target, ignore_errors=True)


@dataclass
class Context:
    """One run's inputs: where it writes, when it started, and what the newest earlier manifest holds."""

    store: Store
    now: dt.datetime
    prefix: str
    previous: dict | None
    full: bool
    problems: list[str]


def back_up_repository(
    context: Context, repository: Repository, gits: Mapping[str, Git], environ: Mapping[str, str], work: Path
) -> tuple[dict | None, list[dict] | None]:
    """One repository's manifest entry (its previous one when it cannot be read) and its releases when exported."""
    earlier = {entry["name"]: entry for entry in (context.previous or {}).get("repositories", [])}
    previous = earlier.get(repository.name)
    git = git_for(repository, gits)
    try:
        path = mirror(git, repository, work)
        refs, head = current_refs(git, path)
        plan = plan_bundles(
            git,
            path,
            refs,
            previous,
            now=context.now,
            prefix=f"{context.prefix}{repository.name}/",
            store=context.store,
            full=context.full,
        )
        context.store.flush()
        shutil.rmtree(path, ignore_errors=True)
    except JobError as error:
        context.problems.append(error.code)
        emit("repository_failed", job=JOB, name=repository.name, code=error.code)
        return previous, None
    emit("repository", job=JOB, name=repository.name, mode=plan.mode, refs=len(refs), bundle_bytes=plan.bytes)
    entry: dict[str, Any] = {"name": repository.name, "head": head, "refs": refs, "bundles": plan.bundles}
    releases = None
    if repository.api is not None:
        try:
            metadata, exported = export_records(
                context.store, repository, environ, now=context.now, prefix=context.prefix
            )
            context.store.flush()
            entry["metadata"], releases = metadata, exported
        except JobError as error:
            context.problems.append(error.code)
            entry["metadata"] = (previous or {}).get("metadata")
    return entry, releases


def back_up(
    environ: Mapping[str, str],
    store: Store,
    work: Path,
    now: dt.datetime,
    *,
    sources: list[Repository] | None = None,
) -> dict[str, int | str]:
    """One backup of `sources` (default: `repositories(environ)`) and its drill; returns the `done` line's counts."""
    work.mkdir(parents=True, exist_ok=True)
    previous = latest_manifest(store, now)
    context = Context(
        store=store,
        now=now,
        prefix=f"backups/{now.astimezone(dt.UTC):%Y-%m}/{stamp(now)}/",
        previous=previous[1] if previous else None,
        full=environ.get("CODE_BACKUP_FULL", "") == "1",
        problems=[],
    )
    entries: list[dict] = []
    assets: list[dict] = list((context.previous or {}).get("assets", []))
    assets_uploaded = 0
    with credentials(environ, work) as gits:
        for repository in sources if sources is not None else repositories(environ, Path(".")):
            entry, releases = back_up_repository(context, repository, gits, environ, work)
            if entry is not None:
                entries.append(entry)
            if releases is not None:
                try:
                    kept = [asset for asset in assets if asset["repository"] != repository.name]
                    found, uploaded = sync_assets(store, repository.name, releases, assets)
                    store.flush()
                    assets, assets_uploaded = kept + found, uploaded
                except JobError as error:
                    context.problems.append(error.code)
    if not entries:
        raise JobError(context.problems[0] if context.problems else "refs_empty")
    put_file(store, context.prefix + "restore.py", Path(restore_tool.__file__).read_bytes())
    manifest = {"format": FORMAT, "created": iso(now), "repositories": entries, "assets": assets}
    manifest_key = context.prefix + "manifest.json"
    store.flush()
    store.put(manifest_key, json.dumps(manifest, ensure_ascii=False, indent=1).encode(), alone=True)
    store.flush()
    drilled = drill(store, manifest_key, work)
    marker = {"format": DRILL_FORMAT, "manifest": manifest_key, "drilled": iso(now), **drilled}
    store.put(f"drills/{now.astimezone(dt.UTC):%Y}/{stamp(now)}.json", json.dumps(marker).encode(), alone=True)
    store.flush()
    if context.problems:
        raise JobError(context.problems[0])
    return {
        "repositories": len(entries),
        "refs": drilled["refs"],
        "bundles": drilled["bundles"],
        "assets": len(assets),
        "assets_uploaded": assets_uploaded,
        "objects": getattr(store, "objects", 0),
        "bytes": getattr(store, "bytes", 0),
    }


def main(
    environ: Mapping[str, str] = os.environ,
    *,
    store: Callable[[str, str], Store] = StorageObjects,
    now: Callable[[], dt.datetime] = lambda: dt.datetime.now(dt.UTC),
) -> int:
    def job() -> dict[str, int | str]:
        mode = environ.get("CODE_BACKUP_MODE", "dry-run")
        if mode not in ("upload", "dry-run"):
            raise JobError("mode_invalid")
        work = Path(environ.get("CODE_BACKUP_WORK") or tempfile.mkdtemp(prefix="code-backup-"))
        work.mkdir(parents=True, exist_ok=True)
        target: Store = (
            store(environ.get("STORAGE_ORIGIN", ""), storage_key(secret("FLEET_REPORT_HMAC_KEY", environ)))
            if mode == "upload"
            else LocalStore(work / "store")
        )
        return {"mode": mode, **back_up(environ, target, work, now())}

    return run(job, job=JOB)


if __name__ == "__main__":
    sys.exit(main())
