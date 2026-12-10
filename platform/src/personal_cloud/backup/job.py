"""`personal-cloud backup`: the VPS's daily backup into Storage (storage/docs/vps-backup.md).

The `platform-backup` CronJob runs it once a day. Inputs (all from its manifest, none personal but the key):

- FLEET_REPORT_HMAC_KEY: the Fleet report key, from which the Storage key is derived (upload.py);
- BACKUP_DATABASES: `name=path` pairs, comma-separated (the Newsletter database and the release ledger);
- STORAGE_ORIGIN: Storage's https origin; BACKUP_WORK_DIR: the scratch directory a snapshot is taken in.

It runs under the shared job kit (packages/py-jobkit `run`, job name `platform-backup`): a `started` line, then either
`{"event": "done", "job": "platform-backup", ...}` with counts or `{"event": "failed", ..., "code": ...}` with a fixed
code (export.py declares the backup's own), each with `duration_ms`, and a non-zero exit on failure. Storage reports a
missing backup after a day and a half (`vps_backup_stale`), and its monthly restore drill restores the newest one.
"""

import datetime as dt
import os
import re
import sys
import time
from collections.abc import Callable, Mapping
from pathlib import Path

from jobkit import run

from .export import BackupError, run_export
from .upload import UploadStore, storage_key

# The CronJob's name: the kit's lines carry it, and the clean-host drill reads the `done` line of this job.
JOB = "platform-backup"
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


def main(
    environ: Mapping[str, str] = os.environ,
    *,
    store: Callable[[str, str], object] = UploadStore,
    now: Callable[[], dt.datetime] = lambda: dt.datetime.now(dt.UTC),
    clock: Callable[[], float] = time.monotonic,
) -> int:
    def backup() -> dict[str, int]:
        selected = databases(environ.get("BACKUP_DATABASES", ""))
        target = store(
            environ.get("STORAGE_ORIGIN", ""),
            storage_key(environ.get("FLEET_REPORT_HMAC_KEY", "")),
        )
        work = Path(environ.get("BACKUP_WORK_DIR", "/var/tmp/backup"))
        work.mkdir(parents=True, exist_ok=True)
        manifest = run_export(selected, target, started=now(), work=work)  # type: ignore[arg-type]
        tables = manifest["tables"]
        return {
            "databases": len(manifest["databases"]),
            "tables": len(tables),
            "rows": sum(table["rows"] for table in tables),
            "parts": sum(len(table["parts"]) for table in tables),
            "objects": getattr(target, "objects", 0),
            "bytes": getattr(target, "bytes", 0),
        }

    return run(backup, job=JOB, clock=clock)


if __name__ == "__main__":
    sys.exit(main())
