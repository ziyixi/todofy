"""`personal-cloud restore`: a new disk's databases from the newest off-site backup (storage/docs/vps-backup.md).

The VPS installer runs it once as a Job, before any workload starts, from the `platform-backup` CronJob's own pod
(the same image, key, volumes and BACKUP_DATABASES); `RESTORE_DATABASES` names the databases it may restore. A
database whose file is there is left alone, so on a server that kept its disk this does nothing. Otherwise the newest
complete `backups/<time>/` in Storage's `vps-copies` is downloaded (every part checked by size and SHA-256), rebuilt
by restore.py next to its target and moved into place. Outcomes, one JSON line each:

- `current`: every named database is there; nothing was read.
- `nothing_recorded`: none is there and Storage holds no complete backup (a first install): the service starts empty.
- `restored`: the missing databases came from the newest backup, which is named by its time.

A WAL or rollback journal without its database is a disk this cannot judge (`workspace_diverged`), and a backup
without a named database is refused (`database_missing`): neither starts empty silently. Inputs, besides the backup
job's: RESTORE_DATABASES (comma-separated names of BACKUP_DATABASES). Nothing logs a key, a path value or an answer.
"""

import hashlib
import json
import os
import re
import shutil
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from pathlib import Path

from .export import DATABASE, FORMAT, MANIFEST, MAX_PART_BYTES, BackupError
from .job import databases
from .restore import restore
from .upload import TIMEOUT_SECONDS, USER_AGENT, storage_key

BACKUP = re.compile(r"backups/\d{4}-\d{2}-\d{2}T\d{6}Z/")
PART_KEY = re.compile(r"backups/\d{4}-\d{2}-\d{2}T\d{6}Z/[A-Za-z0-9_./-]{1,900}")
MAX_MANIFEST_BYTES = 8 << 20
MAX_LIST_PAGES = 2_000
PAGE_SIZE = 100
COMPANIONS = ("-wal", "-journal")

# (method, path and query, JSON body or None, byte limit) -> (status, body read up to one byte past the limit)
Fetch = Callable[[str, str, bytes | None, int], tuple[int, bytes]]


