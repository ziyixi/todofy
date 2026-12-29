"""Recovery, conditional writes and the retention sweep on local D1."""

from tests.runtime.owner_support import event_row
from tests.runtime.reports_support import NOW, Probe, clean_fixture, probe_fixture  # noqa: F401 - pytest fixtures


def test_recovery_distinguishes_a_lost_start_acknowledgement_and_a_manual_run(probe: Probe) -> None:
    for name in ("unconfirmed", "manual"):
        probe.insert("mail_events", **event_row(name, "summarizing", NOW - 30, crashes=1))
    probe.call("/ledger/recover", now=NOW, unconfirmed="unconfirmed", held="manual")
    assert probe.sql("SELECT event_id, state, crashes, next_attempt_at FROM mail_events ORDER BY event_id") == [
        {"event_id": "manual", "state": "failed_summary", "crashes": 2, "next_attempt_at": 0},
        {"event_id": "unconfirmed", "state": "pending", "crashes": 1, "next_attempt_at": NOW},
    ]


def test_transition_rejects_an_obsolete_version_even_when_the_state_matches(probe: Probe) -> None:
    row = event_row("same-state", "pending", NOW, version=3)
    probe.insert("mail_events", **row)
    args = {"source_id": row["source_id"], "event_id": row["event_id"], "now": NOW, "to": "summarizing"}
    assert not probe.call("/ledger/transition", version=2, **args)["moved"]
    assert probe.sql("SELECT state, version FROM mail_events") == [{"state": "pending", "version": 3}]
    assert probe.sql("SELECT * FROM event_transitions") == []
    assert probe.call("/ledger/transition", version=3, **args)["moved"]
    assert probe.sql("SELECT state, version FROM mail_events") == [{"state": "summarizing", "version": 4}]


def test_the_sweep_keeps_actionable_mail_and_waits_for_the_full_grace_period(probe: Probe) -> None:
    cutoff = NOW - 72 * 3600
    for name, created, summary in (
        ("task", cutoff - 1, "请在本周五前补交材料。"),
        ("news", cutoff - 1, "合成周报，无需操作。"),
        ("edge", cutoff, "仅供阅读。"),
    ):
        probe.insert("summaries", event_id=name, created_at=created, subject="s", summary=summary, model="m")
    probe.call("/retention/tick", now=NOW)
    assert probe.sql("SELECT event_id, triaged_at FROM summaries ORDER BY event_id") == [
        {"event_id": "edge", "triaged_at": None},
        {"event_id": "news", "triaged_at": NOW},
        {"event_id": "task", "triaged_at": None},
    ]
