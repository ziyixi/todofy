"""core/backup.py's cleanup against contracts/backup-retention-v1: on every case Lean exports, each backup
``expired_prefixes`` deletes must be one the contract lets this cleanup delete (the case's ``may_delete`` list for
its keep). The registry entry (implementations.json) must state the cleanup's real keep. Synthetic prefixes only."""

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

from todofy.core import backup


def contract() -> Path:
    """The contract's directory: in the runfiles (the test's cwd), where Bazel builds cases.json, or in a checkout.
    Never through the resolved source file: the cases are built, not committed."""
    for root in (Path.cwd(), Path(__file__).parents[3]):
        if (root / "contracts/backup-retention-v1/cases.json").is_file():
            return root / "contracts/backup-retention-v1"
    raise FileNotFoundError("contracts/backup-retention-v1/cases.json: build //contracts/backup-retention-v1:cases")


CONTRACT = contract()
CASES = json.loads((CONTRACT / "cases.json").read_text())
ENTRY = next(
    entry
    for entry in json.loads((CONTRACT / "implementations.json").read_text())["cleanups"]
    if entry["id"] == "todofy"
)


def prefix(day: int, seq: int) -> str:
    """Day ``day`` after 2026-01-01, its ``seq``-th job that day."""
    start = datetime(2026, 1, 1, 5 + seq, 23, tzinfo=UTC) + timedelta(days=day)
    return backup.job_prefix(int(start.timestamp()))


def test_registered_with_its_real_keep() -> None:
    assert CASES["contract"] == "backup-retention-v1"
    assert ENTRY["keep"] == backup.KEEP_RECENT
    assert ENTRY["pins_proven"] is False
    assert str(backup.KEEP_RECENT) in CASES["keeps"]


def test_deletes_only_what_the_contract_allows() -> None:
    lists = "may_delete_pinned" if ENTRY["pins_proven"] else "may_delete"
    wrong = []
    for case in CASES["cases"]:
        ids = {prefix(day, seq): copy_id for copy_id, day, seq, _, _ in case["copies"]}
        complete = {prefix(day, seq) for _, day, seq, done, _ in case["copies"] if done}
        _, day, seq, _, _ = case["copies"][0]
        current = prefix(day, seq)
        deleted = backup.expired_prefixes([at for at in ids if at != current], complete, current)
        allowed = set(case[lists][str(ENTRY["keep"])])
        if outside := sorted(ids[at] for at in deleted if ids[at] not in allowed):
            wrong.append(f"case {case['id']}: deleted {outside}")
    assert wrong == []
    assert len(CASES["cases"]) > 400
