"""Repository extraction preserves atomic replay receipts."""

import sqlite3

import pytest

import newsletter.contracts as contracts
import newsletter.types as types
import newsletter.workflow.story_replay_repository as replay_repository


def receipt() -> types.Payload:
    return {
        "parent_run_id": "parent-fixture",
        "child_run_id": "child-fixture",
        "request": {"request_key": "explicit-fixture"},
        "manifest": {"reason": "synthetic-only"},
    }


def test_replay_receipt_rolls_back_with_its_callers_transaction(store):
    ledger = replay_repository.StoryReplayRepository(store)

    def fail_after_insert():
        with store.transaction():
            ledger.save_in_transaction(receipt())
            raise RuntimeError("synthetic rollback")

    with pytest.raises(RuntimeError, match="synthetic rollback"):
        fail_after_insert()
    assert ledger.parent_record("parent-fixture") is None
    assert ledger.child_record("child-fixture") is None
    assert not ledger.is_child("child-fixture")


def test_replay_receipt_keeps_exact_bytes_and_rejects_duplicate_parent(store):
    ledger = replay_repository.StoryReplayRepository(store)
    value = receipt()
    with store.transaction():
        ledger.save_in_transaction(value)
    original = ledger.parent_record("parent-fixture")
    assert original is not None
    assert original["body"] == contracts.canonical_json(value)
    assert original["digest"] == contracts.content_hash(value)
    assert ledger.child_record("child-fixture") == original
    assert ledger.is_child("child-fixture")
    value["child_run_id"] = "other-child"
    value["request"]["request_key"] = "other-request"
    with pytest.raises(sqlite3.IntegrityError), store.transaction():
        ledger.save_in_transaction(value)
    assert ledger.parent_record("parent-fixture") == original
    assert ledger.child_record("other-child") is None
