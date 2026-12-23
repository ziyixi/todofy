"""The daily D1 -> R2 backup on real workerd, D1, R2 and alarms, restored into a second local D1.

The shared runtime-test config has no BACKUPS binding (a backup would pause the ledger
under other scenarios), so this module starts its own server with the bucket. Its long texts
make the job take several steps, a second apart, and more than one part.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time
import tomllib
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from tests import backup_fixture as sql
from tests.runtime.harness import (
    CORE_CONFIG,
    GATEWAY_CONFIG,
    ROOT,
    WRANGLER,
    Worker,
    _migrated_template,
    _run,
    reason,
    wait_until,
)
from tools.backup_restore import Wrangler, download

BUCKET = "todofy-backups"
TOOL = ROOT / "tools" / "backup_restore.py"
EVENTS, TRANSITIONS, LONG_TEXTS = 30, 1100, 10
LEGACY_TEXTS = 4 + LONG_TEXTS
# Seeded prefixes: seven complete ones a month apart and an incomplete one, all older than the jobs' own.
OLD_COMPLETE = [f"backups/2020-0{month}-05/" for month in range(1, 8)]
OLD_INCOMPLETE = "backups/2020-01-12/"


@pytest.fixture(scope="module")
def backup_worker(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Worker]:
    state = tmp_path_factory.mktemp("backup-worker")
    config = tomllib.loads(CORE_CONFIG.read_text())
    config["r2_buckets"] = [{"binding": "BACKUPS", "bucket_name": BUCKET}]
    generated = ROOT / f"wrangler.test-run-{uuid.uuid4().hex}.json"
    generated.write_text(json.dumps(config))
    worker = Worker([GATEWAY_CONFIG, generated.name], generated.name, state, {})
    try:
        yield from _run(worker)
    finally:
        generated.unlink(missing_ok=True)


def wrangler(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [str(WRANGLER), *args],
        cwd=ROOT,
        env=os.environ | {"CI": "true", "WRANGLER_SEND_METRICS": "false"},
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )


def local(worker: Worker) -> list[str]:
    return ["--local", "--persist-to", str(worker.persist_to)]


def restore_tool(*args: str) -> subprocess.CompletedProcess[str]:
    command = [sys.executable, str(TOOL), *args]
    return subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=600, check=False)


def seed(worker: Worker, now: int) -> None:
    # The Worker deletes reports and metrics by their age, so a fixed day here would vanish from the source one day.
    yesterday = f"{datetime.fromtimestamp(now, UTC) - timedelta(days=1):%Y-%m-%d}"
    worker.d1(
        # Events: every sixth one still active with its payload (one of ~150 KB), the rest complete.
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30)"
        " INSERT INTO mail_events (source_id, event_id, payload_hash, payload, state, summary, todo_body,"
        " created_at, updated_at)"
        " SELECT 'mail-hero-personal', printf('00000000-0000-4000-8000-%012d', i), printf('%064d', i),"
        " CASE WHEN i = 6 THEN '{\"x\":\"' || replace(hex(zeroblob(50000)), '00', '正文') || '\"}'"
        "  WHEN i % 6 = 0 THEN '{\"n\":' || i || '}' END,"
        " CASE WHEN i % 6 = 0 THEN 'failed_summary' ELSE 'complete' END,"
        f" '摘要 ' || i, 'body', {now} - i, {now} FROM n;"
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1100)"
        " INSERT INTO event_transitions (event_id, at, from_state, to_state, actor)"
        f" SELECT printf('00000000-0000-4000-8000-%012d', i % 30 + 1), {now} - i, NULL, 'pending', 'worker' FROM n;"
        "INSERT INTO mail_reminders (day, state, attention_count, created_at, updated_at)"
        f" VALUES ('2026-09-01', 'created', 2, {now}, {now});"
        "INSERT INTO summaries (event_id, created_at, subject, summary, model)"
        f" VALUES ('00000000-0000-4000-8000-000000000001', {now}, '主题', 'it''s 摘要', 'm');"
        "INSERT INTO daily_reports (kind, top_n, day, status, payload_json, task_count, window_start, window_end,"
        f" computed_at) VALUES ('summary', 0, '{yesterday}', 'ok', '{{}}', 1, 0, 0, {now});"
        "INSERT INTO owner_actions (owner, action_request_id, kind, request_hash, created_at)"
        f" VALUES ('owner@example.com', 'a1', 'recompute', 'h', {now});"
        "INSERT INTO auth_failures (hour, count) VALUES ('2099-01-01T00', 1);"
        f"INSERT INTO daily_metrics (day, key, value) VALUES ('{yesterday}', 'mails_received', 3);"
        # Legacy text: one of ~300 KB (with a NUL), three short ones.
        "INSERT INTO legacy_mail_text (event_id, created_at, text) VALUES"
        " ('legacy:big', 1, replace(hex(zeroblob(50000)), '00', '旧文' || char(0) || 'x')),"
        " ('legacy:a', 2, 'a'), ('legacy:b', 3, 'b'), ('legacy:c', 4, 'c');"
        # And ten of 1 MB, four of which fill a step.
        f"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {LONG_TEXTS})"
        " INSERT INTO legacy_mail_text (event_id, created_at, text)"
        " SELECT 'legacy:long' || i, i, replace(hex(zeroblob(500000)), '00', char(96 + i) || 'x') FROM n;"
        "INSERT INTO model_settings (id, email_model, report_model, version) "
        "VALUES (1, 'gpt-6.1-sol', 'gemini-3.8-flash', 7)"
    )


def seed_old_backups(worker: Worker) -> None:
    for prefix in OLD_COMPLETE:
        worker.r2_put(BUCKET, prefix + "manifest.json", b"{}")
        worker.r2_put(BUCKET, prefix + "events/00001.ndjson.gz", b"{}")
    worker.r2_put(BUCKET, OLD_INCOMPLETE + "events/00001.ndjson.gz", b"{}")


def backup_status(worker: Worker) -> dict[str, Any]:
    return worker.overview()["backup"]


def wait_for_backup(worker: Worker) -> dict[str, Any]:
    def finished() -> dict[str, Any] | None:
        status = backup_status(worker)
        return status if status["state"] in ("ok", "failed") else None

    status = wait_until(finished, 120, "backup")
    assert status["state"] == "ok", status
    return status


DUMP = {
    table.name: f"SELECT {', '.join(table.columns)} FROM {table.name} ORDER BY {', '.join(table.key)};"
    for table in sql.TABLES.values()
}


def dump(flags: list[str]) -> dict[str, list[dict[str, Any]]]:
    """Every backed-up table in key order, read with one `d1 execute` (one result per statement)."""
    result = wrangler("d1", "execute", "DB", *flags, "--json", "--command", " ".join(DUMP.values()))
    assert result.returncode == 0, result.stderr[-2000:]
    results = json.loads(result.stdout)
    return {table: entry["results"] for table, entry in zip(DUMP, results, strict=True)}


def next_ten(now: datetime) -> str:
    """The next 10:00 UTC, when the declared job runs again."""
    at = now.replace(hour=10, minute=0, second=0, microsecond=0)
    return (at if at > now else at + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")


class ManifestCli(Wrangler):
    """The tool's own `wrangler r2 object get` for the manifest. The parts, which differ only in their key, come from
    ``parts``, read from the running server: every CLI call starts a Miniflare of its own."""

    def __init__(self, worker: Worker, parts: dict[str, bytes]) -> None:
        super().__init__(str(WRANGLER), local(worker))
        self._parts = parts

    def get(self, bucket: str, key: str, path: Path) -> None:
        if key in self._parts:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(self._parts[key])
        else:
            super().get(bucket, key, path)


@contextmanager
def recovery_server(worker: Worker, state: Path) -> Iterator[Worker]:
    """A blank D1 and only the saved R2 bucket. The account drill covers the separate Dropbox path."""
    config = json.loads((ROOT / worker.d1_config).read_text())
    config["services"] = [s for s in config["services"] if s["binding"] != "BACKUP_COPIES"]
    generated = ROOT / f"wrangler.test-run-{uuid.uuid4().hex}.json"
    generated.write_text(json.dumps(config))
    try:
        yield from _run(Worker([GATEWAY_CONFIG, generated.name], generated.name, state, {}))
    finally:
        generated.unlink(missing_ok=True)


def automatic_restore(
    fresh: Worker, prefix: str, parts: dict[str, bytes], manifest: bytes, source: dict[str, list[dict[str, Any]]]
) -> None:
    """Corrupt a later part, lose the object's progress after repair and resume from the D1 marker."""
    damaged = prefix + "legacy_mail_text/00002.ndjson.gz"
    assert damaged in parts
    for key, data in parts.items():
        fresh.r2_put(BUCKET, key, b"damaged" if key == damaged else data)
    fresh.r2_put(BUCKET, prefix + "manifest.json", manifest)
    fresh.r2_put(BUCKET, "latest.json", json.dumps({"key": prefix}).encode())
    fresh.trigger_cron()
    log = fresh.persist_to / "dev.log"
    wait_until(lambda: "part_hash_mismatch" in log.read_text() or None, 60, "hash refusal")
    assert fresh.d1("SELECT backup FROM restore_running") == [{"backup": prefix}]
    assert fresh.d1("SELECT count(*) AS n FROM mail_events") == [{"n": EVENTS}]
    assert fresh.d1("SELECT count(*) AS n FROM model_settings") == [{"n": 0}]
    refused = fresh.post_owner("/api/v1/latestReports:recompute", {"kind": "summary", "request_id": str(uuid.uuid4())})
    assert (refused.status_code, reason(refused)) == (503, "UNAVAILABLE")
    fresh.r2_put(BUCKET, damaged, parts[damaged])
    fresh.crash_and_restart(lose_object_storage=True)
    assert fresh.d1("SELECT backup FROM restore_running") == [{"backup": prefix}]
    fresh.trigger_cron()

    def restored() -> bool | None:
        marker = fresh.d1("SELECT name FROM sqlite_schema WHERE name='restore_running'")
        return True if not marker else None

    wait_until(restored, 120, "restored ledger")
    assert {table: fresh.d1(query) for table, query in DUMP.items()} == source
    assert fresh.owner.get("/api/v1/serviceStatus").status_code == 200


