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
from collections.abc import Callable, Mapping
from pathlib import Path

from jobkit import StorageObjects

from .export import DATABASE, FORMAT, MANIFEST, MAX_PART_BYTES, BackupError
from .job import databases
from .restore import restore
from .upload import storage_key

BACKUP = re.compile(r"backups/\d{4}-\d{2}-\d{2}T\d{6}Z/")
PART_KEY = re.compile(r"backups/\d{4}-\d{2}-\d{2}T\d{6}Z/[A-Za-z0-9_./-]{1,900}")
MAX_MANIFEST_BYTES = 8 << 20
COMPANIONS = ("-wal", "-journal")


def newest(keys: list[str]) -> str | None:
    """The newest `backups/<time>/` whose manifest is there (a backup writes its manifest last)."""
    complete = sorted(
        key[: -len(MANIFEST)]
        for key in keys
        if key.endswith("/" + MANIFEST) and BACKUP.fullmatch(key[: -len(MANIFEST)])
    )
    return complete[-1] if complete else None


def download(
    reader: StorageObjects, backup: str, names: frozenset[str], root: Path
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
    targets: Mapping[str, Path], reader_for: Callable[[], StorageObjects], work: Path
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
        "bytes": reader.read_bytes,
    }


def _log(value: dict) -> None:
    print(
        json.dumps({"event": "vps_restore", **value}, separators=(",", ":")), flush=True
    )


def main(
    environ: Mapping[str, str] = os.environ,
    *,
    reader: Callable[[str, str], StorageObjects] = StorageObjects,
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
