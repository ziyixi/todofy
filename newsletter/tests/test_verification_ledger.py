"""The old ledger of corrected issues opens with every receipt it holds."""

import sqlite3

import pytest

import newsletter.store as newsletter_store


def legacy_receipts(path, *, duplicate_predecessor=False):
    database = sqlite3.connect(path)
    database.execute(
        "CREATE TABLE verification_sends (issue_date TEXT PRIMARY "
        "KEY, edition_id TEXT UNIQUE NOT NULL, request_key TEXT "
        "UNIQUE NOT NULL, render_hash TEXT NOT NULL, "
        "previous_edition_id TEXT NOT NULL, created_at TEXT NOT "
        "NULL)"
    )
    rows = [
        (
            "2026-09-05",
            "verification-a",
            "key-a",
            "a" * 64,
            "original-a",
            "time-a",
        ),
        (
            "2026-09-06",
            "verification-b",
            "key-b",
            "b" * 64,
            "original-a" if duplicate_predecessor else "original-b",
            "time-b",
        ),
    ]
    database.executemany(
        "INSERT INTO verification_sends VALUES(?,?,?,?,?,?)", rows
    )
    database.commit()
    database.close()
    return rows


def test_legacy_ledger_migration_preserves_every_receipt_and_is_idempotent(
    tmp_path,
):
    path = tmp_path / "state.sqlite"
    rows = legacy_receipts(path)
    for _ in range(2):
        store = newsletter_store.Store(path, "mock")
        try:
            assert [
                tuple(row)
                for row in store.db.execute(
                    "SELECT * FROM verification_sends ORDER BY issue_date"
                )
            ] == rows
            columns = {
                row["name"]: row["pk"]
                for row in store.db.execute(
                    "PRAGMA table_info(verification_sends)"
                )
            }
            assert columns["edition_id"] == 1 and columns["issue_date"] == 0
            with pytest.raises(sqlite3.IntegrityError):
                store.db.execute(
                    "INSERT INTO verification_sends VALUES(?,?,?,?,?,?)",
                    (
                        "2026-09-06",
                        "rival",
                        "rival-key",
                        "c" * 64,
                        "original-b",
                        "now",
                    ),
                )
        finally:
            store.close()


def test_inconsistent_legacy_ledger_fails_migration_atomically(tmp_path):
    path = tmp_path / "state.sqlite"
    rows = legacy_receipts(path, duplicate_predecessor=True)
    with pytest.raises(sqlite3.IntegrityError):
        newsletter_store.Store(path, "mock")
    database = sqlite3.connect(path)
    try:
        assert (
            database.execute(
                "SELECT * FROM verification_sends ORDER BY issue_date"
            ).fetchall()
            == rows
        )
        assert (
            database.execute(
                "SELECT name FROM sqlite_master WHERE "
                "name='verification_sends_migrated'"
            ).fetchone()
            is None
        )
        assert {
            row[1]: row[5]
            for row in database.execute("PRAGMA table_info(verification_sends)")
        }["issue_date"] == 1
    finally:
        database.close()
