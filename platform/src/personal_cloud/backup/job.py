"""`personal-cloud backup`: the VPS's daily backup into Storage (storage/docs/vps-backup.md).

The `platform-backup` CronJob runs it once a day. Inputs (all from its manifest, none personal but the key):

- FLEET_REPORT_HMAC_KEY: the Fleet report key, from which the Storage key is derived (upload.py);
- BACKUP_DATABASES: `name=path` pairs, comma-separated (the Newsletter database and the release ledger);
- STORAGE_ORIGIN: Storage's https origin; BACKUP_WORK_DIR: the scratch directory a snapshot is taken in.

It prints one JSON line: `{"event": "vps_backup", "ok": ...}` with counts on success and a fixed code on failure,
and exits non-zero on failure. Storage reports a missing backup after a day and a half (`vps_backup_stale`), and its
monthly restore drill restores the newest one.
"""

import datetime as dt
import json
import os
import re
import sys
from collections.abc import Callable, Mapping
from pathlib import Path

from .export import BackupError, run_export
from .upload import UploadStore, storage_key

PAIR = re.compile(r"([a-z][a-z0-9-]{0,31})=(/[A-Za-z0-9._/-]{1,240})")


def databases(value: str) -> dict[str, Path]:
    found: dict[str, Path] = {}
    for item in value.split(","):
        match = PAIR.fullmatch(item.strip())
        if (
            match is None
            or match.group(1) in found
            or ".." in match.group(2).split("/")
        ):
            raise BackupError("databases_invalid")
        found[match.group(1)] = Path(match.group(2))
    return found


def _log(value: dict) -> None:
    print(
        json.dumps({"event": "vps_backup", **value}, separators=(",", ":")), flush=True
    )


def main(
    environ: Mapping[str, str] = os.environ,
    *,
    store: Callable[[str, str], object] = UploadStore,
    now: Callable[[], dt.datetime] = lambda: dt.datetime.now(dt.UTC),
) -> int:
    try:
        selected = databases(environ.get("BACKUP_DATABASES", ""))
        target = store(
            environ.get("STORAGE_ORIGIN", ""),
            storage_key(environ.get("FLEET_REPORT_HMAC_KEY", "")),
        )
        work = Path(environ.get("BACKUP_WORK_DIR", "/var/tmp/backup"))
        work.mkdir(parents=True, exist_ok=True)
        manifest = run_export(selected, target, started=now(), work=work)  # type: ignore[arg-type]
    except BackupError as error:
        _log({"ok": False, "code": str(error)})
        return 1
    except Exception:  # noqa: BLE001 — an unexpected failure is a code, never its text (it could hold a value).
        _log({"ok": False, "code": "internal"})
        return 1
    tables = manifest["tables"]
    _log(
        {
            "ok": True,
            "databases": len(manifest["databases"]),
            "tables": len(tables),
            "rows": sum(table["rows"] for table in tables),
            "parts": sum(len(table["parts"]) for table in tables),
            "objects": getattr(target, "objects", 0),
            "bytes": getattr(target, "bytes", 0),
        }
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