def _fetch(url: str, key: str) -> Fetch:
    def fetch(
        method: str, path: str, body: bytes | None, limit: int
    ) -> tuple[int, bytes]:
        request = urllib.request.Request(
            url + path,
            data=body,
            method=method,
            headers={
                "Authorization": "Bearer " + key,
                **({"Content-Type": "application/json"} if body is not None else {}),
                # Cloudflare refuses urllib's default agent before the Worker sees the request.
                "User-Agent": USER_AGENT,
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
                data = response.read(limit + 1)
                return response.status, data
        except urllib.error.HTTPError as error:
            with error:
                error.read(1 << 16)
                return error.code, b""
        except (OSError, TimeoutError):
            return 0, b""

    return fetch


class StorageReader:
    """The VPS key's reads of `vps-copies`: list the backups, read one object (bounded)."""

    def __init__(self, origin: str, key: str, *, fetch: Fetch | None = None) -> None:
        if re.fullmatch(r"https://[a-z0-9.-]+|http://127\.0\.0\.1:\d+", origin) is None:
            raise BackupError("storage_origin_invalid")
        self.fetch = fetch or _fetch(origin, key)
        self.reads = 0
        self.bytes = 0

    def keys(self, prefix: str) -> list[str]:
        found: list[str] = []
        cursor = ""
        for _ in range(MAX_LIST_PAGES):
            body = json.dumps(
                {"prefix": prefix, "cursor": cursor, "page_size": PAGE_SIZE}
            ).encode()
            status, data = self.fetch("POST", "/api/storage/v1/list", body, 1 << 20)
            if status != 200 or len(data) > 1 << 20:
                raise BackupError("list_refused" if status else "storage_unreachable")
            try:
                page = json.loads(data)
                found.extend(str(item["key"]) for item in page["objects"])
                cursor = page["next_cursor"]
            except (ValueError, KeyError, TypeError):
                raise BackupError("list_invalid") from None
            if not isinstance(cursor, str):
                raise BackupError("list_invalid")
            if cursor == "":
                return found
        raise BackupError("list_too_long")

    def read(self, key: str, limit: int) -> bytes:
        status, data = self.fetch(
            "GET",
            "/api/storage/v1/content?" + urllib.parse.urlencode({"key": key}),
            None,
            limit,
        )
        if status != 200:
            raise BackupError("read_refused" if status else "storage_unreachable")
        if len(data) > limit:
            raise BackupError("object_too_large")
        self.reads += 1
        self.bytes += len(data)
        return data


def newest(keys: list[str]) -> str | None:
    """The newest `backups/<time>/` whose manifest is there (a backup writes its manifest last)."""
    complete = sorted(
        key[: -len(MANIFEST)]
        for key in keys
        if key.endswith("/" + MANIFEST) and BACKUP.fullmatch(key[: -len(MANIFEST)])
    )
    return complete[-1] if complete else None


def download(
    reader: StorageReader, backup: str, names: frozenset[str], root: Path
) -> dict:
    """The manifest and the parts of the named databases' tables under `root`, each checked against the manifest."""
    raw = reader.read(backup + MANIFEST, MAX_MANIFEST_BYTES)
    try:
        manifest = json.loads(raw)
        listed = {entry["name"] for entry in manifest["databases"]}
        tables = [table for table in manifest["tables"] if table["database"] in names]
    except (ValueError, KeyError, TypeError):
        raise BackupError("manifest_invalid") from None
    if manifest.get("format") != FORMAT:
        raise BackupError("format_unsupported")
    if not names <= listed:
        raise BackupError("database_missing")
    (root / backup).mkdir(parents=True)
    (root / backup / MANIFEST).write_bytes(raw)
    for table in tables:
        for part in table["parts"]:
            key = part["key"]
            if (
                not isinstance(key, str)
                or not key.startswith(backup)
                or PART_KEY.fullmatch(key) is None
            ):
                raise BackupError("manifest_invalid")
            if ".." in key.split("/"):
                raise BackupError("manifest_invalid")
            data = reader.read(key, MAX_PART_BYTES)
            if (
                len(data) != part["bytes"]
                or hashlib.sha256(data).hexdigest() != part["sha256"]
            ):
                raise BackupError("part_mismatch")
            path = root / key
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
    return manifest


def selected(environ: Mapping[str, str]) -> dict[str, Path]:
    known = databases(environ.get("BACKUP_DATABASES", ""))
    names = [name.strip() for name in environ.get("RESTORE_DATABASES", "").split(",")]
    if (
        not names
        or len(set(names)) != len(names)
        or any(DATABASE.fullmatch(name) is None or name not in known for name in names)
    ):
        raise BackupError("restore_databases_invalid")
    return {name: known[name] for name in names}


def recover(
    targets: Mapping[str, Path], reader_for: Callable[[], StorageReader], work: Path
) -> dict:
    missing = {name: path for name, path in targets.items() if not path.exists()}
    for path in missing.values():
        if any(path.with_name(path.name + suffix).exists() for suffix in COMPANIONS):
            raise BackupError("workspace_diverged")
    if not missing:
        return {"outcome": "current"}
    reader = reader_for()
    backup = newest(reader.keys("backups/"))
    if backup is None:
        return {"outcome": "nothing_recorded", "databases": sorted(missing)}
    download_root = work / "download"
    if download_root.exists():
        shutil.rmtree(download_root)
    download(reader, backup, frozenset(missing), download_root)
    rows = 0
    for name, path in sorted(missing.items()):
        # Rebuilt next to its target (the same volume), then moved into place in one step.
        staging = path.parent / f".restore-{name}"
        if staging.exists():
            shutil.rmtree(staging)
        staging.mkdir()
        try:
            counts = restore(download_root, backup, staging, frozenset({name}))
            rows += sum(counts.values())
            os.replace(staging / f"{name}.sqlite3", path)
        finally:
            shutil.rmtree(staging, ignore_errors=True)
    shutil.rmtree(download_root, ignore_errors=True)
    return {
        "outcome": "restored",
        "backup": backup.removeprefix("backups/").rstrip("/"),
        "databases": sorted(missing),
        "rows": rows,
        "objects": reader.reads,
        "bytes": reader.bytes,
    }


def _log(value: dict) -> None:
    print(
        json.dumps({"event": "vps_restore", **value}, separators=(",", ":")), flush=True
    )


def main(
    environ: Mapping[str, str] = os.environ,
    *,
    reader: Callable[[str, str], StorageReader] = StorageReader,
) -> int:
    try:
        targets = selected(environ)
        work = Path(environ.get("BACKUP_WORK_DIR", "/var/tmp/backup"))
        work.mkdir(parents=True, exist_ok=True)
        result = recover(
            targets,
            lambda: reader(
                environ.get("STORAGE_ORIGIN", ""),
                storage_key(environ.get("FLEET_REPORT_HMAC_KEY", "")),
            ),
            work,
        )
    except BackupError as error:
        _log({"ok": False, "code": str(error)})
        return 1
    except Exception:  # noqa: BLE001 — an unexpected failure is a code, never its text (it could hold a value).
        _log({"ok": False, "code": "internal"})
        return 1
    _log({"ok": True, **result})
    return 0


if __name__ == "__main__":
    sys.exit(main())