def test_older_root_manifest_replays_native_model_ids(backup_worker: Worker, tmp_path: Path) -> None:
    prefix = "backups/2026-11-01T100000Z/"
    table = sql.MODEL_SETTINGS
    name = sql.part_key(prefix, table.name, 1)
    part = sql.Part()
    part.add([1, "models/sol-6-1", "models/gemini-report", 7])
    data, digest = part.finish()
    descriptor = {"key": name, "rows": 1, "bytes": len(data), "sha256": digest}
    tables = [
        sql.table_entry(t.name, t.columns, t.key, 1 if t == table else 0, [descriptor] if t == table else [])
        for t in sql.TABLES.values()
    ]
    manifest = sql.manifest(started_at=0, finished_at=60, schema_version="0016_model_settings.sql", tables=tables)
    with recovery_server(backup_worker, tmp_path / "older") as fresh:
        fresh.r2_put(BUCKET, name, data)
        fresh.r2_put(BUCKET, prefix + "manifest.json", manifest)
        fresh.r2_put(BUCKET, "latest.json", json.dumps({"key": prefix}).encode())
        fresh.trigger_cron()
        query = "SELECT email_model, report_model, version FROM model_settings"
        expected = [{"email_model": "gpt-6.1-sol", "report_model": "gemini-3.8-flash", "version": 7}]
        wait_until(lambda: fresh.d1(query) == expected or None, 30, "native model IDs")
        assert fresh.d1("SELECT name FROM sqlite_schema WHERE name='restore_running'") == []
        assert fresh.owner.get("/api/v1/serviceStatus").status_code == 200


def test_daily_backup_restores_into_an_empty_database(backup_worker: Worker, tmp_path: Path) -> None:
    worker, now = backup_worker, int(time.time())
    today = datetime.now(UTC)
    seed(worker, now)
    seed_old_backups(worker)

    # The first alarm finds the backup due (new object storage) and holds owner writes while it runs.
    worker.trigger_cron()
    wait_until(lambda: backup_status(worker)["state"] == "running" or None, 30, "backup start")
    held = worker.post_owner("/api/v1/latestReports:recompute", {"kind": "summary", "request_id": str(uuid.uuid4())})
    assert (held.status_code, reason(held)) == (503, "UNAVAILABLE")

    status = wait_for_backup(worker)
    prefix = status["last_backup_key"]
    assert re.fullmatch(rf"backups/{today:%Y-%m-%d}T\d{{6}}Z/", prefix), prefix  # the job's start second
    rows = EVENTS + TRANSITIONS + 1 + 1 + 1 + 1 + 1 + 1 + LEGACY_TEXTS + 1
    assert status | {"last_backup_time": None, "last_backup_size_bytes": 0} == {
        "state": "ok",
        "last_backup_time": None,
        "last_backup_key": prefix,
        "last_backup_size_bytes": 0,
        "last_backup_row_count": rows,
        "last_failure_time": None,
        "last_error_code": None,
        "next_backup_time": next_ten(today),
    }
    assert status["last_backup_size_bytes"] > 0

    # Retention: every complete one stays (they are far fewer than 42), and the incomplete one goes.
    objects = worker.r2_objects(BUCKET)
    first = {key: etag for key, etag in objects.items() if key.startswith(prefix)}
    kept = {old + name for old in OLD_COMPLETE for name in ("manifest.json", "events/00001.ndjson.gz")}
    assert objects.keys() - first.keys() == kept | {"latest.json"}

    # Download (checks every part), write SQL, load it into a second empty local D1, verify, compare.
    source = {table: worker.d1(query) for table, query in DUMP.items()}
    parts = {key: worker.r2_get(BUCKET, key) for key in first if not key.endswith("/manifest.json")}
    # wrangler reads the bucket as a second process on the server's SQLite files, which would race the server
    # (Worker.d1), so only while it is stopped.
    worker.stop()
    out, target = tmp_path / "restore", tmp_path / "target"
    downloaded = "\n".join(download(ManifestCli(worker, parts), BUCKET, prefix, out, legacy_text=True))
    assert "PASS event_transitions rows=1100 parts=" in downloaded
    assert f"PASS legacy_mail_text rows={LEGACY_TEXTS} parts=" in downloaded
    manifest = json.loads((out / "manifest.json").read_text())
    assert "tasks" not in manifest  # Tasks backs itself up (tasks/docs/backup.md)
    assert len(manifest["tables"][8]["parts"]) >= 3  # the long texts, a part per step
    written = restore_tool("sql", "--in", str(out), "--out", str(out / "restore.sql"))
    assert written.returncode == 0, written.stdout + written.stderr
    # An empty database with every migration applied, as for every server (harness.py).
    shutil.copytree(_migrated_template(worker.d1_config, worker.persist_to.parent), target)
    target_flags = ["--local", "--persist-to", str(target), "--config", worker.d1_config]
    loaded = wrangler("d1", "execute", "DB", *target_flags, "--file", str(out / "restore.sql"))
    assert loaded.returncode == 0, loaded.stderr[-2000:]
    verified = restore_tool("verify", "--in", str(out), *target_flags, "--wrangler", str(WRANGLER))
    assert verified.returncode == 0, verified.stdout + verified.stderr
    assert verified.stdout.splitlines()[-1] == "verify PASS"
    assert dump(target_flags) == source
    assert source["model_settings"][0]["email_model"] == "gpt-6.1-sol"
    assert source["model_settings"][0]["version"] == 7
    assert len(source["legacy_mail_text"]) == LEGACY_TEXTS

    # Restore the production backup again with the Worker itself. No generated SQL enters this target.
    with recovery_server(worker, tmp_path / "automatic") as fresh:
        automatic_restore(fresh, prefix, parts, (out / "manifest.json").read_bytes(), source)

    # A second job on the same day (here: the object lost its state) writes a new prefix and leaves
    # the complete one alone, byte for byte. It copies the legacy text afresh, so a row that retention
    # deleted is in no newer backup.
    worker.crash_and_restart(lose_object_storage=True)
    worker.d1("DELETE FROM legacy_mail_text WHERE event_id = 'legacy:a'")
    worker.trigger_cron()
    again = wait_for_backup(worker)
    assert again["last_backup_key"] > prefix
    assert again["last_backup_row_count"] == rows - 1
    objects = worker.r2_objects(BUCKET)
    assert {key: etag for key, etag in objects.items() if key.startswith(prefix)} == first
    second = json.loads(worker.r2_get(BUCKET, again["last_backup_key"] + "manifest.json"))
    assert {table["name"]: table["rows"] for table in second["tables"]}["legacy_mail_text"] == LEGACY_TEXTS - 1
    assert [old for old in OLD_COMPLETE if old + "manifest.json" in objects] == OLD_COMPLETE
